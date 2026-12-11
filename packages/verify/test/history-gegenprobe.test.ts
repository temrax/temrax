// Counter-test (Gegenprobe) of the queue run's history (row M7.6b): the exact reading of a donor's
// history artifact, the growth basis by package, the growth history per case, the next history and
// the store tip check.
//
// The oracle was written from the contract texts alone: docs/design/queue-gate.md, section
// "History, retention and evidence import" ("The index", "The basis by package" with its case
// table, "Growth before the start", "Carried forward", "Retention") and in "Records in the run" the
// paragraph "Where the records live"; docs/design/verify-contracts.md, "The queue run's history";
// docs/design/verify-aggregate.md, "Case growth"; the schemas verify-history-index-v1 and
// ci-history-run-v1; and the exported signatures. No expectation was taken from the implementation
// or its tests; the records are built here. Every refusal stands beside its twin, the same artifact
// with the one binding holding again, which reads. For the store tips, Git's own object graph built
// here is the second oracle.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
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
  canonicalText,
  checkStoreTips,
  chooseBasis,
  growthHistory,
  historyRetentionDays,
  HistoryRefusal,
  nextHistory,
  planBinding,
  planScaffold,
  readHistory,
  recordDigest,
  type GitRepository,
  type History,
  type OwnEntry,
  type ServerBasis,
} from '../src/index.ts';
import {
  toyContract,
  toyGroups,
  toyInventory,
  toyProfile,
  toyRepository,
  type ToyRepository,
} from './support/world.ts';

const repository = 'acme/widgets';
const encoder = new TextEncoder();
const sha256 = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const objectId = (seed: number, salt: number) => sha256(`object ${seed} ${salt}`).slice(0, 40);
const day = 86_400_000;
const at = (time: string, offset: number) => new Date(Date.parse(time) + offset).toISOString();
const plannedAt = '2026-12-11T12:00:00Z';
/** The retention boundary of `plannedAt`: exactly 90 days before it. */
const boundary = '2026-09-12T12:00:00Z';

type VerifyRecord = BasePlan | PlanScaffold | Dispatch | StepRecord | GreenRecord | HistoryIndex;
const textOf = (record: VerifyRecord) => canonicalText(record);
const digestOf = (record: VerifyRecord) => sha256(textOf(record));

// ---------------------------------------------------------------------------------------------
// The records of one kept green run, built here.
// ---------------------------------------------------------------------------------------------

interface Tweaks {
  /** The package the scaffold and the green record bind; the entry's own by default. */
  readonly bound?: string;
  readonly scaffold?: (scaffold: PlanScaffold) => PlanScaffold;
  readonly dispatch?: (dispatch: Dispatch, index: number) => Dispatch;
  readonly stepRecord?: (record: StepRecord, index: number) => StepRecord;
  readonly green?: (green: GreenRecord) => GreenRecord;
  readonly entry?: (entry: HistoryEntry, parts: Parts) => HistoryEntry;
}

interface Parts {
  readonly pack: string;
  readonly plan: BasePlan;
  readonly scaffold: PlanScaffold;
  readonly dispatches: readonly Dispatch[];
  readonly stepRecords: readonly StepRecord[];
  readonly green: GreenRecord;
  readonly entry: HistoryEntry;
  /** Every record of the entry as its canonical text, by the digest of that text. */
  readonly texts: Map<string, string>;
  /** The cases each test step's receipt shows, by step identity. */
  readonly cases: Map<string, number>;
}

/** The index's cases of a listed step: a test step's receipt total (none without a count), else null. */
const casesOf = (record: StepRecord, test: boolean): number | null =>
  !test
    ? null
    : record.origin === 'fresh' && record.receipt !== null
      ? (record.receipt.cases?.total ?? null)
      : null;
const byStep = <T extends { readonly step: string }>(a: T, b: T) =>
  a.step < b.step ? -1 : a.step > b.step ? 1 : 0;

function entryParts(pack: string, seed: number, finishedAt: string, tweaks: Tweaks = {}): Parts {
  const plan = basePlan({
    base: objectId(seed, 1),
    configuration: { digest: sha256(`configuration ${seed}`), unknownPolicy: 'broad' },
    adapter: { name: 'toy-stack', version: 1 },
    changed: ['toy/src/alpha.ts'],
    unknown: [],
    groups: toyGroups(),
  });
  const binding = planBinding({
    head: objectId(seed, 2),
    tree: objectId(seed, 3),
    base: plan.base,
    contract: toyContract({ package: tweaks.bound ?? pack }),
    profile: toyProfile,
    basePlan: plan,
  });
  let scaffold = planScaffold({
    binding,
    basePlan: plan,
    inventory: toyInventory(
      plan.groups.map((group) => group.group),
      2 + seed,
    ),
  });
  if (tweaks.scaffold) scaffold = tweaks.scaffold(scaffold);
  const run = sha256(`verify run ${seed}`).slice(0, 32);
  const approval = sha256(`approval ${seed}`);
  const cases = new Map<string, number>();
  const dispatches = plan.steps.map((step, index) => {
    const dispatch: Dispatch = {
      schemaVersion: 1,
      kind: 'dispatch',
      run,
      sequence: index,
      step: step.id,
      attempt: 1,
      binding,
      approval,
      effective: {
        inputs: sha256(`inputs ${seed} ${index}`),
        environment: sha256(`environment ${seed}`),
        tool: sha256(`tool ${index}`),
      },
      acquisition: null,
      startedAt: at(finishedAt, -60_000 + index * 1000),
    };
    return tweaks.dispatch ? tweaks.dispatch(dispatch, index) : dispatch;
  });
  const stepRecords = plan.steps.map((step, index) => {
    const count = 10 * seed + index + 1;
    if (step.class === 'test') cases.set(step.id, count);
    const record: StepRecord = {
      schemaVersion: 1,
      kind: 'step-record',
      run,
      step: step.id,
      class: step.class,
      attempt: 1,
      outcome: 'passed',
      origin: 'fresh',
      receipt: {
        dispatch: digestOf(dispatches[index]!),
        endedAt: at(finishedAt, -30_000 + index * 1000),
        exit: 0,
        report: step.class === 'test' ? sha256(`report ${seed} ${index}`) : null,
        cases:
          step.class === 'test' ? { total: count, passed: count, failed: 0, skipped: 0 } : null,
        outputs: null,
      },
      original: null,
    };
    return tweaks.stepRecord ? tweaks.stepRecord(record, index) : record;
  });
  let green: GreenRecord = {
    schemaVersion: 1,
    kind: 'green-record',
    binding,
    scaffold: digestOf(scaffold),
    approval,
    run,
    mode: 'observing',
    steps: plan.steps
      .map((step, index) => ({ step: step.id, record: digestOf(stepRecords[index]!) }))
      .sort(byStep),
    finishedAt,
  };
  if (tweaks.green) green = tweaks.green(green);
  const texts = new Map<string, string>();
  for (const record of [plan, scaffold, ...dispatches, ...stepRecords, green])
    texts.set(digestOf(record), textOf(record));
  const draft: HistoryEntry = {
    package: pack,
    scaffold: digestOf(scaffold),
    basePlan: digestOf(plan),
    green: digestOf(green),
    finishedAt,
    steps: plan.steps
      .map((step, index) => ({
        step: step.id,
        record: digestOf(stepRecords[index]!),
        dispatch: digestOf(dispatches[index]!),
        // Added with the index field `cases`: a test step's receipt total, null for a step of
        // another class.
        cases: casesOf(stepRecords[index]!, step.class === 'test'),
      }))
      .sort(byStep),
    run: { id: String(70_000 + seed), attempt: 1 },
  };
  const parts = {
    pack,
    plan,
    scaffold,
    dispatches,
    stepRecords,
    green,
    entry: draft,
    texts,
    cases,
  };
  return tweaks.entry ? { ...parts, entry: tweaks.entry(draft, parts) } : parts;
}

/** Adds records to an entry's files (an alternate record an edited entry names). */
function withRecords(parts: Parts, ...records: VerifyRecord[]): Parts {
  const texts = new Map(parts.texts);
  for (const record of records) texts.set(digestOf(record), textOf(record));
  return { ...parts, texts };
}

const byEntry = (a: HistoryEntry, b: HistoryEntry) =>
  a.package < b.package
    ? -1
    : a.package > b.package
      ? 1
      : a.scaffold < b.scaffold
        ? -1
        : a.scaffold > b.scaffold
          ? 1
          : 0;

const tips: RecordTip[] = [
  { ref: 'refs/temrax/approvals', commit: objectId(900, 1) },
  { ref: 'refs/temrax/contracts', commit: objectId(900, 2) },
  { ref: 'refs/temrax/verdicts', commit: null },
];

interface Artifact {
  readonly index: HistoryIndex;
  readonly manifest: CiHistoryRun;
  readonly manifestText: string;
  readonly files: Map<string, Uint8Array>;
}

interface ArtifactOptions {
  readonly tips?: RecordTip[];
  /** Keeps the entries in the order given instead of sorting them. */
  readonly unsorted?: boolean;
  readonly index?: (index: HistoryIndex) => HistoryIndex;
  readonly manifest?: (manifest: CiHistoryRun) => CiHistoryRun;
  readonly manifestText?: (text: string) => string;
  /** Edits the files after the manifest named them. */
  readonly files?: (files: Map<string, Uint8Array>, index: string) => void;
}

/** The artifact a G run writes: the manifest, the index and every record file by its digest. */
function artifact(parts: readonly Parts[], options: ArtifactOptions = {}): Artifact {
  const entries = parts.map((part) => part.entry);
  if (!options.unsorted) entries.sort(byEntry);
  let index: HistoryIndex = {
    schemaVersion: 1,
    kind: 'history-index',
    repository,
    entries,
    recordTips: options.tips ?? tips,
  };
  if (options.index) index = options.index(index);
  const texts = new Map<string, string>();
  for (const part of parts) for (const [digest, text] of part.texts) texts.set(digest, text);
  const indexText = textOf(index);
  texts.set(sha256(indexText), indexText);
  const files = new Map([...texts].map(([digest, text]) => [digest, encoder.encode(text)]));
  let manifest: CiHistoryRun = {
    schemaVersion: 1,
    kind: 'ci-history-run',
    repository,
    run: { id: '88001', attempt: 1 },
    workflow: {
      ref: `${repository}/.github/workflows/queue-gate.yml@refs/heads/main`,
      sha: objectId(0, 7),
    },
    subject: { base: objectId(0, 7), group: objectId(0, 8) },
    index: sha256(indexText),
    records: [...files.keys()].sort(),
  };
  if (options.manifest) manifest = options.manifest(manifest);
  let manifestText = JSON.stringify(manifest);
  if (options.manifestText) manifestText = options.manifestText(manifestText);
  options.files?.(files, sha256(indexText));
  return { index, manifest, manifestText, files };
}

const read = (made: Artifact) => readHistory(made.manifestText, made.files);

function assertRefused(made: Artifact, message?: string): void {
  assert.throws(() => read(made), HistoryRefusal, message);
}

/** The twin reads; the edited artifact refuses as a whole. */
function pair(twin: Artifact, edited: Artifact): void {
  assert.doesNotThrow(() => read(twin), 'the unchanged twin reads');
  assertRefused(edited);
}

/** Three kept runs of TOY-1 and one of TOY-2: the standard donor history. */
function standard(): Parts[] {
  return [
    entryParts('TOY-1', 1, '2026-11-20T08:00:00Z'),
    entryParts('TOY-1', 2, '2026-11-02T09:30:00Z'),
    entryParts('TOY-1', 3, '2026-12-01T17:45:00Z'),
    entryParts('TOY-2', 4, '2026-11-25T11:00:00Z'),
  ];
}

// ---------------------------------------------------------------------------------------------
// readHistory: the artifact is read exactly.
// ---------------------------------------------------------------------------------------------

test('the builder’s digests are the record digests of the verify package', () => {
  const parts = entryParts('TOY-1', 1, '2026-11-20T08:00:00Z');
  assert.equal(digestOf(parts.green), recordDigest(parts.green));
  assert.equal(digestOf(parts.scaffold), recordDigest(parts.scaffold));
});

test('a whole artifact reads: manifest, index and every record of every entry', () => {
  const parts = standard();
  const made = artifact(parts);
  const history = read(made);
  assert.deepEqual(history.manifest, made.manifest);
  assert.deepEqual(history.index, made.index);
  for (const part of parts) {
    const scaffold = part.entry.scaffold;
    assert.deepEqual(history.scaffolds.get(scaffold), part.scaffold);
    assert.deepEqual(history.plans.get(part.entry.basePlan), part.plan);
    assert.deepEqual(history.greens.get(part.entry.green), part.green);
    for (const step of part.entry.steps) {
      const record = part.stepRecords.find((candidate) => digestOf(candidate) === step.record);
      assert.deepEqual(history.steps.get(step.record), record);
    }
    for (const [digest, text] of part.texts) assert.equal(history.texts.get(digest), text);
  }
  assert.equal(history.scaffolds.size, 4);
  assert.equal(history.greens.size, 4);
});

test('an empty history reads', () => {
  const history = read(artifact([], { tips: [] }));
  assert.deepEqual(history.index.entries, []);
  assert.deepEqual(history.index.recordTips, []);
});

test('the manifest: no JSON, another kind, an unknown field each refuse', () => {
  const twin = artifact(standard());
  pair(twin, artifact(standard(), { manifestText: (text) => text.slice(0, -1) }));
  pair(
    twin,
    artifact(standard(), {
      manifestText: (text) => text.replace('"ci-history-run"', '"ci-verify-run"'),
    }),
  );
  pair(twin, artifact(standard(), { manifestText: (text) => `${text.slice(0, -1)},"note":"x"}` }));
});

test('the manifest’s index must be one of its records and must name the index', () => {
  const twin = artifact(standard());
  // The index digest left out of the records.
  pair(
    twin,
    artifact(standard(), {
      manifest: (manifest) => ({
        ...manifest,
        records: manifest.records.filter((digest) => digest !== manifest.index),
      }),
      files: (files, index) => {
        files.delete(index);
      },
    }),
  );
  // The index field names another record of the artifact (a green record).
  const parts = standard();
  pair(
    twin,
    artifact(parts, { manifest: (manifest) => ({ ...manifest, index: parts[0]!.entry.green }) }),
  );
});

test('files: a file the manifest does not name refuses', () => {
  const stray = encoder.encode('{"stray":true}');
  pair(
    artifact(standard()),
    artifact(standard(), {
      files: (files) => {
        files.set(sha256(stray), stray);
      },
    }),
  );
});

test('files: a record the manifest names but the artifact lacks refuses', () => {
  const parts = standard();
  const dispatch = parts[1]!.entry.steps[0]!.dispatch;
  pair(
    artifact(standard()),
    artifact(parts, {
      files: (files) => {
        files.delete(dispatch);
      },
    }),
  );
});

test('files: a file whose bytes are not the digest it is stored under refuses', () => {
  const parts = standard();
  const green = parts[2]!.entry.green;
  pair(
    artifact(standard()),
    artifact(parts, {
      files: (files) => {
        const bytes = new Uint8Array(files.get(green)!);
        bytes[bytes.length - 2] = bytes[bytes.length - 2]! ^ 1;
        files.set(green, bytes);
      },
    }),
  );
});

test('files: a manifest that names a record twice or out of order refuses', () => {
  pair(
    artifact(standard()),
    artifact(standard(), {
      manifest: (manifest) => ({ ...manifest, records: [...manifest.records].reverse() }),
    }),
  );
  pair(
    artifact(standard()),
    artifact(standard(), {
      manifest: (manifest) => ({
        ...manifest,
        records: [...manifest.records, manifest.records.at(-1)!],
      }),
    }),
  );
});

test('the index: entries out of package order refuse', () => {
  const parts = standard();
  pair(
    artifact(parts),
    artifact(parts, {
      index: (index) => ({ ...index, entries: [...index.entries].reverse() }),
    }),
  );
});

test('the index: one package’s entries out of scaffold digest order refuse', () => {
  const parts = standard().filter((part) => part.pack === 'TOY-1');
  pair(
    artifact(parts),
    artifact(parts, {
      index: (index) => ({
        ...index,
        entries: [index.entries[1]!, index.entries[0]!, index.entries[2]!],
      }),
    }),
  );
});

test('the index: a scaffold twice refuses', () => {
  const parts = standard();
  pair(
    artifact(parts),
    artifact(parts, {
      index: (index) => ({
        ...index,
        entries: [...index.entries.slice(0, 1), ...index.entries],
      }),
    }),
  );
});

test('the index: an entry’s steps out of step order refuse', () => {
  const parts = standard();
  pair(
    artifact(parts),
    artifact(parts, {
      index: (index) => ({
        ...index,
        entries: index.entries.map((entry, at) =>
          at === 0 ? { ...entry, steps: [...entry.steps].reverse() } : entry,
        ),
      }),
    }),
  );
});

test('the index: record tips out of ref order, twice, or of two ID lengths refuse', () => {
  const twin = artifact(standard());
  pair(twin, artifact(standard(), { tips: [...tips].reverse() }));
  pair(twin, artifact(standard(), { tips: [tips[0]!, tips[0]!, tips[1]!] }));
  pair(
    twin,
    artifact(standard(), {
      tips: [tips[0]!, { ref: tips[1]!.ref, commit: sha256('a 64-hex object ID') }],
    }),
  );
  // Tips of one length, 64 hex, read.
  assert.doesNotThrow(() =>
    read(
      artifact(standard(), {
        tips: [
          { ref: 'refs/temrax/approvals', commit: sha256('one') },
          { ref: 'refs/temrax/contracts', commit: sha256('two') },
        ],
      }),
    ),
  );
});

test('the index: an index of another kind under the index digest refuses', () => {
  const parts = standard();
  const plan = parts[0]!.plan;
  pair(
    artifact(standard()),
    artifact(parts, {
      manifest: (manifest) => ({ ...manifest, index: digestOf(plan) }),
    }),
  );
});

// Each binding of an entry to its records, broken alone beside its twin. The twin is the standard
// history; the edited one changes the second TOY-1 entry (seed 2) only.
interface Binding {
  readonly name: string;
  readonly parts: () => Parts;
}

const original = () => entryParts('TOY-1', 2, '2026-11-02T09:30:00Z');

const bindings: readonly Binding[] = [
  {
    name: 'the entry names another scaffold than its green record',
    parts: () => {
      const other = planScaffold({
        binding: original().scaffold.binding,
        basePlan: original().plan,
        inventory: toyInventory(['toy-build', 'toy-alpha', 'toy-beta'], 40),
      });
      return withRecords(
        entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
          entry: (entry) => ({ ...entry, scaffold: digestOf(other) }),
        }),
        other,
      );
    },
  },
  {
    name: 'the entry names another base plan than its green record binds',
    parts: () => {
      const other = entryParts('TOY-1', 12, '2026-11-02T09:30:00Z').plan;
      return withRecords(
        entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
          entry: (entry) => ({ ...entry, basePlan: digestOf(other) }),
        }),
        other,
      );
    },
  },
  {
    name: 'the entry’s finish time is one second off its green record’s',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        entry: (entry) => ({ ...entry, finishedAt: '2026-11-02T09:30:01Z' }),
      }),
  },
  {
    name: 'the entry lists one step fewer than its green record',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        entry: (entry) => ({ ...entry, steps: entry.steps.slice(1) }),
      }),
  },
  {
    name: 'the green record lists one step fewer than the entry',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        green: (green) => ({ ...green, steps: green.steps.slice(1) }),
      }),
  },
  {
    name: 'the entry names another step record of the step than its green record',
    parts: () => {
      const base = original();
      const other: StepRecord = {
        ...base.stepRecords[1]!,
        receipt: { ...base.stepRecords[1]!.receipt!, endedAt: '2026-11-02T09:29:59Z' },
      } as StepRecord;
      return withRecords(
        entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
          entry: (entry) => ({
            ...entry,
            steps: entry.steps.map((step) =>
              step.step === other.step ? { ...step, record: digestOf(other) } : step,
            ),
          }),
        }),
        other,
      );
    },
  },
  {
    name: 'the entry names another dispatch than the step record’s receipt',
    parts: () => {
      const base = original();
      const other: Dispatch = { ...base.dispatches[1]!, startedAt: '2026-11-02T09:00:00Z' };
      return withRecords(
        entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
          entry: (entry) => ({
            ...entry,
            steps: entry.steps.map((step) =>
              step.step === other.step ? { ...step, dispatch: digestOf(other) } : step,
            ),
          }),
        }),
        other,
      );
    },
  },
  {
    name: 'the receipt’s dispatch is a dispatch of another step',
    parts: () => {
      const steps = original().plan.steps;
      return entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        dispatch: (dispatch, index) =>
          index === 1 ? { ...dispatch, step: steps[2]!.id } : dispatch,
      });
    },
  },
  {
    name: 'the receipt’s dispatch is of another verify run',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        dispatch: (dispatch, index) =>
          index === 1 ? { ...dispatch, run: sha256('another run').slice(0, 32) } : dispatch,
      }),
  },
  {
    name: 'a step record of another verify run',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        stepRecord: (record, index) =>
          index === 1 ? { ...record, run: sha256('another run').slice(0, 32) } : record,
      }),
  },
  {
    name: 'a step record of another step than the one the green record lists it for',
    parts: () => {
      const steps = original().plan.steps;
      return entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        stepRecord: (record, index) => (index === 1 ? { ...record, step: steps[2]!.id } : record),
      });
    },
  },
  {
    name: 'a step record that failed',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        stepRecord: (record, index) =>
          index === 1 ? ({ ...record, outcome: 'failed' } as StepRecord) : record,
      }),
  },
  {
    name: 'a step record that is reused, not fresh',
    parts: () => {
      const base = original();
      return entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        stepRecord: (record, index) =>
          index === 1
            ? {
                ...record,
                outcome: 'passed',
                origin: 'reused',
                receipt: null,
                original: {
                  record: sha256('original record'),
                  run: sha256('original run').slice(0, 32),
                  head: objectId(77, 1),
                  tree: objectId(77, 2),
                  base: base.plan.base,
                },
              }
            : record,
      });
    },
  },
  {
    name: 'the scaffold binds another head than the green record',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        green: (green) => ({ ...green, binding: { ...green.binding, head: objectId(55, 5) } }),
      }),
  },
  {
    name: 'the scaffold binds another base plan than the green record',
    parts: () => {
      const other = entryParts('TOY-1', 12, '2026-11-02T09:30:00Z').plan;
      return withRecords(
        entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
          green: (green) => ({
            ...green,
            binding: { ...green.binding, basePlan: digestOf(other) },
          }),
          entry: (entry) => ({ ...entry, basePlan: digestOf(other) }),
        }),
        other,
      );
    },
  },
  {
    name: 'the entry’s green record is not in the artifact',
    parts: () => {
      const parts = original();
      const texts = new Map(parts.texts);
      texts.delete(parts.entry.green);
      return { ...parts, texts };
    },
  },
  {
    name: 'the entry’s scaffold digest names its base plan record',
    parts: () =>
      entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', {
        entry: (entry) => ({ ...entry, scaffold: entry.basePlan }),
      }),
  },
];

for (const binding of bindings) {
  test(`an entry unbound: ${binding.name}; the whole history refuses`, () => {
    const twin = standard();
    const edited = twin.map((part) =>
      part.pack === 'TOY-1' && part.entry.run.id === '70002' ? binding.parts() : part,
    );
    assert.equal(edited.filter((part, at) => part !== twin[at]).length, 1);
    pair(artifact(twin), artifact(edited));
  });
}

test('an entry whose scaffold binds another package than the entry reads (foreign)', () => {
  const parts = [
    entryParts('TOY-1', 1, '2026-11-20T08:00:00Z'),
    entryParts('TOY-1', 2, '2026-11-02T09:30:00Z', { bound: 'TOY-9' }),
  ];
  const history = read(artifact(parts));
  assert.equal(history.index.entries.length, 2);
});

// ---------------------------------------------------------------------------------------------
// chooseBasis: the cases of the queue gate's table, by package.
// ---------------------------------------------------------------------------------------------

const basis = (
  kind: ServerBasis['case'],
  initial: string | null = null,
  previous: string | null = null,
): ServerBasis => ({ case: kind, initial, previous });

test('the retention is 90 days', () => {
  assert.equal(historyRetentionDays, 90);
  assert.equal(at(plannedAt, -historyRetentionDays * day), at(boundary, 0));
});

test('missing: no donor gives no basis', () => {
  assert.deepEqual(chooseBasis(null, 'TOY-1', plannedAt), basis('missing'));
});

test('found: the oldest entry by finish time is initial, the newest previous', () => {
  const parts = standard();
  const history = read(artifact(parts));
  const ofToy = parts.filter((part) => part.pack === 'TOY-1');
  const byTime = [...ofToy].sort(
    (a, b) => Date.parse(a.entry.finishedAt) - Date.parse(b.entry.finishedAt),
  );
  assert.deepEqual(
    chooseBasis(history, 'TOY-1', plannedAt),
    basis('found', byTime[0]!.entry.scaffold, byTime.at(-1)!.entry.scaffold),
  );
  const other = parts.find((part) => part.pack === 'TOY-2')!;
  assert.deepEqual(
    chooseBasis(history, 'TOY-2', plannedAt),
    basis('found', other.entry.scaffold, other.entry.scaffold),
  );
});

test('found: for each of six time orders, the oldest and newest by time are chosen', () => {
  const times = ['2026-11-01T00:00:00Z', '2026-11-10T00:00:00Z', '2026-11-30T00:00:00Z'];
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  for (const order of orders) {
    const parts = order.map((slot, seed) => entryParts('TOY-1', seed + 20, times[slot]!));
    const history = read(artifact(parts));
    const oldest = parts[order.indexOf(0)]!.entry.scaffold;
    const newest = parts[order.indexOf(2)]!.entry.scaffold;
    assert.deepEqual(
      chooseBasis(history, 'TOY-1', plannedAt),
      basis('found', oldest, newest),
      `order ${order.join('')}`,
    );
  }
});

test('found: finish times are compared as times, with and without a fraction', () => {
  // Half a second apart; as text, "...:00.500Z" sorts before "...:00Z".
  const later = entryParts('TOY-1', 30, '2026-11-15T10:00:00.500Z');
  const earlier = entryParts('TOY-1', 31, '2026-11-15T10:00:00Z');
  const history = read(artifact([later, earlier]));
  assert.deepEqual(
    chooseBasis(history, 'TOY-1', plannedAt),
    basis('found', earlier.entry.scaffold, later.entry.scaffold),
  );
});

test('found: ties in finish time are ordered by digest', () => {
  const time = '2026-11-15T10:00:00Z';
  const parts = [40, 41, 42].map((seed) => entryParts('TOY-1', seed, time));
  const digests = parts.map((part) => part.entry.scaffold).sort();
  const history = read(artifact(parts));
  assert.deepEqual(
    chooseBasis(history, 'TOY-1', plannedAt),
    basis('found', digests[0]!, digests[2]!),
  );
  // A tie at the oldest time only, beside a newer entry.
  const newer = entryParts('TOY-1', 43, '2026-11-16T10:00:00Z');
  const tied = parts.slice(0, 2);
  const lowest = tied.map((part) => part.entry.scaffold).sort()[0]!;
  assert.deepEqual(
    chooseBasis(read(artifact([...tied, newer])), 'TOY-1', plannedAt),
    basis('found', lowest, newer.entry.scaffold),
  );
});

test('first: a history without an entry of the package', () => {
  const history = read(artifact(standard().filter((part) => part.pack === 'TOY-2')));
  assert.deepEqual(chooseBasis(history, 'TOY-1', plannedAt), basis('first'));
  assert.deepEqual(chooseBasis(read(artifact([])), 'TOY-1', plannedAt), basis('first'));
});

test('another package’s entries are never chosen, older or newer, of a similar name', () => {
  const parts = [
    entryParts('TOY-1', 50, '2026-11-10T00:00:00Z'),
    entryParts('TOY-1', 51, '2026-11-20T00:00:00Z'),
    entryParts('TOY-10', 52, '2026-11-01T00:00:00Z'),
    entryParts('TOY-10', 53, '2026-12-05T00:00:00Z'),
    entryParts('TOY-0', 54, '2026-10-01T00:00:00Z'),
    entryParts('ZED-1', 55, '2026-12-10T00:00:00Z'),
  ];
  const history = read(artifact(parts));
  assert.deepEqual(
    chooseBasis(history, 'TOY-1', plannedAt),
    basis('found', parts[0]!.entry.scaffold, parts[1]!.entry.scaffold),
  );
  assert.deepEqual(chooseBasis(history, 'TOY', plannedAt), basis('first'));
});

test('expired: every entry of the package is older than 90 days before plannedAt', () => {
  const parts = [
    entryParts('TOY-1', 60, '2026-08-01T00:00:00Z'),
    entryParts('TOY-1', 61, at(boundary, -1000)),
    entryParts('TOY-2', 62, '2026-12-01T00:00:00Z'),
  ];
  const history = read(artifact(parts));
  assert.deepEqual(chooseBasis(history, 'TOY-1', plannedAt), basis('expired'));
  assert.equal(chooseBasis(history, 'TOY-2', plannedAt).case, 'found');
});

test('the retention boundary: one second inside is found, one second outside expired', () => {
  const inside = entryParts('TOY-1', 63, at(boundary, 1000));
  const outside = entryParts('TOY-1', 64, at(boundary, -1000));
  assert.deepEqual(
    chooseBasis(read(artifact([inside])), 'TOY-1', plannedAt),
    basis('found', inside.entry.scaffold, inside.entry.scaffold),
  );
  assert.deepEqual(chooseBasis(read(artifact([outside])), 'TOY-1', plannedAt), basis('expired'));
});

test('the retention boundary: one millisecond outside is expired', () => {
  const outside = entryParts('TOY-1', 65, at(boundary, -1));
  assert.deepEqual(chooseBasis(read(artifact([outside])), 'TOY-1', plannedAt), basis('expired'));
});

test('the retention boundary: exactly 90 days old is not older than the retention', () => {
  const exactly = entryParts('TOY-1', 66, boundary);
  assert.deepEqual(
    chooseBasis(read(artifact([exactly])), 'TOY-1', plannedAt),
    basis('found', exactly.entry.scaffold, exactly.entry.scaffold),
  );
});

test('the retention is relative to plannedAt', () => {
  const entry = entryParts('TOY-1', 67, '2026-10-01T00:00:00Z');
  const history = read(artifact([entry]));
  const until = at('2026-10-01T00:00:00Z', 90 * day);
  assert.equal(chooseBasis(history, 'TOY-1', at(until, -1000)).case, 'found');
  assert.equal(chooseBasis(history, 'TOY-1', at(until, 1000)).case, 'expired');
});

test('one entry outside the retention beside two inside: found, the newest is previous', () => {
  const parts = [
    entryParts('TOY-1', 68, at(boundary, -day)),
    entryParts('TOY-1', 69, at(boundary, day)),
    entryParts('TOY-1', 70, at(boundary, 2 * day)),
  ];
  const chosen = chooseBasis(read(artifact(parts)), 'TOY-1', plannedAt);
  assert.equal(chosen.case, 'found');
  assert.equal(chosen.previous, parts[2]!.entry.scaffold);
});

test('foreign: the newest entry’s scaffold binds another package', () => {
  const parts = [
    entryParts('TOY-1', 71, '2026-11-01T00:00:00Z'),
    entryParts('TOY-1', 72, '2026-11-30T00:00:00Z', { bound: 'TOY-9' }),
  ];
  assert.deepEqual(
    chooseBasis(read(artifact(parts)), 'TOY-1', plannedAt),
    basis('foreign', parts[0]!.entry.scaffold, parts[1]!.entry.scaffold),
  );
});

test('foreign: the oldest entry’s scaffold binds another package', () => {
  const parts = [
    entryParts('TOY-1', 73, '2026-11-01T00:00:00Z', { bound: 'TOY-9' }),
    entryParts('TOY-1', 74, '2026-11-30T00:00:00Z'),
  ];
  assert.deepEqual(
    chooseBasis(read(artifact(parts)), 'TOY-1', plannedAt),
    basis('foreign', parts[0]!.entry.scaffold, parts[1]!.entry.scaffold),
  );
});

test('foreign is decided on the chosen entries only: a foreign middle entry is not chosen', () => {
  const parts = [
    entryParts('TOY-1', 75, '2026-11-01T00:00:00Z'),
    entryParts('TOY-1', 76, '2026-11-15T00:00:00Z', { bound: 'TOY-9' }),
    entryParts('TOY-1', 77, '2026-11-30T00:00:00Z'),
  ];
  assert.deepEqual(
    chooseBasis(read(artifact(parts)), 'TOY-1', plannedAt),
    basis('found', parts[0]!.entry.scaffold, parts[2]!.entry.scaffold),
  );
});

// ---------------------------------------------------------------------------------------------
// growthHistory: what each case gives the growth check.
// ---------------------------------------------------------------------------------------------

function assertRunsOf(history: History, chosen: readonly Parts[]): void {
  const growth = growthHistory(history, chooseBasis(history, chosen[0]!.pack, plannedAt));
  assert.equal(growth.basis.outcome, 'found');
  if (growth.basis.outcome !== 'found') return;
  const expected = new Map(chosen.map((part) => [part.entry.scaffold, part]));
  assert.deepEqual(
    growth.basis.scaffolds.map((item) => item.digest).sort(),
    [...expected.keys()].sort(),
  );
  for (const item of growth.basis.scaffolds)
    assert.deepEqual(item.scaffold, expected.get(item.digest)!.scaffold);
  assert.equal(growth.runs.length, expected.size);
  for (const part of expected.values()) {
    const run = growth.runs.find(
      (candidate) => candidate !== null && digestOf(candidate.plan) === part.entry.basePlan,
    );
    assert.ok(run, `the green run of ${part.entry.scaffold} is there`);
    assert.deepEqual(run.plan, part.plan);
    const steps = new Set(part.plan.steps.map((step) => step.id));
    for (const [step, count] of part.cases) assert.equal(run.cases.get(step), count);
    for (const step of run.cases.keys()) assert.ok(steps.has(step));
  }
}

test('growth, found: both basis scaffolds and their green runs’ cases from the receipts', () => {
  const parts = standard();
  const history = read(artifact(parts));
  const ofToy = parts.filter((part) => part.pack === 'TOY-1');
  const oldest = ofToy.find((part) => part.entry.run.id === '70002')!;
  const newest = ofToy.find((part) => part.entry.run.id === '70003')!;
  assertRunsOf(history, [oldest, newest]);
});

test('growth, found with one entry: the one scaffold once', () => {
  const parts = standard();
  const history = read(artifact(parts));
  assertRunsOf(history, [parts.find((part) => part.pack === 'TOY-2')!]);
});

test('growth, first: no basis, this run sets it', () => {
  const history = read(artifact(standard().filter((part) => part.pack === 'TOY-2')));
  const chosen = chooseBasis(history, 'TOY-1', plannedAt);
  const growth = growthHistory(history, chosen);
  assert.deepEqual(growth.basis, { outcome: 'found', scaffolds: [] });
  assert.deepEqual(growth.runs, []);
});

test('growth, missing and expired: a missing basis', () => {
  assert.equal(growthHistory(null, basis('missing')).basis.outcome, 'missing');
  const history = read(artifact([entryParts('TOY-1', 80, '2026-08-01T00:00:00Z')]));
  const chosen = chooseBasis(history, 'TOY-1', plannedAt);
  assert.equal(chosen.case, 'expired');
  assert.equal(growthHistory(history, chosen).basis.outcome, 'missing');
});

test('growth, foreign: the foreign basis', () => {
  const parts = [
    entryParts('TOY-1', 81, '2026-11-01T00:00:00Z'),
    entryParts('TOY-1', 82, '2026-11-30T00:00:00Z', { bound: 'TOY-9' }),
  ];
  const history = read(artifact(parts));
  const growth = growthHistory(history, chooseBasis(history, 'TOY-1', plannedAt));
  assert.equal(growth.basis.outcome, 'foreign');
  if (growth.basis.outcome === 'foreign')
    assert.ok(growth.basis.digests.includes(parts[1]!.entry.scaffold));
});

// ---------------------------------------------------------------------------------------------
// nextHistory: the index G writes.
// ---------------------------------------------------------------------------------------------

const now = '2026-12-11T15:00:00Z';
const nowBoundary = at(now, -90 * day);

function ownEntry(parts: Parts, run = { id: '99001', attempt: 2 }): OwnEntry {
  const texts = new Map<string, string>();
  for (const record of [parts.green, ...parts.stepRecords, ...parts.dispatches])
    texts.set(digestOf(record), textOf(record));
  return {
    scaffold: parts.scaffold,
    basePlan: parts.plan,
    green: parts.green,
    greenDigest: digestOf(parts.green),
    steps: parts.stepRecords,
    texts,
    run,
  };
}

/** The digests an entry names. */
function named(entry: HistoryEntry): string[] {
  return [
    entry.scaffold,
    entry.basePlan,
    entry.green,
    ...entry.steps.flatMap((step) => [step.record, step.dispatch]),
  ];
}

function assertTexts(
  texts: ReadonlyMap<string, string>,
  entries: readonly HistoryEntry[],
  sources: readonly Parts[],
): void {
  const expected = new Set(entries.flatMap(named));
  assert.deepEqual([...texts.keys()].sort(), [...expected].sort());
  const known = new Map(sources.flatMap((part) => [...part.texts]));
  for (const [digest, text] of texts) {
    assert.equal(sha256(text), digest);
    assert.equal(text, known.get(digest));
  }
}

test('next, no donor: the own green run alone, with the tips this run read', () => {
  const own = entryParts('TOY-3', 90, '2026-12-11T14:00:00Z');
  const run = { id: '99001', attempt: 2 };
  const next = nextHistory(null, ownEntry(own, run), { repository, recordTips: tips, now });
  const entry: HistoryEntry = { ...own.entry, run };
  assert.deepEqual(next.index, {
    schemaVersion: 1,
    kind: 'history-index',
    repository,
    entries: [entry],
    recordTips: tips,
  });
  assertTexts(next.texts, [entry], [own]);
  const empty = nextHistory(null, null, { repository, recordTips: tips, now });
  assert.deepEqual(empty.index, {
    schemaVersion: 1,
    kind: 'history-index',
    repository,
    entries: [],
    recordTips: tips,
  });
  assert.equal(empty.texts.size, 0);
});

test('next, no own run: the donor’s entries within the retention at now, nothing else', () => {
  const kept = [
    entryParts('TOY-1', 91, at(nowBoundary, 1000)),
    entryParts('TOY-2', 92, '2026-12-01T00:00:00Z'),
  ];
  const dropped = entryParts('TOY-1', 93, at(nowBoundary, -1000));
  const donor = read(artifact([...kept, dropped]));
  const fresh: RecordTip[] = [{ ref: 'refs/temrax/approvals', commit: objectId(901, 1) }];
  const next = nextHistory(donor, null, { repository, recordTips: fresh, now });
  const entries = kept.map((part) => part.entry).sort(byEntry);
  assert.deepEqual(next.index, {
    schemaVersion: 1,
    kind: 'history-index',
    repository,
    entries,
    recordTips: fresh,
  });
  assertTexts(next.texts, entries, kept);
});

test('next: the retention is judged at its own time, not the donor’s', () => {
  const entry = entryParts('TOY-1', 94, '2026-10-01T00:00:00Z');
  const donor = read(artifact([entry]));
  const until = at('2026-10-01T00:00:00Z', 90 * day);
  const before = nextHistory(donor, null, { repository, recordTips: [], now: at(until, -1000) });
  const after = nextHistory(donor, null, { repository, recordTips: [], now: at(until, 1000) });
  assert.deepEqual(before.index.entries, [entry.entry]);
  assert.deepEqual(after.index.entries, []);
  assert.equal(after.texts.size, 0);
});

test('next: exactly 90 days old is still within the retention', () => {
  const entry = entryParts('TOY-1', 95, nowBoundary);
  const next = nextHistory(read(artifact([entry])), null, { repository, recordTips: [], now });
  assert.deepEqual(next.index.entries, [entry.entry]);
});

test('next: the own run joins the donor’s kept entries in package and scaffold order', () => {
  const donorParts = standard();
  const own = entryParts('TOY-1', 96, '2026-12-11T14:00:00Z');
  const run = { id: '99002', attempt: 1 };
  const next = nextHistory(read(artifact(donorParts)), ownEntry(own, run), {
    repository,
    recordTips: tips,
    now,
  });
  const entries = [...donorParts.map((part) => part.entry), { ...own.entry, run }].sort(byEntry);
  assert.deepEqual(next.index.entries, entries);
  assertTexts(next.texts, entries, [...donorParts, own]);
});

// DISAGREEMENT: the implementation keeps the donor's older entry and leaves the own green run out
// (actual: the entry of run 70097 finished 2026-11-01; expected: run 99003 finished 2026-12-11).
// "Carried forward" names "this run's own green run" as part of the index, and "The index" makes a
// scaffold's basis its newest green run; with "each scaffold once" the own run should replace the
// older one. Minor: a server scaffold binds the group commit Q, so the donor's index (written at B
// or earlier) cannot hold this run's scaffold, and the case does not arise on the server.
test(
  'next: the own run of a kept scaffold replaces its older green run, each scaffold once',
  {
    todo: 'DISAGREEMENT: the donor’s older entry is kept, the own green run is left out',
  },
  () => {
    const older = entryParts('TOY-1', 97, '2026-11-01T00:00:00Z');
    const newer = entryParts('TOY-1', 97, '2026-12-11T14:00:00Z');
    assert.equal(older.entry.scaffold, newer.entry.scaffold, 'one scaffold');
    assert.notEqual(older.entry.green, newer.entry.green, 'two green runs');
    const run = { id: '99003', attempt: 1 };
    const next = nextHistory(read(artifact([older])), ownEntry(newer, run), {
      repository,
      recordTips: [],
      now,
    });
    assert.deepEqual(next.index.entries, [{ ...newer.entry, run }]);
  },
);

test('next: the donor’s tips are not carried, only the tips this run read', () => {
  const donor = read(artifact(standard(), { tips }));
  const next = nextHistory(donor, null, { repository, recordTips: [], now });
  assert.deepEqual(next.index.recordTips, []);
});

test('next: the index and its files read again as a history', () => {
  const own = entryParts('TOY-1', 98, '2026-12-11T14:00:00Z');
  const next = nextHistory(read(artifact(standard())), ownEntry(own), {
    repository,
    recordTips: tips,
    now,
  });
  const indexText = canonicalText(next.index);
  const files = new Map<string, Uint8Array>([[sha256(indexText), encoder.encode(indexText)]]);
  for (const [digest, text] of next.texts) files.set(digest, encoder.encode(text));
  const manifest: CiHistoryRun = {
    schemaVersion: 1,
    kind: 'ci-history-run',
    repository,
    run: { id: '99001', attempt: 2 },
    workflow: {
      ref: `${repository}/.github/workflows/queue-gate.yml@refs/heads/main`,
      sha: objectId(0, 8),
    },
    subject: { base: objectId(0, 8), group: objectId(0, 9) },
    index: sha256(indexText),
    records: [...files.keys()].sort(),
  };
  const again = readHistory(JSON.stringify(manifest), files);
  assert.deepEqual(again.index, next.index);
});

// ---------------------------------------------------------------------------------------------
// checkStoreTips: the published stores only grew.
// ---------------------------------------------------------------------------------------------

interface Stores {
  readonly toy: ToyRepository;
  readonly git: GitRepository;
  tree(files: Readonly<Record<string, string>>): string;
  commit(
    files: Readonly<Record<string, string>>,
    parents: readonly string[],
    message?: string,
  ): string;
}

function stores(context: TestContext): Stores {
  const toy = toyRepository(context);
  const tree = (files: Readonly<Record<string, string>>): string => {
    const lines: string[] = [];
    const folders = new Map<string, Record<string, string>>();
    for (const [path, text] of Object.entries(files)) {
      const slash = path.indexOf('/');
      if (slash < 0) {
        lines.push(`100644 blob ${toy.feed(text, 'hash-object', '-w', '--stdin')}\t${path}`);
        continue;
      }
      const folder = path.slice(0, slash);
      const inner = folders.get(folder) ?? {};
      inner[path.slice(slash + 1)] = text;
      folders.set(folder, inner);
    }
    for (const [folder, inner] of folders) lines.push(`040000 tree ${tree(inner)}\t${folder}`);
    return toy.feed(lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'mktree');
  };
  const commit = (
    files: Readonly<Record<string, string>>,
    parents: readonly string[],
    message = 'store',
  ) =>
    toy.run(
      'commit-tree',
      tree(files),
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      message,
    );
  return { toy, git: { repository: toy.repository, git: toy.git }, tree, commit };
}

const approvals = 'refs/temrax/approvals';
const contracts = 'refs/temrax/contracts';
const tip = (ref: string, commit: string | null): RecordTip => ({ ref, commit });

test('store tips: the second oracle agrees with the graph built here', (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1' }, []);
  const second = s.commit({ 'a.json': '1', 'b.json': '2' }, [first]);
  s.toy.run('merge-base', '--is-ancestor', first, second);
  assert.throws(() => s.toy.run('merge-base', '--is-ancestor', second, first));
});

test('store tips: a grown store and an unchanged one are grown', async (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1', 'nested/c.json': '3' }, []);
  const second = s.commit({ 'a.json': '1', 'b.json': '2', 'nested/c.json': '3' }, [first]);
  const third = s.commit(
    { 'a.json': '1', 'b.json': '2', 'nested/c.json': '3', 'nested/d.json': '4' },
    [second],
  );
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, third)]), {
    outcome: 'grown',
  });
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, first)]), {
    outcome: 'grown',
  });
});

test('store tips: a recorded tip that is gone is tip_removed', async (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1' }, []);
  const second = s.commit({ 'a.json': '1', 'b.json': '2' }, [first]);
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, second)]), {
    outcome: 'grown',
  });
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, null)]), {
    outcome: 'rewritten',
    ref: approvals,
    reason: 'tip_removed',
  });
});

test('store tips: a recorded ref missing from the current tips is tip_removed', async (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1' }, []);
  const other = s.commit({ 'x.json': '9' }, []);
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, first), tip(contracts, other)],
      [tip(approvals, first), tip(contracts, other)],
    ),
    { outcome: 'grown' },
  );
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, first), tip(contracts, other)],
      [tip(contracts, other)],
    ),
    { outcome: 'rewritten', ref: approvals, reason: 'tip_removed' },
  );
});

test('store tips: a current tip that does not descend is not_descendant', async (context) => {
  const s = stores(context);
  const root = s.commit({ 'a.json': '1' }, []);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, [root], 'recorded');
  // Same superset tree, once as a child of the recorded tip and once as its sibling.
  const files = { 'a.json': '1', 'b.json': '2', 'c.json': '3' };
  const child = s.commit(files, [recorded], 'child');
  const sibling = s.commit(files, [root], 'sibling');
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, child)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, sibling)]),
    { outcome: 'rewritten', ref: approvals, reason: 'not_descendant' },
  );
});

test('store tips: a tip moved back to an ancestor with the same tree is not_descendant', async (context) => {
  const s = stores(context);
  const files = { 'a.json': '1', 'b.json': '2' };
  const ancestor = s.commit(files, [], 'ancestor');
  const recorded = s.commit(files, [ancestor], 'recorded');
  const later = s.commit(files, [recorded], 'later');
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, later)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, ancestor)]),
    { outcome: 'rewritten', ref: approvals, reason: 'not_descendant' },
  );
});

test('store tips: a descendant whose tree lacks a recorded file is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, []);
  const added = s.commit({ 'a.json': '1', 'b.json': '2', 'c.json': '3' }, [recorded]);
  const dropped = s.commit({ 'a.json': '1', 'c.json': '3' }, [recorded]);
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, added)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, dropped)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a dropped file two commits later is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, []);
  const between = s.commit({ 'a.json': '1', 'b.json': '2', 'c.json': '3' }, [recorded]);
  const kept = s.commit({ 'a.json': '1', 'b.json': '2', 'c.json': '3', 'd.json': '4' }, [between]);
  const current = s.commit({ 'a.json': '1', 'c.json': '3', 'd.json': '4' }, [between]);
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, kept)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, current)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a recorded file with another object is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, []);
  const same = s.commit({ 'a.json': '1', 'b.json': '2' }, [recorded], 'same');
  const changed = s.commit({ 'a.json': '1', 'b.json': '2 changed' }, [recorded], 'changed');
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, same)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, changed)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a nested recorded file dropped is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'store/deep/b.json': '2' }, []);
  const grown = s.commit({ 'a.json': '1', 'store/deep/b.json': '2', 'store/deep/c.json': '3' }, [
    recorded,
  ]);
  const dropped = s.commit({ 'a.json': '1', 'store/deep/c.json': '3' }, [recorded]);
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, grown)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, dropped)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a ref the donor did not record is new and checks nothing', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1' }, []);
  const grown = s.commit({ 'a.json': '1', 'b.json': '2' }, [recorded]);
  const unrelated = s.commit({ 'x.json': '9' }, [], 'unrelated');
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, recorded)],
      [tip(approvals, grown), tip(contracts, unrelated)],
    ),
    { outcome: 'grown' },
  );
  // Recorded as absent: a store that appears since is new as well.
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, recorded), tip(contracts, null)],
      [tip(approvals, grown), tip(contracts, unrelated)],
    ),
    { outcome: 'grown' },
  );
  assert.deepEqual(await checkStoreTips(s.git, [tip(contracts, null)], [tip(contracts, null)]), {
    outcome: 'grown',
  });
});

test('store tips: one store rewritten among grown ones names that store', async (context) => {
  const s = stores(context);
  const a1 = s.commit({ 'a.json': '1' }, [], 'approvals');
  const a2 = s.commit({ 'a.json': '1', 'b.json': '2' }, [a1], 'approvals 2');
  const c1 = s.commit({ 'c.json': '1' }, [], 'contracts');
  const c2 = s.commit({ 'c.json': '1', 'd.json': '2' }, [c1], 'contracts 2');
  const cSibling = s.commit({ 'c.json': '1', 'd.json': '2' }, [], 'contracts rewritten');
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, a1), tip(contracts, c1)],
      [tip(approvals, a2), tip(contracts, c2)],
    ),
    { outcome: 'grown' },
  );
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, a1), tip(contracts, c1)],
      [tip(approvals, a2), tip(contracts, cSibling)],
    ),
    { outcome: 'rewritten', ref: contracts, reason: 'not_descendant' },
  );
});
