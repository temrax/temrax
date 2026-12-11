// The queue run's history (stage 1b, row M7.6b; `docs/design/queue-gate.md`, "History, retention and
// evidence import"): the index G carries forward from run to run, keyed by package and scaffold
// digest, read exactly from a donor's artifact; the growth basis the server chooses from it by
// package (the architect's decision of 2026-12-11: a server scaffold binds the group commit, so no
// confirmation can name it in advance); the growth history V's run and G's judgement use in place of
// the host's approval store and journal; the next index; and the check that the published stores
// only grew. All pure but the last, which asks Git.
import { createHash } from 'node:crypto';
import type { CiHistoryRun } from '@temrax/schema/ci';
import { CiRecordRefusal, parseCiRecord } from '@temrax/schema/ci';
import {
  parseVerifyRecord,
  VerifyRecordRefusal,
  type BasePlan,
  type Dispatch,
  type GreenRecord,
  type HistoryEntry,
  type HistoryIndex,
  type PlanScaffold,
  type RecordTip,
  type StepRecord,
  type VerifyRecordKind,
  type VerifyRecords,
} from '@temrax/schema/verify';
import { canonicalJson, canonicalText, recordDigest } from './canonical.ts';
import { gitText, isAncestor, type GitRepository } from './git.ts';
import type { BasisRun, GrowthBasis, RunCases } from './growth.ts';

/** How long an entry stays a basis: artifacts live at most 90 days (`queue-gate.md`, "Retention"). */
export const historyRetentionDays = 90;

/** Why a donor's history artifact cannot be read; the run then has no donor. */
export class HistoryRefusal extends Error {
  readonly code: 'manifest_unreadable' | 'evidence_unbound' | 'index_unreadable' | 'entry_unbound';
  constructor(code: HistoryRefusal['code']) {
    super(code);
    this.name = 'HistoryRefusal';
    this.code = code;
  }
}

/**
 * A history read exactly: its manifest, its index, and every record of every entry by digest. The
 * basis P carries in its plan has no manifest of its own (`readCarriedBasis`).
 */
export interface History {
  readonly manifest: CiHistoryRun | null;
  readonly index: HistoryIndex;
  /** The record files of the artifact by digest, as their exact texts. */
  readonly texts: ReadonlyMap<string, string>;
  readonly scaffolds: ReadonlyMap<string, PlanScaffold>;
  readonly plans: ReadonlyMap<string, BasePlan>;
  readonly greens: ReadonlyMap<string, GreenRecord>;
  readonly steps: ReadonlyMap<string, StepRecord>;
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const same = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/**
 * Reads a history artifact exactly: the manifest (`ci-history-run`), every file under the digest
 * of its bytes and named by the manifest, the index, and every record each entry names, which must
 * agree with the entry: the green record names the entry's scaffold, base plan, package, finish
 * time and steps; the scaffold binds what the green record binds; every step record is fresh and
 * passed and its receipt names the entry's dispatch, which is a dispatch of that step. One entry's
 * scaffold may name another package than the entry (the case `foreign`, decided when it is chosen);
 * anything else refuses the whole history.
 */
export function readHistory(manifestText: string, files: ReadonlyMap<string, Uint8Array>): History {
  let manifest: CiHistoryRun;
  try {
    manifest = parseCiRecord(manifestText, 'ci-history-run');
  } catch (error) {
    if (error instanceof CiRecordRefusal) throw new HistoryRefusal('manifest_unreadable');
    throw error;
  }
  const names = [...files.keys()].sort();
  if (!same(names, manifest.records)) throw new HistoryRefusal('evidence_unbound');
  const texts = new Map<string, string>();
  for (const [digest, bytes] of files) {
    if (sha256(bytes) !== digest) throw new HistoryRefusal('evidence_unbound');
    try {
      texts.set(digest, exactUtf8.decode(bytes));
    } catch {
      throw new HistoryRefusal('evidence_unbound');
    }
  }
  return readEntries(manifest, manifest.index, texts, true);
}

/**
 * Reads the index under `indexDigest` and the records its entries name from `available`, exactly.
 * Every entry: its scaffold binds its base plan, and each listed step shows cases exactly when the
 * base plan makes it a test step (what the growth check compares). `whole` (a donor's artifact)
 * reads every record besides: the green record names the entry's scaffold, base plan, finish time
 * and steps; the scaffold binds what the green record binds; every step record is fresh and passed,
 * of the green record's run and of the class the base plan gives its step, its receipt names the
 * entry's dispatch, a dispatch of that step in that run, and a test step's receipt shows the cases
 * the entry names. The basis P carries holds only the index, the scaffolds and the base plans.
 */
function readEntries(
  manifest: CiHistoryRun | null,
  indexDigest: string,
  available: ReadonlyMap<string, string>,
  whole: boolean,
): History {
  const texts = new Map<string, string>();
  const read = <K extends VerifyRecordKind>(
    digest: string,
    kind: K,
    code: HistoryRefusal['code'],
  ): VerifyRecords[K] => {
    const text = available.get(digest);
    if (text === undefined) throw new HistoryRefusal(code);
    texts.set(digest, text);
    try {
      return parseVerifyRecord(text, kind);
    } catch (error) {
      if (error instanceof VerifyRecordRefusal) throw new HistoryRefusal(code);
      throw error;
    }
  };
  const index = read(indexDigest, 'history-index', 'index_unreadable');
  if (manifest !== null && index.repository !== manifest.repository)
    throw new HistoryRefusal('index_unreadable');
  const scaffolds = new Map<string, PlanScaffold>();
  const plans = new Map<string, BasePlan>();
  const greens = new Map<string, GreenRecord>();
  const steps = new Map<string, StepRecord>();
  for (const entry of index.entries) {
    const unbound = (condition: boolean) => {
      if (!condition) throw new HistoryRefusal('entry_unbound');
    };
    const scaffold = read(entry.scaffold, 'plan-scaffold', 'entry_unbound');
    const plan = read(entry.basePlan, 'base-plan', 'entry_unbound');
    unbound(scaffold.binding.basePlan === entry.basePlan);
    const classes = new Map(plan.steps.map((step) => [step.id, step.class]));
    const isTest = (step: string) => classes.get(step) === 'test';
    unbound(entry.steps.every((listed) => (listed.cases !== null) === isTest(listed.step)));
    scaffolds.set(entry.scaffold, scaffold);
    plans.set(entry.basePlan, plan);
    if (!whole) continue;
    const green = read(entry.green, 'green-record', 'entry_unbound');
    unbound(green.scaffold === entry.scaffold && green.finishedAt === entry.finishedAt);
    unbound(green.binding.basePlan === entry.basePlan);
    unbound(canonicalJson(scaffold.binding) === canonicalJson(green.binding));
    unbound(
      same(
        green.steps.map((step) => step.step),
        entry.steps.map((step) => step.step),
      ) &&
        same(
          green.steps.map((step) => step.record),
          entry.steps.map((step) => step.record),
        ),
    );
    for (const listed of entry.steps) {
      const record = read(listed.record, 'step-record', 'entry_unbound');
      unbound(
        record.step === listed.step &&
          record.outcome === 'passed' &&
          record.origin === 'fresh' &&
          record.receipt !== null &&
          record.receipt.dispatch === listed.dispatch &&
          record.run === green.run,
      );
      // Of the class the base plan gives the step, and a test step shows the cases the entry names:
      // what the growth check compares (review round 1: never a failure later, when it is used).
      unbound(
        record.origin === 'fresh' &&
          record.class === classes.get(listed.step) &&
          (isTest(listed.step)
            ? record.receipt.cases !== null && record.receipt.cases.total === listed.cases
            : listed.cases === null),
      );
      const dispatch: Dispatch = read(listed.dispatch, 'dispatch', 'entry_unbound');
      unbound(dispatch.step === listed.step && dispatch.run === green.run);
      steps.set(listed.record, record);
    }
    greens.set(entry.green, green);
  }
  return { manifest, index, texts, scaffolds, plans, greens, steps };
}

/**
 * Reads the basis P carried in its plan (`carriedBasis`): the index under `index`, and the scaffold
 * and base plan of each entry, from P's records by digest, exactly. P read the rest of each entry
 * from the donor, as G does again on its own.
 */
export function readCarriedBasis(index: string, records: ReadonlyMap<string, string>): History {
  return readEntries(null, index, records, false);
}

/**
 * The basis P carries in its plan, so that V chooses exactly P's basis with `chooseBasis` and
 * compares growth against it: an index of the chosen entries only (`found`, `foreign`), an index
 * without entries (`first`), or nothing (`missing`, `expired`, which decide alike); with each
 * entry's scaffold and base plan. Its cases travel in the index, so at most five records travel
 * whatever the plans' size, never the donor's whole history.
 */
export function carriedBasis(
  history: History | null,
  basis: ServerBasis,
): { readonly index: string; readonly texts: ReadonlyMap<string, string> } | null {
  if (history === null || basis.case === 'missing' || basis.case === 'expired') return null;
  const chosen = new Set([basis.initial, basis.previous]);
  const entries = history.index.entries.filter((entry) => chosen.has(entry.scaffold));
  const index: HistoryIndex = {
    schemaVersion: 1,
    kind: 'history-index',
    repository: history.index.repository,
    entries,
    recordTips: [],
  };
  const texts = new Map<string, string>();
  const digest = recordDigest(index);
  texts.set(digest, canonicalText(index));
  for (const entry of entries)
    for (const named of [entry.scaffold, entry.basePlan])
      texts.set(named, history.texts.get(named)!);
  return { index: digest, texts };
}

/** The server's growth basis for one run, chosen from the donor's history by package. */
export interface ServerBasis {
  /**
   * `found`: the package's oldest and newest kept entries. `first`: the history holds no entry of
   * the package, so this run sets the basis. `missing`: there is no donor. `expired`: every entry
   * of the package is older than the retention. `foreign`: a chosen entry's scaffold binds another
   * package.
   */
  readonly case: 'found' | 'first' | 'missing' | 'expired' | 'foreign';
  /** The chosen entries' scaffold digests (`found`, `foreign`), else `null`. */
  readonly initial: string | null;
  readonly previous: string | null;
}

/** Whether the entry finished more than the retention before `at`. */
function expired(entry: HistoryEntry, at: string): boolean {
  return Date.parse(entry.finishedAt) < Date.parse(at) - historyRetentionDays * 86_400_000;
}

/**
 * The growth basis of a plan of package `pack`, planned at `plannedAt`, chosen from the donor's
 * history (`null`: no donor). On the server the register's "last comparable plan approval and the
 * initial plan" are the package's newest and oldest kept entries, by finish time, then digest.
 */
export function chooseBasis(history: History | null, pack: string, plannedAt: string): ServerBasis {
  if (history === null) return { case: 'missing', initial: null, previous: null };
  const own = history.index.entries.filter((entry) => entry.package === pack);
  if (own.length === 0) return { case: 'first', initial: null, previous: null };
  const kept = own
    .filter((entry) => !expired(entry, plannedAt))
    .sort(
      (left, right) =>
        Date.parse(left.finishedAt) - Date.parse(right.finishedAt) ||
        (left.scaffold < right.scaffold ? -1 : 1),
    );
  if (kept.length === 0) return { case: 'expired', initial: null, previous: null };
  const initial = kept[0]!.scaffold;
  const previous = kept.at(-1)!.scaffold;
  const foreign = [initial, previous].some(
    (digest) => history.scaffolds.get(digest)!.binding.package !== pack,
  );
  return { case: foreign ? 'foreign' : 'found', initial, previous };
}

/** What the growth check reads on the server in place of the approval store and the journal. */
export interface GrowthHistory {
  readonly basis: GrowthBasis;
  /** The newest green run of each basis scaffold; a `null` makes a missing basis. */
  readonly runs: readonly (BasisRun | null)[];
}

/**
 * The growth history of a server basis: `found` gives the basis scaffolds and their green runs,
 * `first` no basis (this run sets it), `missing` and `expired` a missing basis that the approval's
 * growth decision decides, `foreign` the foreign basis the check refuses as it does today.
 */
export function growthHistory(history: History | null, basis: ServerBasis): GrowthHistory {
  if (basis.case === 'first') return { basis: { outcome: 'found', scaffolds: [] }, runs: [] };
  if (basis.case === 'missing' || basis.case === 'expired')
    return { basis: { outcome: 'missing', digests: [] }, runs: [null] };
  const digests = [...new Set([basis.initial!, basis.previous!])];
  if (basis.case === 'foreign') return { basis: { outcome: 'foreign', digests }, runs: [] };
  const entries = history!.index.entries;
  return {
    basis: {
      outcome: 'found',
      scaffolds: digests.map((digest) => ({ digest, scaffold: history!.scaffolds.get(digest)! })),
    },
    runs: digests.map((digest) => {
      const entry = entries.find((candidate) => candidate.scaffold === digest)!;
      const plan = history!.plans.get(entry.basePlan)!;
      return { plan, cases: entryCases(entry) };
    }),
  };
}

/** The cases each test step of an entry's green run showed, as the index names them. */
function entryCases(entry: HistoryEntry): RunCases {
  const cases = new Map<string, number>();
  for (const listed of entry.steps) if (listed.cases !== null) cases.set(listed.step, listed.cases);
  return cases;
}

/** A green run of this queue run, as G admitted it, to be kept in the next history. */
export interface OwnEntry {
  readonly scaffold: PlanScaffold;
  readonly basePlan: BasePlan;
  readonly green: GreenRecord;
  /** The green record's digest, as V's artifact names it and its file is stored. */
  readonly greenDigest: string;
  readonly steps: readonly StepRecord[];
  /** The exact texts of the green record, the step records and their dispatches, by digest. */
  readonly texts: ReadonlyMap<string, string>;
  readonly run: { readonly id: string; readonly attempt: number };
}

/**
 * The next history: the donor's entries that are still within the retention at `now`, this run's
 * own green run when there is one, and the record tips this run read; with every record file the
 * entries name. The index and the files are what G writes into its history artifact.
 */
export function nextHistory(
  previous: History | null,
  own: OwnEntry | null,
  input: {
    readonly repository: string;
    readonly recordTips: readonly RecordTip[];
    readonly now: string;
  },
): { readonly index: HistoryIndex; readonly texts: ReadonlyMap<string, string> } {
  const texts = new Map<string, string>();
  const entries: HistoryEntry[] = [];
  const carry = (digest: string, text: string | undefined) => {
    if (text === undefined) throw new HistoryRefusal('entry_unbound');
    texts.set(digest, text);
  };
  if (previous !== null)
    for (const entry of previous.index.entries) {
      if (expired(entry, input.now)) continue;
      entries.push(entry);
      for (const digest of [
        entry.scaffold,
        entry.basePlan,
        entry.green,
        ...entry.steps.flatMap((step) => [step.record, step.dispatch]),
      ])
        carry(digest, previous.texts.get(digest));
    }
  if (own !== null) {
    const scaffoldText = canonicalText(own.scaffold);
    const scaffold = recordDigest(own.scaffold);
    const planText = canonicalText(own.basePlan);
    const classes = new Map(own.basePlan.steps.map((step) => [step.id, step.class]));
    const steps = own.green.steps.map((listed) => {
      const record = own.steps.find((candidate) => candidate.step === listed.step)!;
      const test = classes.get(listed.step) === 'test';
      if (record.origin !== 'fresh' || record.class !== classes.get(listed.step)) return null;
      if (test && record.receipt.cases === null) return null;
      return {
        step: listed.step,
        record: listed.record,
        dispatch: record.receipt.dispatch,
        cases: test ? record.receipt.cases!.total : null,
      };
    });
    // Only a run the reader takes back is kept: every step fresh, of its plan class, and every test
    // step with its count. Any other would make the next run's donor unreadable for every package.
    const readable = steps.every((step) => step !== null);
    if (readable && !entries.some((entry) => entry.scaffold === scaffold)) {
      entries.push({
        package: own.scaffold.binding.package,
        scaffold,
        basePlan: own.green.binding.basePlan,
        green: own.greenDigest,
        finishedAt: own.green.finishedAt,
        steps: steps as NonNullable<(typeof steps)[number]>[],
        run: own.run,
      });
      texts.set(scaffold, scaffoldText);
      texts.set(own.green.binding.basePlan, planText);
      for (const digest of [
        own.greenDigest,
        ...steps.flatMap((step) => [step!.record, step!.dispatch]),
      ])
        carry(digest, own.texts.get(digest));
    }
  }
  entries.sort((left, right) =>
    left.package !== right.package
      ? left.package < right.package
        ? -1
        : 1
      : left.scaffold < right.scaffold
        ? -1
        : 1,
  );
  const index: HistoryIndex = {
    schemaVersion: 1,
    kind: 'history-index',
    repository: input.repository,
    entries,
    recordTips: [...input.recordTips].sort((left, right) => (left.ref < right.ref ? -1 : 1)),
  };
  return { index, texts };
}

/** Why the published stores did not only grow since the donor's run read them. */
export type StoreTips =
  | { readonly outcome: 'grown' }
  | {
      readonly outcome: 'rewritten';
      readonly ref: string;
      readonly reason: 'tip_removed' | 'not_descendant' | 'entry_dropped';
    };

/**
 * Whether every store tip the donor recorded is still there now and only grew: the current tip
 * descends from the recorded one, and every file of the recorded tip's tree is in the current
 * tip's tree with the same object. A ref the donor did not record is new and checks nothing.
 * Both tips' objects must be in `git`.
 */
export async function checkStoreTips(
  git: GitRepository,
  recorded: readonly RecordTip[],
  current: readonly RecordTip[],
): Promise<StoreTips> {
  for (const before of recorded) {
    if (before.commit === null) continue;
    const now = current.find((tip) => tip.ref === before.ref)?.commit ?? null;
    if (now === null) return { outcome: 'rewritten', ref: before.ref, reason: 'tip_removed' };
    let descends = false;
    try {
      descends = await isAncestor(git, before.commit, now);
    } catch {
      descends = false;
    }
    if (!descends) return { outcome: 'rewritten', ref: before.ref, reason: 'not_descendant' };
    const kept = await files(git, now);
    for (const [path, object] of await files(git, before.commit))
      if (kept.get(path) !== object)
        return { outcome: 'rewritten', ref: before.ref, reason: 'entry_dropped' };
  }
  return { outcome: 'grown' };
}

/** The files of a commit's tree, by path, with their objects. */
async function files(git: GitRepository, commit: string): Promise<Map<string, string>> {
  const listing = await gitText(git, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const found = new Map<string, string>();
  for (const line of listing.split('\0')) {
    if (line.length === 0) continue;
    const match = /^\d{6} [a-z]+ ([0-9a-f]+)\t(.+)$/su.exec(line);
    if (match === null) throw new HistoryRefusal('index_unreadable');
    found.set(match[2]!, match[1]!);
  }
  return found;
}
