// Toy histories of the merge queue run (stage 1b, row M7.6b): green runs built as the queue run's
// V writes them (canonical records: scaffold, base plan, dispatches, step records with receipts and
// the green record), filed as history entries, and the artifact G writes (manifest, index and the
// record files under their digests). No Git and no run: every value is invented.
import type { CiHistoryRun } from '@temrax/schema/ci';
import type {
  BasePlan,
  Dispatch,
  GreenRecord,
  HistoryEntry,
  HistoryIndex,
  PlanScaffold,
  RecordTip,
  StepRecord,
} from '@temrax/schema/verify';
import {
  basePlan,
  canonicalJson,
  canonicalText,
  planBinding,
  planScaffold,
  recordDigest,
} from '../../src/index.ts';
import { toyContract, toyGroups, toyInventory, toyProfile } from './world.ts';

export const BASE = 'b'.repeat(40);
export const TREE = 'c'.repeat(40);
export const REPOSITORY = 'toy-owner/toy-repo';

/** The toy base plan every entry binds. */
export function toyPlan(): BasePlan {
  return basePlan({
    base: BASE,
    configuration: { digest: 'd'.repeat(64), unknownPolicy: 'broad' },
    adapter: { name: 'node', version: 1 },
    changed: [],
    unknown: [],
    groups: toyGroups(),
  });
}

export interface BuiltEntry {
  readonly entry: HistoryEntry;
  readonly scaffold: PlanScaffold;
  /** Every record file of the entry by digest, as canonical text. */
  readonly texts: ReadonlyMap<string, string>;
}

/**
 * A green run of package `pack` for group commit `head`, finished at `finishedAt`, whose inventory
 * and test receipts count `cases` per group and step; filed as a history entry.
 */
export function builtEntry(input: {
  readonly pack?: string;
  readonly head: string;
  readonly finishedAt: string;
  readonly cases?: number;
  /** The cases per group the scaffold's inventory counts, if not `cases`. */
  readonly inventoryCases?: number;
  /** The package the entry is filed under, if not the scaffold's own (the case `foreign`). */
  readonly filedAs?: string;
  /** Test steps recorded as static, without a report or a count (review round 1). */
  readonly uncounted?: boolean;
}): BuiltEntry {
  const pack = input.pack ?? 'TOY-1';
  const cases = input.cases ?? 3;
  const plan = toyPlan();
  const binding = planBinding({
    head: input.head,
    tree: TREE,
    base: BASE,
    contract: toyContract({ package: pack }),
    profile: toyProfile,
    basePlan: plan,
  });
  const scaffold = planScaffold({
    binding,
    basePlan: plan,
    inventory: toyInventory(
      plan.groups.map((group) => group.group),
      input.inventoryCases ?? cases,
    ),
  });
  const texts = new Map<string, string>();
  const keep = (record: Parameters<typeof canonicalText>[0]) => {
    texts.set(recordDigest(record), canonicalText(record));
    return recordDigest(record);
  };
  const scaffoldDigest = keep(scaffold);
  keep(plan);
  const run = input.head.slice(0, 32);
  const approval = 'a'.repeat(64);
  const steps = [...plan.steps]
    .sort((left, right) => (left.id < right.id ? -1 : 1))
    .map((step, sequence) => {
      const dispatch: Dispatch = {
        schemaVersion: 1,
        kind: 'dispatch',
        run,
        sequence,
        step: step.id,
        attempt: 1,
        binding,
        approval,
        effective: { inputs: 'e'.repeat(64), environment: 'f'.repeat(64), tool: '1'.repeat(64) },
        acquisition: null,
        startedAt: input.finishedAt,
      };
      const test = step.class === 'test';
      const record: StepRecord = {
        schemaVersion: 1,
        kind: 'step-record',
        run,
        step: step.id,
        class: test && input.uncounted === true ? 'static' : step.class,
        attempt: 1,
        outcome: 'passed',
        origin: 'fresh',
        receipt: {
          dispatch: keep(dispatch),
          endedAt: input.finishedAt,
          exit: 0,
          report: test && input.uncounted !== true ? '2'.repeat(64) : null,
          cases:
            test && input.uncounted !== true
              ? { total: cases, passed: cases, failed: 0, skipped: 0 }
              : null,
          outputs: null,
        },
        original: null,
      };
      return {
        step: step.id,
        record: keep(record),
        dispatch: recordDigest(dispatch),
        cases: test ? (input.uncounted === true ? 0 : cases) : null,
      };
    });
  const green: GreenRecord = {
    schemaVersion: 1,
    kind: 'green-record',
    binding,
    scaffold: scaffoldDigest,
    approval,
    run,
    mode: 'observing',
    steps: steps.map(({ step, record }) => ({ step, record })),
    finishedAt: input.finishedAt,
  };
  const entry: HistoryEntry = {
    package: input.filedAs ?? pack,
    scaffold: scaffoldDigest,
    basePlan: recordDigest(plan),
    green: keep(green),
    finishedAt: input.finishedAt,
    steps,
    run: { id: '4700', attempt: 1 },
  };
  return { entry, scaffold, texts };
}

/** The history artifact G writes: its manifest text and its files by digest. */
export function historyArtifact(
  entries: readonly BuiltEntry[],
  options: {
    readonly recordTips?: readonly RecordTip[];
    readonly manifest?: Partial<CiHistoryRun>;
    readonly repository?: string;
  } = {},
): { readonly manifest: string; readonly files: Map<string, Uint8Array> } {
  const index: HistoryIndex = {
    schemaVersion: 1,
    kind: 'history-index',
    repository: options.repository ?? REPOSITORY,
    entries: [...entries]
      .map((built) => built.entry)
      .sort((left, right) =>
        left.package !== right.package
          ? left.package < right.package
            ? -1
            : 1
          : left.scaffold < right.scaffold
            ? -1
            : 1,
      ),
    recordTips: [...(options.recordTips ?? [])],
  };
  const texts = new Map<string, string>();
  for (const built of entries) for (const [digest, text] of built.texts) texts.set(digest, text);
  texts.set(recordDigest(index), canonicalText(index));
  const manifest: CiHistoryRun = {
    schemaVersion: 1,
    kind: 'ci-history-run',
    repository: REPOSITORY,
    run: { id: '4711', attempt: 1 },
    workflow: {
      ref: 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
      sha: BASE,
    },
    subject: { base: BASE, group: 'e'.repeat(40) },
    index: recordDigest(index),
    records: [...texts.keys()].sort(),
    ...options.manifest,
  };
  const encoder = new TextEncoder();
  return {
    manifest: canonicalJson(manifest),
    files: new Map([...texts].map(([digest, text]) => [digest, encoder.encode(text)])),
  };
}
