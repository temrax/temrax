import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  commitTree,
  GitObjectError,
  isObjectId,
  MODES,
  readVerified,
  treeEntries,
} from './git-objects.ts';
import type { GitObjects, TreeEntry } from './git-objects.ts';
import { importedPackages } from './imports.ts';
import { unifiedDiff } from './line-diff.ts';
import {
  blobText,
  entryName,
  fold,
  hasOverlongLine,
  isSafeName,
  MAX_BLOB_BYTES,
  exclusionMatcher,
  releaseRules,
} from './release-rules.ts';
import type { ReleaseRules, SecurityRules, WithheldReason } from './release-rules.ts';

export const VIEW_FORMAT = 'temrax-review-view-v1';
export type Side = 'base' | 'candidate';
export const SIDES: readonly Side[] = ['base', 'candidate'];
export type UnitState = 'released' | WithheldReason;

// Limits of one view; above them the view is refused instead of silently cut.
const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 64;
const MAX_RELEASED_BYTES = 64 * 1024 * 1024;
// A line of a withheld blob with at least this many non-space characters, and a token (a run of
// letters, digits and `_+/-`, with trailing `=`) with at least this many characters, must not appear in a request.
// Shorter fragments are as common as ordinary words and tell nothing.
export const WITHHELD_LINE_CHARACTERS = 8;
export const WITHHELD_TOKEN_CHARACTERS = 16;
const TOKEN = /[A-Za-z0-9_+/-]+=*/gu;

export interface ReleasedFile {
  readonly path: string;
  readonly mode: string;
  readonly id: string;
  readonly sha256: string;
  readonly bytes: number;
  // The blob's content; well-formed UTF-8 re-encodes to exactly the blob's bytes.
  readonly text: string;
}

export interface Omission {
  readonly item: string;
  readonly reason: WithheldReason;
}

export interface Change {
  // A file path, or a withheld directory path ending with "/".
  readonly path: string;
  readonly status: 'added' | 'deleted' | 'modified';
  readonly base: UnitState | null;
  readonly candidate: UnitState | null;
  // The diff when every present side is released, else null.
  readonly diff: string | null;
}

export interface ReviewView {
  readonly format: typeof VIEW_FORMAT;
  readonly base: string;
  readonly candidate: string;
  // The digest of the release and selection rules the view was built with (`rulesDigest`).
  readonly rules: string;
  readonly files: Readonly<Record<Side, readonly ReleasedFile[]>>;
  readonly changes: readonly Change[];
  readonly omissions: readonly Omission[];
  // The manifest text and its SHA-256, the view hash.
  readonly manifest: string;
  readonly sha256: string;
}

export class ViewRefusal extends Error {
  constructor(reason: string) {
    super(`view refused: ${reason}`);
    this.name = 'ViewRefusal';
  }
}

interface Unit {
  readonly path: string;
  readonly id: string;
  readonly mode: string;
  state: UnitState;
  readonly text: string | null;
}

const views = new WeakSet<ReviewView>();
// Lines of withheld blobs, kept for the request check only; never part of the view object.
const withheldLines = new WeakMap<ReviewView, ReadonlySet<string>>();
// The release rules a view was built with; its request is checked against the same rules.
const viewRules = new WeakMap<ReviewView, ReleaseRules>();

export const sha256 = (text: string | Uint8Array): string =>
  createHash('sha256').update(text).digest('hex');

// Dispatch refuses a view built under other release rules than the configuration it runs with.
export function rulesDigest(security: SecurityRules): string {
  const sides = releasedSides(security);
  return sha256(
    JSON.stringify({
      // Distinguish earlier whole-tree verdicts even when the selected paths happen to coincide.
      selection: 'changed-packages',
      exclude: [...security.exclude],
      secretPatterns: [...security.secretPatterns],
      // Naming both sides has the same effect as leaving them implicit.
      ...(sides.length === SIDES.length ? {} : { sides }),
      ...(security.providerExclude === undefined || security.providerExclude.length === 0
        ? {}
        : { providerExclude: [...security.providerExclude] }),
    }),
  );
}

// The released sides in view order; both when the rules name none.
function releasedSides(security: SecurityRules): Side[] {
  const named = security.sides ?? SIDES;
  return SIDES.filter((side) => named.includes(side));
}

// The lines and tokens of a withheld text that a request must not carry.
function keepWithheldText(withheld: Set<string>, text: string | null): void {
  if (text === null) return;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.replace(/\s/gu, '').length >= WITHHELD_LINE_CHARACTERS) withheld.add(trimmed);
    for (const [token] of line.matchAll(TOKEN))
      if (token.length >= WITHHELD_TOKEN_CHARACTERS) withheld.add(token);
  }
}

const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// A label for a name that must not appear itself: not UTF-8, or secret-like.
const hiddenName = (kind: string, bytes: Uint8Array | string) =>
  `[${kind} ${sha256(bytes).slice(0, 16)}]`;

async function sideUnits(
  objects: GitObjects,
  commit: string,
  rules: ReleaseRules,
  withheld: Set<string>,
): Promise<Map<string, Unit>> {
  const length = commit.length as 40 | 64;
  const units = new Map<string, Unit>();
  const add = (unit: Unit) => {
    if (units.size >= MAX_ENTRIES) throw new ViewRefusal(`more than ${MAX_ENTRIES} entries`);
    units.set(unit.path, unit);
  };
  const keepWithheld = (text: string | null) => keepWithheldText(withheld, text);
  // The content of a withheld entry (a blob, or every blob below a withheld directory) is read
  // only to refuse a request that carries it; none of it is released.
  let withheldReads = 0;
  const keepWithheldBelow = async (entry: TreeEntry, depth: number): Promise<void> => {
    if (entry.mode === MODES.submodule) return;
    withheldReads += 1;
    if (withheldReads > MAX_ENTRIES)
      throw new ViewRefusal(`more than ${MAX_ENTRIES} withheld entries`);
    if (entry.mode !== MODES.tree) {
      keepWithheld(blobText(await readVerified(objects, entry.id, 'blob')));
      return;
    }
    if (depth > MAX_DEPTH) throw new ViewRefusal('tree too deep');
    for (const child of treeEntries(await readVerified(objects, entry.id, 'tree'), length))
      await keepWithheldBelow(child, depth + 1);
  };
  const walk = async (tree: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new ViewRefusal('tree too deep');
    for (const entry of treeEntries(await readVerified(objects, tree, 'tree'), length)) {
      const directory = entry.mode === MODES.tree;
      const slash = directory ? '/' : '';
      const unit = (path: string, state: UnitState, text: string | null = null) =>
        add({ path, id: entry.id, mode: entry.mode, state, text });
      const withhold = async (path: string, state: WithheldReason) => {
        unit(path, state);
        await keepWithheldBelow(entry, depth + 1);
      };
      const name = entryName(entry.name);
      if (name === null) {
        await withhold(
          `${prefix}${hiddenName('name not UTF-8', entry.name)}${slash}`,
          'unreadable',
        );
        continue;
      }
      const path = `${prefix}${name}`;
      if (rules.secret(path)) {
        await withhold(`${prefix}${hiddenName('secret-like name', path)}${slash}`, 'redacted');
        continue;
      }
      if (rules.excluded(path)) {
        await withhold(`${path}${slash}`, 'excluded');
        continue;
      }
      if (!isSafeName(name)) await withhold(`${path}${slash}`, 'unreadable');
      else if (directory) await walk(entry.id, `${path}/`, depth + 1);
      else if (entry.mode === MODES.link || entry.mode === MODES.submodule)
        unit(path, 'unreadable');
      else {
        const bytes = await readVerified(objects, entry.id, 'blob');
        const text = blobText(bytes);
        if (bytes.length > MAX_BLOB_BYTES || text === null || hasOverlongLine(text))
          unit(path, 'unreadable');
        else if (rules.secret(text)) {
          keepWithheld(text);
          unit(path, 'redacted');
        } else unit(path, 'released', text);
      }
    }
  };
  await walk(commitTree(await readVerified(objects, commit, 'commit'), length), '', 0);
  withholdCollisions(units);
  return units;
}

// Two released files whose paths differ only in case, or a file whose path is another file's
// directory in another case, cannot both exist on every host: both are withheld as unreadable,
// so every route reads the same set.
function withholdCollisions(units: Map<string, Unit>): void {
  const released = [...units.values()].filter((unit) => unit.state === 'released');
  const files = new Map<string, Unit[]>();
  const directories = new Map<string, Set<string>>();
  for (const unit of released) {
    const folded = fold(unit.path);
    files.set(folded, [...(files.get(folded) ?? []), unit]);
    const segments = unit.path.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      const directory = segments.slice(0, length).join('/');
      const key = fold(directory);
      directories.set(key, (directories.get(key) ?? new Set()).add(directory));
    }
  }
  for (const [folded, group] of files)
    if (group.length > 1 || directories.has(folded))
      for (const unit of group) unit.state = 'unreadable';
  for (const unit of released) {
    const segments = unit.path.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      const spellings = directories.get(fold(segments.slice(0, length).join('/')));
      if (spellings && spellings.size > 1) unit.state = 'unreadable';
    }
  }
}

function changeList(base: Map<string, Unit>, candidate: Map<string, Unit>): Change[] {
  const paths = [...new Set([...base.keys(), ...candidate.keys()])].sort(byBytes);
  const changes: Change[] = [];
  for (const path of paths) {
    const before = base.get(path);
    const after = candidate.get(path);
    if (before && after && before.id === after.id && before.mode === after.mode) continue;
    const released = (unit: Unit | undefined) => !unit || unit.state === 'released';
    changes.push({
      path,
      status: !before ? 'added' : !after ? 'deleted' : 'modified',
      base: before?.state ?? null,
      candidate: after?.state ?? null,
      diff:
        released(before) && released(after)
          ? unifiedDiff(path, before?.text ?? null, after?.text ?? null)
          : null,
    });
  }
  return changes;
}

function packageFile(path: string) {
  const match = /^packages\/([^/]+)\/(.*)$/su.exec(path);
  return match && { name: match[1]!, relative: match[2]! };
}

// One selection for both sides. Only released, changed production files contribute imports.
function selectViewPaths(
  changes: readonly Change[],
  sides: Readonly<Record<Side, ReadonlyMap<string, Unit>>>,
): (path: string) => boolean {
  if (changes.some(({ path }) => !path.startsWith('packages/') && !path.startsWith('docs/')))
    return () => true;

  const paths = new Set(['temrax.config.json', 'package.json', 'pnpm-workspace.yaml']);
  const touched = new Set<string>();
  const imported = new Set<string>();
  for (const { path } of changes) {
    paths.add(path);
    const file = packageFile(path);
    if (!file) continue;
    touched.add(file.name);
    if (!file.relative.startsWith('src/')) continue;
    for (const side of SIDES) {
      const unit = sides[side].get(path);
      if (unit?.state !== 'released') continue;
      for (const dependency of importedPackages(path, unit.text!)) imported.add(dependency);
    }
  }
  return (path) => {
    if (paths.has(path) || /^tsconfig[^/]*\.json$/u.test(path)) return true;
    const file = packageFile(path);
    if (!file) return false;
    return (
      touched.has(file.name) ||
      (imported.has(file.name) &&
        (file.relative.startsWith('src/') || file.relative === 'package.json'))
    );
  };
}

function releasedFiles(units: Map<string, Unit>): ReleasedFile[] {
  return [...units.values()]
    .filter((unit) => unit.state === 'released')
    .sort((a, b) => byBytes(a.path, b.path))
    .map((unit) => ({
      path: unit.path,
      mode: unit.mode,
      id: unit.id,
      sha256: sha256(unit.text!),
      bytes: Buffer.byteLength(unit.text!),
      text: unit.text!,
    }));
}

// The manifest identifies the released material by content: path, object id, digest and size of
// each released file per side, the change list and the omissions. Its bytes are the view hash.
export function viewManifest(view: Omit<ReviewView, 'manifest' | 'sha256'>): string {
  return JSON.stringify({
    format: view.format,
    base: view.base,
    candidate: view.candidate,
    rules: view.rules,
    files: Object.fromEntries(
      SIDES.map((side) => [
        side,
        view.files[side].map((file) => ({
          path: file.path,
          mode: file.mode,
          id: file.id,
          sha256: sha256(file.text),
          bytes: Buffer.byteLength(file.text),
        })),
      ]),
    ),
    changes: view.changes.map(({ path, status, base, candidate }) => ({
      path,
      status,
      base,
      candidate,
    })),
    omissions: view.omissions,
  });
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export interface ViewInput {
  readonly objects: GitObjects;
  readonly base: string;
  readonly candidate: string;
  readonly security: SecurityRules;
}

// Builds the review view of a commit pair from Git objects only.
export async function buildView(input: ViewInput): Promise<ReviewView> {
  const { objects, base, candidate } = input;
  // One copy of the patterns, taken before the first read, decides the view and names it.
  const security: SecurityRules = Object.freeze({
    exclude: Object.freeze([...input.security.exclude]),
    secretPatterns: Object.freeze([...input.security.secretPatterns]),
    ...(input.security.sides === undefined
      ? {}
      : { sides: Object.freeze([...input.security.sides]) }),
    ...(input.security.providerExclude === undefined
      ? {}
      : { providerExclude: Object.freeze([...input.security.providerExclude]) }),
  });
  const released = releasedSides(security);
  if (released.length === 0) throw new ViewRefusal('no commit side is released');
  if (!isObjectId(base) || !isObjectId(candidate) || base.length !== candidate.length)
    throw new ViewRefusal('base and candidate must be full object ids of one format');
  let rules: ReleaseRules;
  let providerExcluded: (path: string) => boolean;
  try {
    rules = releaseRules(security);
    providerExcluded = exclusionMatcher(security.providerExclude ?? []);
  } catch {
    throw new ViewRefusal('invalid exclusion or secret pattern');
  }
  const withheld = new Set<string>();
  let sides: Record<Side, Map<string, Unit>>;
  try {
    sides = {
      base: await sideUnits(objects, base, rules, withheld),
      candidate: await sideUnits(objects, candidate, rules, withheld),
    };
  } catch (error) {
    if (error instanceof ViewRefusal) throw error;
    if (error instanceof GitObjectError) throw new ViewRefusal(error.message);
    throw new ViewRefusal('the Git objects could not be read');
  }
  // The provider's release, on what the global rules released (after their case-collision check,
  // so it never releases more): a side it leaves out, and a file its own exclusions name, are
  // withheld as excluded, with no diff that would show their lines; their content is kept only to
  // refuse a request that carries it.
  for (const side of SIDES)
    for (const unit of sides[side].values())
      if (unit.state === 'released' && (!released.includes(side) || providerExcluded(unit.path))) {
        keepWithheldText(withheld, unit.text);
        unit.state = 'excluded';
      }
  const changes = changeList(sides.base, sides.candidate);
  const selected = selectViewPaths(changes, sides);
  // Outside paths leave no omission. Their text stays protected against copying into a request.
  for (const side of SIDES)
    for (const [path, unit] of sides[side])
      if (!selected(path)) {
        if (unit.state === 'released') keepWithheldText(withheld, unit.text);
        sides[side].delete(path);
      }
  const files = { base: releasedFiles(sides.base), candidate: releasedFiles(sides.candidate) };
  const total = [...files.base, ...files.candidate].reduce((sum, file) => sum + file.bytes, 0);
  if (total > MAX_RELEASED_BYTES) throw new ViewRefusal('released content over the size limit');
  const omissions: Omission[] = SIDES.flatMap((side) =>
    [...sides[side].values()]
      .filter((unit) => unit.state !== 'released')
      .sort((a, b) => byBytes(a.path, b.path))
      .map((unit) => ({ item: `${side}:${unit.path}`, reason: unit.state as WithheldReason })),
  );
  const content = {
    format: VIEW_FORMAT,
    base,
    candidate,
    rules: rulesDigest(security),
    files,
    changes,
    omissions,
  } as const;
  const manifest = viewManifest(content);
  const view = deepFreeze({ ...content, manifest, sha256: sha256(manifest) });
  views.add(view);
  withheldLines.set(view, withheld);
  viewRules.set(view, rules);
  return view;
}

// Whether a view was built here and still has the bytes its hash names. A view is frozen; the
// recomputation also catches an object that only looks like one.
export function isIntactView(view: unknown): view is ReviewView {
  if (!view || typeof view !== 'object' || !views.has(view as ReviewView)) return false;
  const candidate = view as ReviewView;
  const manifest = viewManifest(candidate);
  return manifest === candidate.manifest && sha256(manifest) === candidate.sha256;
}

export function withheldLinesOf(view: ReviewView): ReadonlySet<string> {
  return withheldLines.get(view) ?? new Set();
}

export function rulesOf(view: ReviewView): ReleaseRules {
  const rules = viewRules.get(view);
  if (!rules) throw new ViewRefusal('unknown view');
  return rules;
}

// The items of every changed unit on each side where it exists, for callers that require them.
export function changedItems(view: ReviewView): string[] {
  return view.changes.flatMap((change) =>
    SIDES.filter((side) => change[side] !== null).map((side) => `${side}:${change.path}`),
  );
}

// Every item of a view: released files and omissions.
export function viewItems(view: ReviewView): Set<string> {
  return new Set([
    ...SIDES.flatMap((side) => view.files[side].map((file) => `${side}:${file.path}`)),
    ...view.omissions.map((omission) => omission.item),
  ]);
}
