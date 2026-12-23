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
import type { GitObjects } from './git-objects.ts';
import { retainEntries, type RetainedEntry } from './units.ts';
import {
  buildPathIndex,
  directImportTargets,
  importedPackages,
  parseGoModules,
} from './imports.ts';
import { buildFillOrder, discoverModulesAndConfigs, findNamedDocuments } from './filling.ts';
import { unifiedDiff } from './line-diff.ts';
import {
  blobText,
  entryName,
  fold,
  hasOverlongLine,
  hiddenPathLabel,
  isSafeName,
  MAX_BLOB_BYTES,
  exclusionMatcher,
  releaseRules,
} from './release-rules.ts';
import type {
  ReleaseRules,
  SecurityRules,
  TreeMetadataEntry,
  WithheldReason,
} from './release-rules.ts';

export const VIEW_FORMAT = 'temrax-review-view-v1';
export type Side = 'base' | 'candidate';
export const SIDES: readonly Side[] = ['base', 'candidate'];
export type UnitState = 'released' | WithheldReason;

// Limits of one view. Repositories that fit keep their exact legacy view; larger repositories fill
// up to these exact limits in priority order and list remaining releasable paths by name.
export const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 64;
export const MAX_RELEASED_BYTES = 64 * 1024 * 1024;
// Keep each selective blob read comfortably below the supervisor's 32 MiB stdout ceiling.
const BLOB_BATCH_BYTES = 12 * 1024 * 1024;
const MAX_EXTRA_GO_MODS = 200;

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
  // Present only when the repository exceeded the view limits: filtered paths that did not fit.
  readonly listing?: Readonly<Record<Side, readonly string[]>>;
  readonly listingDigest?: string;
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

export interface StreamedViewSource {
  readonly base: readonly TreeMetadataEntry[];
  readonly candidate: readonly TreeMetadataEntry[];
  readonly readBlobs: (ids: readonly string[]) => Promise<{
    readonly loaded: ReadonlyMap<string, Uint8Array>;
    readonly oversized?: ReadonlyMap<string, number>;
  }>;
}

interface Unit {
  readonly path: string;
  readonly id: string;
  readonly mode: string;
  state: UnitState;
  readonly text: string | null;
}

interface MetaFile {
  readonly path: string;
  readonly mode: string;
  readonly id: string;
  readonly bytes: number | null;
}

interface MetaWithheld {
  readonly path: string;
  readonly mode: string;
  id: string;
  readonly reason: WithheldReason;
}

interface SideMetadata {
  readonly releasable: Map<string, MetaFile>;
  readonly withheld: Map<string, MetaWithheld>;
}

type BlobClassification =
  | { readonly state: 'released'; readonly text: string; readonly bytes: number }
  | { readonly state: 'unreadable' | 'redacted'; readonly text: null; readonly bytes: 0 };

const views = new WeakSet<ReviewView>();
const planningViews = new WeakSet<ReviewView>();

/** A base-only QA read has no candidate, even though both binding slots name the base. */
export function baseOnlyView(view: ReviewView): boolean {
  return planningViews.has(view);
}
// The release rules a view was built with; its request is checked against the same rules.
const viewRules = new WeakMap<ReviewView, ReleaseRules>();

export const sha256 = (text: string | Uint8Array): string =>
  createHash('sha256').update(text).digest('hex');

/** Deterministic digest covering every listed-but-unloaded path of a filled view. */
export function listingDigestOf(listing: Readonly<Record<Side, readonly string[]>>): string {
  return sha256(SIDES.flatMap((side) => listing[side].map((path) => `${side}:${path}`)).join('\n'));
}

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

const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function splitRawSegments(rawPath: Uint8Array): Uint8Array[] | null {
  if (rawPath.length === 0 || rawPath[0] === 0x2f || rawPath[rawPath.length - 1] === 0x2f)
    return null;
  const segments: Uint8Array[] = [];
  let start = 0;
  for (let index = 0; index <= rawPath.length; index += 1) {
    if (index === rawPath.length || rawPath[index] === 0x2f) {
      if (index === start) return null;
      segments.push(rawPath.subarray(start, index));
      start = index + 1;
    }
  }
  return segments;
}

// Collects tree metadata from GitObjects without reading excluded subtrees or any blobs yet.
async function metadataFromObjects(
  objects: GitObjects,
  commit: string,
  rules: ReleaseRules,
): Promise<SideMetadata> {
  const length = commit.length as 40 | 64;
  const releasable = new Map<string, MetaFile>();
  const withheld = new Map<string, MetaWithheld>();
  const walk = async (tree: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new ViewRefusal('tree too deep');
    for (const entry of treeEntries(await readVerified(objects, tree, 'tree'), length)) {
      const directory = entry.mode === MODES.tree;
      const slash = directory ? '/' : '';
      const name = entryName(entry.name);
      if (name === null) {
        const path = `${prefix}${hiddenPathLabel('name not UTF-8', entry.name)}${slash}`;
        withheld.set(path, { path, mode: entry.mode, id: entry.id, reason: 'unreadable' });
        continue;
      }
      const path = `${prefix}${name}`;
      if (rules.secret(path)) {
        const label = `${prefix}${hiddenPathLabel('secret-like name', path)}${slash}`;
        withheld.set(label, { path: label, mode: entry.mode, id: entry.id, reason: 'redacted' });
        continue;
      }
      if (rules.excluded(path)) {
        const key = `${path}${slash}`;
        withheld.set(key, { path: key, mode: entry.mode, id: entry.id, reason: 'excluded' });
        continue;
      }
      if (!isSafeName(name)) {
        const key = `${path}${slash}`;
        withheld.set(key, { path: key, mode: entry.mode, id: entry.id, reason: 'unreadable' });
      } else if (directory) {
        await walk(entry.id, `${path}/`, depth + 1);
      } else if (entry.mode === MODES.link || entry.mode === MODES.submodule) {
        withheld.set(path, { path, mode: entry.mode, id: entry.id, reason: 'unreadable' });
      } else {
        releasable.set(path, { path, mode: entry.mode, id: entry.id, bytes: null });
      }
    }
  };
  await walk(commitTree(await readVerified(objects, commit, 'commit'), length), '', 0);
  return { releasable, withheld };
}

// Classifies streamed raw tree metadata using global path rules (Claim 5) without reading blobs.
function metadataFromStreamed(
  entries: readonly TreeMetadataEntry[],
  rules: ReleaseRules,
): SideMetadata {
  const releasable = new Map<string, MetaFile>();
  const withheld = new Map<string, MetaWithheld>();
  const dirLeaves = new Map<string, string[]>();
  const recordDirWithheld = (
    dirPath: string,
    reason: WithheldReason,
    leafRawPath: Uint8Array,
    leafMode: string,
    leafId: string,
  ) => {
    if (!withheld.has(dirPath))
      withheld.set(dirPath, { path: dirPath, mode: MODES.tree, id: '', reason });
    let leaves = dirLeaves.get(dirPath);
    if (leaves === undefined) dirLeaves.set(dirPath, (leaves = []));
    leaves.push(`${Buffer.from(leafRawPath).toString('base64')}:${leafMode}:${leafId}`);
  };

  for (const entry of entries) {
    const segments = splitRawSegments(entry.rawPath);
    if (segments === null) {
      const path = hiddenPathLabel('unsafe path', entry.rawPath);
      if (!withheld.has(path))
        withheld.set(path, { path, mode: entry.mode, id: entry.id, reason: 'unreadable' });
      continue;
    }
    let prefix = '';
    let blockedDirectory = false;
    for (let index = 0; index < segments.length - 1; index += 1) {
      if (index >= MAX_DEPTH) throw new ViewRefusal('tree too deep');
      const segment = segments[index]!;
      const name = entryName(segment);
      if (name === null) {
        recordDirWithheld(
          `${prefix}${hiddenPathLabel('name not UTF-8', segment)}/`,
          'unreadable',
          entry.rawPath,
          entry.mode,
          entry.id,
        );
        blockedDirectory = true;
        break;
      }
      const directory = `${prefix}${name}`;
      if (rules.secret(directory)) {
        recordDirWithheld(
          `${prefix}${hiddenPathLabel('secret-like name', directory)}/`,
          'redacted',
          entry.rawPath,
          entry.mode,
          entry.id,
        );
        blockedDirectory = true;
        break;
      }
      if (rules.excluded(directory)) {
        recordDirWithheld(`${directory}/`, 'excluded', entry.rawPath, entry.mode, entry.id);
        blockedDirectory = true;
        break;
      }
      if (!isSafeName(name)) {
        recordDirWithheld(`${directory}/`, 'unreadable', entry.rawPath, entry.mode, entry.id);
        blockedDirectory = true;
        break;
      }
      prefix = `${directory}/`;
    }
    if (blockedDirectory) continue;
    if (segments.length - 1 > MAX_DEPTH) throw new ViewRefusal('tree too deep');

    const leaf = segments[segments.length - 1]!;
    const name = entryName(leaf);
    if (name === null) {
      const path = `${prefix}${hiddenPathLabel('name not UTF-8', leaf)}`;
      withheld.set(path, { path, mode: entry.mode, id: entry.id, reason: 'unreadable' });
      continue;
    }
    const path = `${prefix}${name}`;
    if (rules.secret(path)) {
      const label = `${prefix}${hiddenPathLabel('secret-like name', path)}`;
      withheld.set(label, { path: label, mode: entry.mode, id: entry.id, reason: 'redacted' });
      continue;
    }
    if (rules.excluded(path)) {
      withheld.set(path, { path, mode: entry.mode, id: entry.id, reason: 'excluded' });
      continue;
    }
    if (!isSafeName(name) || entry.mode === MODES.link || entry.mode === MODES.submodule) {
      withheld.set(path, { path, mode: entry.mode, id: entry.id, reason: 'unreadable' });
      continue;
    }
    if (entry.bytes === null || entry.bytes > MAX_BLOB_BYTES) {
      withheld.set(path, { path, mode: entry.mode, id: entry.id, reason: 'unreadable' });
      continue;
    }
    releasable.set(path, { path, mode: entry.mode, id: entry.id, bytes: entry.bytes });
  }

  for (const [dirPath, leaves] of dirLeaves) {
    const item = withheld.get(dirPath);
    if (item) item.id = sha256(leaves.sort().join('\n'));
  }
  return { releasable, withheld };
}

// Finds paths that collide in ASCII case with another path or with an ancestor directory spelling.
function collidingPaths(paths: Iterable<string>): Set<string> {
  const list = [...paths];
  const files = new Map<string, string[]>();
  const directories = new Map<string, Set<string>>();
  for (const path of list) {
    const folded = fold(path);
    let group = files.get(folded);
    if (group === undefined) files.set(folded, (group = []));
    group.push(path);
    const segments = path.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      const directory = segments.slice(0, length).join('/');
      const key = fold(directory);
      let spellings = directories.get(key);
      if (spellings === undefined) directories.set(key, (spellings = new Set()));
      spellings.add(directory);
    }
  }
  const collisions = new Set<string>();
  for (const [folded, group] of files)
    if (group.length > 1 || directories.has(folded)) for (const path of group) collisions.add(path);
  for (const path of list) {
    const segments = path.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      const spellings = directories.get(fold(segments.slice(0, length).join('/')));
      if (spellings && spellings.size > 1) collisions.add(path);
    }
  }
  return collisions;
}

// Two released files whose paths differ only in case, or a file whose path is another file's
// directory in another case, cannot both exist on every host: both are withheld as unreadable,
// so every route reads the same set.
function withholdCollisions(units: Map<string, Unit>): void {
  const released = [...units.values()].filter((unit) => unit.state === 'released');
  const collided = collidingPaths(released.map((unit) => unit.path));
  for (const unit of released) if (collided.has(unit.path)) unit.state = 'unreadable';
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

// Legacy narrow selection for Temrax-style `packages/` + `docs/` repositories that fit the limits.
function selectViewPaths(
  changedPaths: readonly string[],
  changedTexts: Readonly<Record<Side, ReadonlyMap<string, string>>>,
): (path: string) => boolean {
  if (changedPaths.some((path) => !path.startsWith('packages/') && !path.startsWith('docs/')))
    return () => true;

  const paths = new Set(['temrax.config.json', 'package.json', 'pnpm-workspace.yaml']);
  const touched = new Set<string>();
  const imported = new Set<string>();
  for (const path of changedPaths) {
    paths.add(path);
    const file = packageFile(path);
    if (!file) continue;
    touched.add(file.name);
    if (!file.relative.startsWith('src/')) continue;
    for (const side of SIDES) {
      const text = changedTexts[side].get(path);
      if (text === undefined) continue;
      for (const dependency of importedPackages(path, text)) imported.add(dependency);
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
// each released file per side, the change list, the omissions, and (when truncated) listingDigest.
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
    ...(view.listingDigest === undefined ? {} : { listingDigest: view.listingDigest }),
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
  readonly objects?: GitObjects;
  readonly streamed?: StreamedViewSource;
  readonly base: string;
  readonly candidate: string;
  readonly security: SecurityRules;
  readonly baseOnly?: boolean;
}

function createBlobLoader(
  input: ViewInput,
  rules: ReleaseRules,
): {
  readonly cache: Map<string, BlobClassification>;
  readonly load: (entries: readonly MetaFile[]) => Promise<void>;
} {
  const cache = new Map<string, BlobClassification>();
  const classify = (bytes: Uint8Array): BlobClassification => {
    const text = blobText(bytes);
    if (bytes.length > MAX_BLOB_BYTES || text === null || hasOverlongLine(text))
      return { state: 'unreadable', text: null, bytes: 0 };
    if (rules.secret(text)) return { state: 'redacted', text: null, bytes: 0 };
    return { state: 'released', text, bytes: Buffer.byteLength(text) };
  };

  const load = async (entries: readonly MetaFile[]): Promise<void> => {
    const pending: MetaFile[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (cache.has(entry.id) || seen.has(entry.id)) continue;
      seen.add(entry.id);
      pending.push(entry);
    }
    if (pending.length === 0) return;

    if (input.streamed) {
      let batch: string[] = [];
      let batchBytes = 0;
      const flush = async () => {
        if (batch.length === 0) return;
        const { loaded, oversized } = await input.streamed!.readBlobs(batch);
        for (const id of batch) {
          if (oversized?.has(id)) {
            cache.set(id, { state: 'unreadable', text: null, bytes: 0 });
            continue;
          }
          const bytes = loaded.get(id);
          if (bytes === undefined) throw new ViewRefusal(`missing blob ${id}`);
          cache.set(id, classify(bytes));
        }
        batch = [];
        batchBytes = 0;
      };
      for (const entry of pending) {
        const size = entry.bytes ?? MAX_BLOB_BYTES;
        if (batch.length > 0 && batchBytes + size > BLOB_BATCH_BYTES) await flush();
        batch.push(entry.id);
        batchBytes += size;
      }
      await flush();
      return;
    }

    const objects = input.objects!;
    for (const entry of pending) {
      const bytes = await readVerified(objects, entry.id, 'blob');
      cache.set(entry.id, classify(bytes));
    }
  };

  return { cache, load };
}

function changedMetadataPaths(base: SideMetadata, candidate: SideMetadata): string[] {
  const all = new Set<string>([
    ...base.releasable.keys(),
    ...base.withheld.keys(),
    ...candidate.releasable.keys(),
    ...candidate.withheld.keys(),
  ]);
  const changed: string[] = [];
  for (const path of all) {
    const before = base.releasable.get(path) ?? base.withheld.get(path);
    const after = candidate.releasable.get(path) ?? candidate.withheld.get(path);
    if (before && after && before.id === after.id && before.mode === after.mode) continue;
    changed.push(path);
  }
  return changed.sort(byBytes);
}

// Builds the review view of a commit pair from Git objects or two-phase streamed metadata + blobs.
export async function buildView(input: ViewInput): Promise<ReviewView> {
  const { base, candidate } = input;
  if (!input.objects && !input.streamed)
    throw new ViewRefusal('view requires Git objects or streamed metadata');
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
  // Planning sees the released base tree, even before the first implementation commit.
  if (input.baseOnly && (base !== candidate || !released.includes('base')))
    throw new ViewRefusal('QA requires a released base');

  let meta: Record<Side, SideMetadata>;
  try {
    if (input.streamed) {
      meta = {
        base: metadataFromStreamed(input.streamed.base, rules),
        candidate: input.baseOnly
          ? { releasable: new Map(), withheld: new Map() }
          : metadataFromStreamed(input.streamed.candidate, rules),
      };
    } else {
      meta = {
        base: await metadataFromObjects(input.objects!, base, rules),
        candidate: input.baseOnly
          ? { releasable: new Map(), withheld: new Map() }
          : await metadataFromObjects(input.objects!, candidate, rules),
      };
    }
  } catch (error) {
    if (error instanceof ViewRefusal) throw error;
    if (error instanceof GitObjectError) throw new ViewRefusal(error.message);
    throw new ViewRefusal('the Git objects could not be read');
  }

  const loader = createBlobLoader(input, rules);
  const changedPaths = input.baseOnly ? [] : changedMetadataPaths(meta.base, meta.candidate);

  const withinEntryCap =
    meta.base.releasable.size + meta.base.withheld.size <= MAX_ENTRIES &&
    meta.candidate.releasable.size + meta.candidate.withheld.size <= MAX_ENTRIES;

  try {
    // Load changed blobs up front so selection and change classification are exact.
    if (changedPaths.length > 0) {
      const changedFiles: MetaFile[] = [];
      for (const path of changedPaths) {
        for (const side of SIDES) {
          const entry = meta[side].releasable.get(path);
          if (entry) changedFiles.push(entry);
        }
      }
      await loader.load(changedFiles);
    }

    if (withinEntryCap) {
      const small = await tryBuildSmallView({
        input,
        base,
        candidate,
        security,
        rules,
        released,
        providerExcluded,
        meta,
        changedPaths,
        loader,
      });
      if (small !== null) return small;
    }

    return await buildFilledView({
      input,
      base,
      candidate,
      security,
      rules,
      released,
      providerExcluded,
      meta,
      changedPaths,
      loader,
    });
  } catch (error) {
    if (error instanceof ViewRefusal) throw error;
    if (error instanceof GitObjectError) throw new ViewRefusal(error.message);
    throw new ViewRefusal('the Git objects could not be read');
  }
}

interface BuildContext {
  readonly input: ViewInput;
  readonly base: string;
  readonly candidate: string;
  readonly security: SecurityRules;
  readonly rules: ReleaseRules;
  readonly released: readonly Side[];
  readonly providerExcluded: (path: string) => boolean;
  readonly meta: Record<Side, SideMetadata>;
  readonly changedPaths: readonly string[];
  readonly loader: ReturnType<typeof createBlobLoader>;
}

function finalizeView(
  ctx: BuildContext,
  files: Record<Side, ReleasedFile[]>,
  changes: Change[],
  omissions: Omission[],
  retainedSides: Record<Side, Map<string, RetainedEntry>>,
  listing?: Record<Side, string[]>,
): ReviewView {
  const hasListing =
    listing !== undefined && (listing.base.length > 0 || listing.candidate.length > 0);
  const content = {
    format: VIEW_FORMAT,
    base: ctx.base,
    candidate: ctx.candidate,
    rules: rulesDigest(ctx.security),
    files,
    changes,
    omissions,
    ...(hasListing ? { listing, listingDigest: listingDigestOf(listing!) } : {}),
  } as const;
  const manifest = viewManifest(content);
  const view = deepFreeze({ ...content, manifest, sha256: sha256(manifest) });
  if (!ctx.input.baseOnly) retainEntries(view, retainedSides);
  views.add(view);
  if (ctx.input.baseOnly) planningViews.add(view);
  viewRules.set(view, ctx.rules);
  return view;
}

// Legacy byte-for-byte path for repositories that fit within MAX_ENTRIES and MAX_RELEASED_BYTES.
async function tryBuildSmallView(ctx: BuildContext): Promise<ReviewView | null> {
  const { input, meta, changedPaths, loader, released, providerExcluded } = ctx;
  const isSelected = (() => {
    if (input.baseOnly) return () => true;
    // Compute case collisions among globally released changed files before running selectViewPaths.
    const changedTexts: Record<Side, Map<string, string>> = {
      base: new Map(),
      candidate: new Map(),
    };
    for (const side of SIDES) {
      const sideCollisions = collidingPaths(meta[side].releasable.keys());
      for (const path of changedPaths) {
        const entry = meta[side].releasable.get(path);
        if (!entry || !released.includes(side) || providerExcluded(path)) continue;
        const classified = loader.cache.get(entry.id);
        if (classified?.state === 'released' && !sideCollisions.has(path))
          changedTexts[side].set(path, classified.text);
      }
    }
    return selectViewPaths(changedPaths, changedTexts);
  })();

  // Check whether the selected releasable set fits within MAX_RELEASED_BYTES before bulk loading.
  const toLoad: MetaFile[] = [];
  let knownBytes = 0;
  let allSizesKnown = true;
  for (const side of SIDES) {
    const sideCollisions = collidingPaths(meta[side].releasable.keys());
    const sideAllowed = released.includes(side);
    for (const entry of meta[side].releasable.values()) {
      const neededForView = isSelected(entry.path);
      const neededForManifest = /^packages\/[^/]+\/package\.json$/u.test(entry.path);
      const neededForCollision = sideCollisions.has(entry.path);
      if (!neededForView && !neededForManifest && !neededForCollision) continue;
      if (neededForView && sideAllowed && !providerExcluded(entry.path)) {
        if (entry.bytes === null) allSizesKnown = false;
        else knownBytes += entry.bytes;
      }
      toLoad.push(entry);
    }
  }

  // In streamed mode, if known releasable bytes already exceed MAX_RELEASED_BYTES, switch straight
  // to the filling pipeline without reading excess blobs (unless there are many binary/excluded files).
  if (allSizesKnown && knownBytes > MAX_RELEASED_BYTES) return null;

  await loader.load(toLoad);

  const buildSideUnits = (side: Side): Map<string, Unit> => {
    const units = new Map<string, Unit>();
    for (const item of meta[side].withheld.values())
      units.set(item.path, {
        path: item.path,
        id: item.id,
        mode: item.mode,
        state: item.reason,
        text: null,
      });
    for (const entry of meta[side].releasable.values()) {
      const classified = loader.cache.get(entry.id);
      if (classified === undefined) {
        units.set(entry.path, {
          path: entry.path,
          id: entry.id,
          mode: entry.mode,
          state: 'released',
          text: null,
        });
      } else {
        units.set(entry.path, {
          path: entry.path,
          id: entry.id,
          mode: entry.mode,
          state: classified.state,
          text: classified.text,
        });
      }
    }
    withholdCollisions(units);
    for (const unit of units.values())
      if (unit.state === 'released' && (!released.includes(side) || providerExcluded(unit.path)))
        unit.state = 'excluded';
    return units;
  };

  const sides = {
    base: buildSideUnits('base'),
    candidate: input.baseOnly ? new Map<string, Unit>() : buildSideUnits('candidate'),
  };
  const changes = input.baseOnly ? [] : changeList(sides.base, sides.candidate);
  const original = {
    base: new Map<string, RetainedEntry>(sides.base),
    candidate: new Map<string, RetainedEntry>(sides.candidate),
  };

  if (!input.baseOnly) {
    // Re-evaluate selectViewPaths with the exact post-collision released texts (handles the rare
    // case where a changed file collided with a non-released sibling).
    const exactTexts: Record<Side, Map<string, string>> = { base: new Map(), candidate: new Map() };
    for (const side of SIDES)
      for (const { path } of changes) {
        const unit = sides[side].get(path);
        if (unit?.state === 'released' && unit.text !== null) exactTexts[side].set(path, unit.text);
      }
    const exactSelected = selectViewPaths(
      changes.map((c) => c.path),
      exactTexts,
    );
    for (const side of SIDES)
      for (const path of sides[side].keys()) if (!exactSelected(path)) sides[side].delete(path);
  }

  const files = { base: releasedFiles(sides.base), candidate: releasedFiles(sides.candidate) };
  const total = [...files.base, ...files.candidate].reduce((sum, file) => sum + file.bytes, 0);
  if (total > MAX_RELEASED_BYTES) return null;

  const omissions: Omission[] = SIDES.flatMap((side) =>
    [...sides[side].values()]
      .filter((unit) => unit.state !== 'released')
      .sort((a, b) => byBytes(a.path, b.path))
      .map((unit) => ({ item: `${side}:${unit.path}`, reason: unit.state as WithheldReason })),
  );
  return finalizeView(ctx, files, changes, omissions, original);
}

// Filling pipeline for repositories exceeding MAX_ENTRIES or MAX_RELEASED_BYTES.
async function buildFilledView(ctx: BuildContext): Promise<ReviewView> {
  const { input, meta, changedPaths, loader, released, providerExcluded } = ctx;

  // Apply case-collision withholding BEFORE provider exclusions and BEFORE filling/listing.
  for (const side of SIDES) {
    const collided = collidingPaths(meta[side].releasable.keys());
    for (const path of collided) {
      const entry = meta[side].releasable.get(path)!;
      meta[side].releasable.delete(path);
      meta[side].withheld.set(path, {
        path,
        mode: entry.mode,
        id: entry.id,
        reason: 'unreadable',
      });
    }
    const sideAllowed = released.includes(side);
    for (const [path, entry] of [...meta[side].releasable]) {
      if (!sideAllowed || providerExcluded(path)) {
        meta[side].releasable.delete(path);
        meta[side].withheld.set(path, {
          path,
          mode: entry.mode,
          id: entry.id,
          reason: 'excluded',
        });
      }
    }
  }

  const loadedUnits: Record<Side, Map<string, Unit>> = { base: new Map(), candidate: new Map() };
  const loadedPathSets: Record<Side, Set<string>> = { base: new Set(), candidate: new Set() };
  const sideEntryCounts: Record<Side, number> = { base: 0, candidate: 0 };
  let usedBytes = 0;

  const admitPath = (path: string, required: boolean): boolean => {
    const entries: { side: Side; entry: MetaFile; classified: BlobClassification }[] = [];
    let deltaBytes = 0;
    const deltaCount: Record<Side, number> = { base: 0, candidate: 0 };
    for (const side of SIDES) {
      const entry = meta[side].releasable.get(path);
      if (!entry) continue;
      const classified = loader.cache.get(entry.id);
      if (!classified) continue;
      if (classified.state !== 'released') {
        meta[side].releasable.delete(path);
        meta[side].withheld.set(path, {
          path,
          mode: entry.mode,
          id: entry.id,
          reason: classified.state,
        });
        continue;
      }
      entries.push({ side, entry, classified });
      deltaBytes += classified.bytes;
      deltaCount[side] += 1;
    }
    if (entries.length === 0) return true;
    const fitsBytes = usedBytes + deltaBytes <= MAX_RELEASED_BYTES;
    const fitsCount =
      sideEntryCounts.base + deltaCount.base <= MAX_ENTRIES &&
      sideEntryCounts.candidate + deltaCount.candidate <= MAX_ENTRIES;
    if (!fitsBytes || !fitsCount) {
      if (required)
        throw new ViewRefusal(
          !fitsCount ? `more than ${MAX_ENTRIES} entries` : 'released content over the size limit',
        );
      return false;
    }
    for (const { side, entry, classified } of entries) {
      loadedUnits[side].set(path, {
        path,
        id: entry.id,
        mode: entry.mode,
        state: 'released',
        text: classified.text,
      });
      loadedPathSets[side].add(path);
      sideEntryCounts[side] += 1;
    }
    usedBytes += deltaBytes;
    return true;
  };

  // Tier 1: changed files are always admitted first (fails fast if changed files alone overflow).
  const changedSet = new Set(changedPaths);
  for (const path of changedPaths) admitPath(path, true);

  const allReleasablePaths = [
    ...new Set([...meta.base.releasable.keys(), ...meta.candidate.releasable.keys()]),
  ].sort(byBytes);
  const pathIndex = buildPathIndex(allReleasablePaths);
  const { configs, moduleDirs } = discoverModulesAndConfigs(changedPaths, pathIndex);

  // Pre-load config manifests and go.mod files so Tier 2 imports & Tier 3 named docs resolve cleanly.
  const preLoadEntries: MetaFile[] = [];
  let goModCount = 0;
  const wantPreLoad = new Set<string>(configs);
  for (const path of allReleasablePaths) {
    if (
      (path === 'go.mod' || path.endsWith('/go.mod')) &&
      goModCount < MAX_EXTRA_GO_MODS &&
      !wantPreLoad.has(path)
    ) {
      wantPreLoad.add(path);
      goModCount += 1;
    } else if (/^packages\/[^/]+\/package\.json$/u.test(path)) {
      wantPreLoad.add(path);
    }
  }
  for (const path of wantPreLoad) {
    for (const side of SIDES) {
      const entry = meta[side].releasable.get(path);
      if (entry) preLoadEntries.push(entry);
    }
  }
  await loader.load(preLoadEntries);

  const manifestsBySide: Record<Side, Map<string, string>> = {
    base: new Map(),
    candidate: new Map(),
  };
  for (const side of SIDES) {
    for (const path of wantPreLoad) {
      const entry = meta[side].releasable.get(path);
      if (!entry) continue;
      const classified = loader.cache.get(entry.id);
      if (classified?.state === 'released') manifestsBySide[side].set(path, classified.text);
    }
  }
  const goModulesBySide = {
    base: parseGoModules(manifestsBySide.base),
    candidate: parseGoModules(manifestsBySide.candidate),
  };

  // Tier 2: direct 1-hop imports from released changed files on both sides.
  const directImports = new Set<string>();
  const docScanTexts: string[] = [];
  for (const side of SIDES) {
    const agents = manifestsBySide[side].get('AGENTS.md');
    if (agents !== undefined) docScanTexts.push(agents);
    for (const path of changedPaths) {
      const entry = meta[side].releasable.get(path);
      if (!entry) continue;
      const classified = loader.cache.get(entry.id);
      if (classified?.state !== 'released') continue;
      docScanTexts.push(classified.text);
      for (const dep of directImportTargets(path, classified.text, pathIndex, {
        manifests: manifestsBySide[side],
        goModules: goModulesBySide[side],
      }))
        directImports.add(dep);
    }
  }
  const namedDocs = findNamedDocuments(docScanTexts, pathIndex.paths);

  const fillOrder = buildFillOrder({
    allPaths: allReleasablePaths,
    changed: changedPaths,
    directImports: [...directImports],
    configs,
    namedDocs,
    moduleDirs,
  });

  // Fill Tiers 2–5 in priority order in bounded blob batches until view limits are full.
  const remaining = fillOrder.filter((path) => !changedSet.has(path));
  let cursor = 0;
  while (cursor < remaining.length && MAX_RELEASED_BYTES - usedBytes >= 256) {
    const batchPaths: string[] = [];
    const batchMeta: MetaFile[] = [];
    let estBatchBytes = 0;
    let estBudgetLeft = MAX_RELEASED_BYTES - usedBytes;
    let estBaseLeft = MAX_ENTRIES - sideEntryCounts.base;
    let estCandLeft = MAX_ENTRIES - sideEntryCounts.candidate;
    const seenOids = new Set<string>();

    while (cursor < remaining.length && estBatchBytes < BLOB_BATCH_BYTES && estBudgetLeft >= 256) {
      const path = remaining[cursor]!;
      cursor += 1;
      const baseEntry = meta.base.releasable.get(path);
      const candEntry = meta.candidate.releasable.get(path);
      const needBase = baseEntry ? 1 : 0;
      const needCand = candEntry ? 1 : 0;
      if (needBase === 0 && needCand === 0) continue;
      if (needBase > estBaseLeft || needCand > estCandLeft) continue;
      const pathBytes = (baseEntry?.bytes ?? 0) + (candEntry?.bytes ?? 0);
      if (pathBytes > estBudgetLeft) continue;

      batchPaths.push(path);
      estBudgetLeft -= pathBytes;
      estBaseLeft -= needBase;
      estCandLeft -= needCand;
      for (const entry of [baseEntry, candEntry]) {
        if (!entry || loader.cache.has(entry.id) || seenOids.has(entry.id)) continue;
        seenOids.add(entry.id);
        batchMeta.push(entry);
        estBatchBytes += entry.bytes ?? 65_536;
      }
    }

    if (batchPaths.length === 0) break;
    await loader.load(batchMeta);
    for (const path of batchPaths) admitPath(path, false);
  }

  // Build changes over ALL changed paths (loaded + withheld).
  const changeSides: Record<Side, Map<string, Unit>> = { base: new Map(), candidate: new Map() };
  for (const side of SIDES) {
    for (const path of changedPaths) {
      const loaded = loadedUnits[side].get(path);
      if (loaded) {
        changeSides[side].set(path, loaded);
        continue;
      }
      const item = meta[side].withheld.get(path);
      if (item)
        changeSides[side].set(path, {
          path: item.path,
          id: item.id,
          mode: item.mode,
          state: item.reason,
          text: null,
        });
    }
  }
  const changes = input.baseOnly ? [] : changeList(changeSides.base, changeSides.candidate);
  const files = {
    base: releasedFiles(loadedUnits.base),
    candidate: releasedFiles(loadedUnits.candidate),
  };
  const omissions: Omission[] = SIDES.flatMap((side) =>
    [...meta[side].withheld.values()]
      .sort((a, b) => byBytes(a.path, b.path))
      .map((item) => ({ item: `${side}:${item.path}`, reason: item.reason })),
  );
  const listing: Record<Side, string[]> = {
    base: [...meta.base.releasable.keys()]
      .filter((path) => !loadedPathSets.base.has(path))
      .sort(byBytes),
    candidate: [...meta.candidate.releasable.keys()]
      .filter((path) => !loadedPathSets.candidate.has(path))
      .sort(byBytes),
  };

  // Build retained entries from ALL metadata (loaded + listed + withheld) so contentKey stays exact
  // without loading unloaded blobs and without depending on listingDigest.
  const retainedSides: Record<Side, Map<string, RetainedEntry>> = {
    base: new Map(),
    candidate: new Map(),
  };
  for (const side of SIDES) {
    for (const item of meta[side].withheld.values())
      retainedSides[side].set(item.path, {
        state: item.reason,
        text: null,
        id: item.id,
        mode: item.mode,
      });
    for (const entry of meta[side].releasable.values()) {
      const loaded = loadedUnits[side].get(entry.path);
      const manifestText = manifestsBySide[side].get(entry.path) ?? null;
      retainedSides[side].set(entry.path, {
        state: 'released',
        text: loaded?.text ?? manifestText,
        id: entry.id,
        mode: entry.mode,
      });
    }
  }

  return finalizeView(ctx, files, changes, omissions, retainedSides, listing);
}

// Whether a view was built here and still has the bytes its hash names. A view is frozen; the
// recomputation also catches an object that only looks like one.
export function isIntactView(view: unknown): view is ReviewView {
  if (!view || typeof view !== 'object' || !views.has(view as ReviewView)) return false;
  const candidate = view as ReviewView;
  if ((candidate.listing === undefined) !== (candidate.listingDigest === undefined)) return false;
  if (
    candidate.listing !== undefined &&
    listingDigestOf(candidate.listing) !== candidate.listingDigest
  )
    return false;
  const manifest = viewManifest(candidate);
  return manifest === candidate.manifest && sha256(manifest) === candidate.sha256;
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
