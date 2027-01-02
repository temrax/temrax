// Process state: fingerprints of the files that make a project's process (rules, roles, model
// choice, prices) at a commit, from Git's own object ids, so a report can say which process a
// delivery ran under and which deliveries changed it. The groups and their paths are settings.
import { createHash } from 'node:crypto';
import type { DeliveryMerge, Landing, LineEntry } from './deliveries.ts';
import { fullId, GitReadFailure, processLog, processPairs, treeFiles } from './local-git.ts';
import { readList } from './read-list.ts';

/** A group name and the repository paths it covers: a file, or a folder with everything below. */
export type ProcessGroups = Readonly<Record<string, readonly string[]>>;

export interface ProcessState {
  readonly commit: string;
  /** Per group: SHA-256 over its files' paths and object ids, or `null` when it has no file. */
  readonly groups: Readonly<Record<string, string | null>>;
}

const GROUP_NAME = /^[a-z][a-z0-9-]{0,31}$/u;
const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]{1,240}(?<!\/)$/u;
const ENTRY = /^[0-7]{6} (blob|tree|commit) ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t(.+)$/su;

/** Checks process groups: names are short lowercase words, paths repository-relative. */
export function checkProcessGroups(groups: unknown): ProcessGroups {
  if (typeof groups !== 'object' || groups === null || Array.isArray(groups))
    throw new TypeError('process groups must be an object');
  const entries = Object.entries(groups);
  if (entries.length === 0 || entries.length > 16)
    throw new TypeError('process groups must name 1 to 16 groups');
  for (const [name, paths] of entries) {
    if (!GROUP_NAME.test(name))
      throw new TypeError(`process group name not allowed: ${JSON.stringify(name)}`);
    const list = readList(
      paths,
      (path: unknown): path is string => typeof path === 'string' && PATH.test(path),
      `process group ${name}`,
    );
    if (list.length === 0 || list.length > 64)
      throw new TypeError(`process group ${name} must list 1 to 64 paths`);
  }
  return Object.freeze(
    Object.fromEntries(entries.map(([name, paths]) => [name, Object.freeze([...paths])])),
  );
}

const covers = (prefix: string, path: string) => path === prefix || path.startsWith(`${prefix}/`);

/**
 * Fingerprints the groups at a commit: every file of the commit's tree that a group's paths cover,
 * sorted by path, as `path NUL object id LF`, hashed with SHA-256. Git's object ids already name
 * the content, so no file is read. A submodule entry counts with its commit id.
 */
export async function readProcessState(
  repository: string,
  commit: string,
  groups: ProcessGroups,
): Promise<ProcessState> {
  const checked = checkProcessGroups(groups);
  return stateOf(commit, checked, entries(await treeFiles(repository, commit)));
}

function entries(tree: string) {
  const files: { readonly path: string; readonly id: string }[] = [];
  for (const entry of tree.split('\0')) {
    if (entry === '') continue;
    const match = ENTRY.exec(entry);
    if (match === null) throw new GitReadFailure('tree-files', null);
    files.push({ path: match[3]!, id: match[2]! });
  }
  return files;
}

function stateOf(
  commit: string,
  groups: ProcessGroups,
  files: readonly { path: string; id: string }[],
): ProcessState {
  const fingerprints: Record<string, string | null> = {};
  for (const [name, paths] of Object.entries(groups)) {
    const own = files
      .filter((file) => paths.some((prefix) => covers(prefix, file.path)))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    fingerprints[name] =
      own.length === 0
        ? null
        : createHash('sha256')
            .update(own.map((file) => `${file.path}\0${file.id}\n`).join(''))
            .digest('hex');
  }
  return Object.freeze({ commit, groups: Object.freeze(fingerprints) });
}

export interface ChangeSize {
  readonly files: number;
  readonly additions: number | null;
  readonly deletions: number | null;
}

export interface ProcessRevision extends ProcessState {
  /** The baseline has a tree but no comparison within the range. */
  readonly size: ChangeSize | null;
}

const HISTORY_MS = 15_000;

interface CommitStep {
  readonly base: string;
  readonly commit: string;
}

function lineSteps(
  line: readonly LineEntry[],
  base: string,
  fromCommit: string,
  toCommit: string,
): readonly CommitStep[] | null {
  const fromIndex = line.findIndex((entry) => entry.commit === fromCommit);
  const toIndex = line.findIndex((entry) => entry.commit === toCommit);
  if (fromIndex === -1 || toIndex < fromIndex) return null;
  const steps: CommitStep[] = [];
  let previous = base;
  const start = base === fromCommit ? fromIndex + 1 : fromIndex;
  for (let index = start; index <= toIndex; index++) {
    const commit = line[index]!.commit;
    steps.push({ base: previous, commit });
    previous = commit;
  }
  return steps;
}

/** Every registered delivery is reported, including all five possible predecessors of
 * each change or mark. Older, unregistered landings cannot contribute a sample. */
export async function readReportHistory(
  repository: string,
  line: {
    merges: readonly DeliveryMerge[];
    landings: readonly Landing[];
    line?: readonly LineEntry[];
  },
  groups: ProcessGroups,
  timeoutMs = HISTORY_MS,
) {
  const first = line.merges[0];
  const last = line.merges.at(-1);
  const tip = line.landings.at(-1);
  let history: readonly ProcessRevision[] = [];
  if (!first || !last) return { history, incomplete: false, timedOut: false };
  const deadline = performance.now() + timeoutMs;
  try {
    const base = first.base ?? first.commit;
    const deliverySteps = line.line ? lineSteps(line.line, base, first.commit, last.commit) : null;
    history =
      deliverySteps !== null
        ? await readSteps(repository, base, deliverySteps, groups, deadline)
        : await readRange(repository, { base, tip: last.commit }, groups, deadline);
    // Later native or unregistered landings can still change the process. Spend only
    // the remaining budget on them and keep the delivery range if the extension fails.
    if (tip && tip.commit !== last.commit) {
      const tailSteps = line.line
        ? lineSteps(line.line, last.commit, last.commit, tip.commit)
        : null;
      const extra =
        tailSteps !== null
          ? await readSteps(repository, last.commit, tailSteps, groups, deadline)
          : await readRange(repository, { base: last.commit, tip: tip.commit }, groups, deadline);
      history = [...history, ...extra.slice(1)];
    }
    return { history, incomplete: false, timedOut: false };
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    return { history, incomplete: true, timedOut: error.timedOut };
  }
}

/** Seed the oldest delivery's parent tree, then apply only the reported range of diffs. */
export function readProcessHistory(
  repository: string,
  range: { base: string; tip: string },
  groups: ProcessGroups,
): Promise<readonly ProcessRevision[]> {
  return readRange(repository, range, groups, performance.now() + HISTORY_MS);
}

function makeBudget(deadline: number) {
  return () => {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new GitReadFailure('process-history', null, true);
    return ms;
  };
}

async function seedBaseline(
  repository: string,
  base: string,
  checked: ProcessGroups,
  remaining: () => number,
) {
  const paths = Object.values(checked).flat();
  const files = new Map<string, string>();
  const tree = entries(await treeFiles(repository, base, remaining()));
  for (const { path, id } of tree)
    if (paths.some((prefix) => covers(prefix, path))) files.set(path, id);
  const baseline: ProcessRevision = { ...stateOf(base, checked, tree), size: null };
  return { files, paths, baseline };
}

function parseStepChanges(
  fields: readonly string[],
  startIndex: number,
  files: Map<string, string>,
  paths: readonly string[],
  checked: ProcessGroups,
  previousGroups: ProcessState['groups'],
  commit: string,
  invalid: () => GitReadFailure,
) {
  let index = startIndex;
  let changed = 0;
  let counted = 0;
  let additions = 0;
  let deletions = 0;
  let binary = false;
  let processChanged = false;
  while (index < fields.length && !fields[index]!.startsWith('@')) {
    const field = fields[index++]!.replace(/^\n/u, '');
    if (field.startsWith(':')) {
      // Without rename detection each raw change has exactly one NUL-delimited path.
      const raw = /^:[0-7]{6} [0-7]{6} [a-f0-9]+ ([a-f0-9]+) ([ADMT])$/u.exec(field);
      const path = fields[index++];
      if (!raw || !fullId.test(raw[1]!) || !path) throw invalid();
      changed++;
      if (paths.some((prefix) => covers(prefix, path))) {
        processChanged = true;
        if (raw[2] === 'D') files.delete(path);
        else files.set(path, raw[1]!);
      }
    } else {
      const stats = /^(\d+|-)\t(\d+|-)\t/u.exec(field);
      if (!stats) throw invalid();
      counted++;
      if (stats[1] === '-' || stats[2] === '-') binary = true;
      else {
        additions += Number(stats[1]);
        deletions += Number(stats[2]);
      }
    }
  }
  if (changed !== counted || ![additions, deletions].every(Number.isSafeInteger)) throw invalid();
  const state = processChanged
    ? stateOf(
        commit,
        checked,
        Array.from(files, ([path, id]) => ({ path, id })),
      )
    : Object.freeze({ commit, groups: previousGroups });
  const revision: ProcessRevision = {
    ...state,
    size: {
      files: changed,
      additions: binary ? null : additions,
      deletions: binary ? null : deletions,
    },
  };
  return { revision, nextIndex: index };
}

async function readSteps(
  repository: string,
  base: string,
  steps: readonly CommitStep[],
  groups: ProcessGroups,
  deadline: number,
): Promise<readonly ProcessRevision[]> {
  const checked = checkProcessGroups(groups);
  if (
    !fullId.test(base) ||
    !steps.every((step) => fullId.test(step.base) && fullId.test(step.commit))
  )
    throw new TypeError('expected full commit ids');
  const invalid = () => new GitReadFailure('process-history', null);
  const remaining = makeBudget(deadline);
  let previous = base;
  for (const step of steps) {
    if (step.base !== previous) throw invalid();
    previous = step.commit;
  }
  const { files, paths, baseline } = await seedBaseline(repository, base, checked, remaining);
  const revisions: ProcessRevision[] = [baseline];
  if (steps.length === 0) {
    remaining();
    return revisions;
  }
  const fields = (await processPairs(repository, steps, remaining())).split('\0');
  if (fields.pop() !== '') throw invalid();
  let index = 0;
  for (const step of steps) {
    remaining();
    if (fields[index++] !== `@${step.commit}`) throw invalid();
    const { revision, nextIndex } = parseStepChanges(
      fields,
      index,
      files,
      paths,
      checked,
      revisions.at(-1)!.groups,
      step.commit,
      invalid,
    );
    index = nextIndex;
    revisions.push(revision);
  }
  remaining();
  if (index !== fields.length || revisions.length !== steps.length + 1) throw invalid();
  return revisions;
}

async function readRange(
  repository: string,
  { base, tip }: { base: string; tip: string },
  groups: ProcessGroups,
  deadline: number,
): Promise<readonly ProcessRevision[]> {
  const checked = checkProcessGroups(groups);
  if (!fullId.test(base) || !fullId.test(tip)) throw new TypeError('expected full commit ids');
  const invalid = () => new GitReadFailure('process-history', null);
  const remaining = makeBudget(deadline);
  const { files, paths, baseline } = await seedBaseline(repository, base, checked, remaining);
  const revisions: ProcessRevision[] = [baseline];
  if (base === tip) {
    remaining();
    return revisions;
  }
  const fields = (await processLog(repository, base, tip, remaining())).split('\0');
  if (fields.pop() !== '') throw invalid();
  let index = 0;
  while (index < fields.length) {
    remaining();
    const header = /^@([a-f0-9]+) ([a-f0-9]+)(?: [a-f0-9]+)*$/u.exec(fields[index++]!);
    if (!header || !fullId.test(header[1]!) || header[2] !== revisions.at(-1)!.commit)
      throw invalid();
    const { revision, nextIndex } = parseStepChanges(
      fields,
      index,
      files,
      paths,
      checked,
      revisions.at(-1)!.groups,
      header[1]!,
      invalid,
    );
    index = nextIndex;
    revisions.push(revision);
  }
  remaining();
  if (revisions.at(-1)!.commit !== tip) throw invalid();
  return revisions;
}

/** The groups whose fingerprint differs between two states of the same groups. */
export function changedGroups(before: ProcessState, after: ProcessState): readonly string[] {
  const names = Object.keys(after.groups);
  if (
    names.length !== Object.keys(before.groups).length ||
    !names.every((name) => Object.hasOwn(before.groups, name))
  )
    throw new TypeError('process states of different groups');
  return names.filter((name) => before.groups[name] !== after.groups[name]);
}
