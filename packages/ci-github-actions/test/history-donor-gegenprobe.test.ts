// Counter-test (Gegenprobe) of the donor choice of the merge queue run's history (row M7.6b):
// `previousGroupOutput` against a stand-in of the GitHub calls.
//
// The oracle was written from the contract texts alone: docs/design/queue-gate.md, section
// "History, retention and evidence import" (paragraph "Carried forward" with its donor conditions)
// and the platform facts 1, 2, 11 and 13; docs/design/ci-github-actions.md, paragraph "The donor of
// the history"; the schema ci-history-run-v1; and the exported signatures. No expectation was taken
// from the implementation or its tests. Each refusal stands beside its twin: the same world with
// the one condition holding again, which gives the donor. A reason is checked only where the
// contract names it for the condition; otherwise the check is that there is no donor.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { CiHistoryRun } from '@temrax/schema/ci';
import {
  previousGroupOutput,
  historyArtifactName,
  type ActionsApi,
  type PreviousGroup,
  type PreviousGroupRule,
  type RunArtifact,
  type RunConclusion,
  type RunStatus,
  type WorkflowRun,
} from '../src/index.ts';
import { writeZip, type ZipEntry } from './support/zip.ts';

type Writable<T> = { -readonly [K in keyof T]: T[K] };
type Reason = Extract<PreviousGroup, { outcome: 'none' }>['reason'];

const repository = 'acme/widgets';
/** B's first parent: the donor's own base. */
const parentOfB = 'a1'.repeat(20);
/** B: this run's base, the donor's group commit. */
const groupB = 'b2'.repeat(20);
/** The commit a rule entry pinned to a commit names. */
const pinned = 'c3'.repeat(20);
const elsewhere = 'd4'.repeat(20);
const requiredPath = '.github/workflows/queue-gate.yml';
const shadowPath = '.github/workflows/queue-gate-shadow.yml';
const otherPath = '.github/workflows/release-gate.yml';
const sourceRef = `${repository}/${requiredPath}@refs/heads/main`;
const requiredUrl = `https://api.github.com/repos/${repository}/actions/required_workflows/314`;
const otherRequiredUrl = `https://api.github.com/repos/${repository}/actions/required_workflows/315`;
const repositoryUrl = `https://api.github.com/repos/${repository}/actions/workflows/2718`;

/** The branch pin: this run's workflow commit is B (fact 1); the donor's is its own base. */
const branchPin: PreviousGroupRule = {
  repository,
  base: groupB,
  baseParent: parentOfB,
  workflow: { ref: sourceRef, sha: groupB },
  // This run's own workflow URL (added with the binding to the run's own required workflow).
  workflowUrl: requiredUrl,
};
/** A pin to a commit: every run's workflow commit is the pinned one (fact 11). */
const commitPin: PreviousGroupRule = { ...branchPin, workflow: { ref: sourceRef, sha: pinned } };
/** The workflow commit the donor's run had under each rule: the oracle of the last condition. */
const donorSource = new Map<PreviousGroupRule, string>([
  [branchPin, parentOfB],
  [commitPin, pinned],
]);

const encoder = new TextEncoder();
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

interface Content {
  manifest: Writable<CiHistoryRun>;
  /** The text of `manifest.json`; `null` leaves the file out. Default: the manifest as JSON. */
  manifestText?: string | null;
  files: Map<string, Uint8Array>;
  extra: ZipEntry[];
  /** Replaces the whole archive. */
  bytes?: Uint8Array;
}
interface Listed {
  meta: Writable<RunArtifact>;
  content: Content;
}
interface Party {
  run: Writable<WorkflowRun>;
  listed: Listed[];
}
interface World {
  runs: WorkflowRun[];
  artifacts: Map<string, RunArtifact[]>;
  archives: Map<string, Uint8Array>;
}

/** An index with no entry and one more record: the files a history artifact carries. */
function carriedFiles(label: string): Map<string, Uint8Array> {
  const index = encoder.encode(
    JSON.stringify({
      schemaVersion: 1,
      kind: 'history-index',
      repository,
      entries: [],
      recordTips: [],
    }),
  );
  const record = encoder.encode(JSON.stringify({ toy: 'carried record', label }));
  return new Map([
    [sha256(index), index],
    [sha256(record), record],
  ]);
}

function historyContent(rule: PreviousGroupRule, id: string, attempt: number): Content {
  const files = carriedFiles(`${id}/${attempt}`);
  const [index] = files.keys();
  return {
    manifest: {
      schemaVersion: 1,
      kind: 'ci-history-run',
      repository,
      run: { id, attempt },
      workflow: { ref: rule.workflow.ref, sha: donorSource.get(rule)! },
      subject: { base: rule.baseParent, group: rule.base },
      index: index!,
      records: [...files.keys()].sort(),
    },
    files,
    extra: [],
  };
}

function historyArtifact(rule: PreviousGroupRule, id: string, attempt: number): Listed {
  return {
    meta: {
      id: `${id}${attempt}7`,
      name: `temrax-history-${attempt}`,
      size: 0,
      expired: false,
      run: id,
      head: rule.base,
    },
    content: historyContent(rule, id, attempt),
  };
}

/** The donor run as the contract describes it, with its history artifact of its latest attempt. */
function party(rule: PreviousGroupRule, id = '1001', attempt = 1): Party {
  return {
    run: {
      id,
      repository,
      path: requiredPath,
      event: 'merge_group',
      head: rule.base,
      branch: `gh-readonly-queue/main/pr-12-${rule.baseParent}`,
      workflowUrl: requiredUrl,
      title: 'Queue gate',
      attempt,
      status: 'completed',
      conclusion: 'success',
    },
    listed: [historyArtifact(rule, id, attempt)],
  };
}

/** The listed history artifact of the party's latest attempt. */
const own = (party: Party): Listed => party.listed[party.listed.length - 1]!;

/** A manifest written by the workflow at `path` of this repository, at `main`. */
function sourceAt(content: Content, path: string): void {
  content.manifest.workflow = {
    ...content.manifest.workflow,
    ref: `${repository}/${path}@refs/heads/main`,
  };
}

function archiveOf(content: Content): Uint8Array {
  if (content.bytes !== undefined) return content.bytes;
  const text =
    content.manifestText === undefined ? JSON.stringify(content.manifest) : content.manifestText;
  const entries: ZipEntry[] = [];
  if (text !== null) entries.push({ name: 'manifest.json', bytes: encoder.encode(text) });
  for (const [digest, bytes] of content.files) entries.push({ name: `evidence/${digest}`, bytes });
  entries.push(...content.extra);
  return writeZip(entries);
}

function seal(parties: readonly Party[]): World {
  const world: World = { runs: [], artifacts: new Map(), archives: new Map() };
  for (const party of parties) {
    world.runs.push({ ...party.run });
    const listing = world.artifacts.get(party.run.id) ?? [];
    for (const listed of party.listed) {
      const bytes = archiveOf(listed.content);
      listing.push({ ...listed.meta, size: bytes.length });
      world.archives.set(listed.meta.id, bytes);
    }
    world.artifacts.set(party.run.id, listing);
  }
  return world;
}

interface StandIn extends ActionsApi {
  readonly calls: string[];
}

/** The three calls the donor choice may make answer from the world; every other call rejects. */
function standIn(world: World): StandIn {
  const calls: string[] = [];
  const unexpected = (name: string) => async (): Promise<never> => {
    throw new Error(`unexpected call: ${name}`);
  };
  return {
    repository,
    calls,
    branchHead: unexpected('branchHead'),
    dispatchWorkflow: unexpected('dispatchWorkflow'),
    workflowRuns: unexpected('workflowRuns'),
    async queueRuns(head) {
      calls.push(`queueRuns ${head}`);
      return world.runs;
    },
    async runArtifacts(run) {
      calls.push(`runArtifacts ${run}`);
      return world.artifacts.get(run) ?? [];
    },
    async artifactArchive(artifact, limit) {
      calls.push(`artifactArchive ${artifact}`);
      const bytes = world.archives.get(artifact);
      if (bytes === undefined) throw new Error('no such artifact');
      if (bytes.length > limit) throw new Error('archive over the limit');
      return bytes;
    },
  };
}

async function choose(rule: PreviousGroupRule, parties: readonly Party[]): Promise<PreviousGroup> {
  return previousGroupOutput(standIn(seal(parties)), rule);
}

function assertDonor(choice: PreviousGroup, party: Party, message?: string): void {
  assert.equal(choice.outcome, 'previous', message);
  if (choice.outcome !== 'previous') return;
  assert.equal(choice.run.id, party.run.id, message);
  const content = own(party).content;
  assert.equal(choice.content.manifest, JSON.stringify(content.manifest), message);
  assert.deepEqual(
    [...choice.content.files.keys()].sort(),
    [...content.files.keys()].sort(),
    message,
  );
  for (const [digest, bytes] of content.files)
    assert.deepEqual(new Uint8Array(choice.content.files.get(digest)!), bytes, message);
}

function assertNone(choice: PreviousGroup, reason?: Reason, message?: string): void {
  assert.equal(choice.outcome, 'none', message);
  if (reason !== undefined && choice.outcome === 'none')
    assert.equal(choice.reason, reason, message);
}

/**
 * One condition failing alone: the twin (built the same way, unedited) gives its donor, the edited
 * world gives none.
 */
async function pair(
  rule: PreviousGroupRule,
  build: () => Party[],
  edit: (parties: Party[]) => void,
  reason?: Reason,
): Promise<void> {
  const twin = build();
  assertDonor(await choose(rule, twin), twin[0]!, 'the unchanged twin gives the donor');
  const parties = build();
  edit(parties);
  assertNone(await choose(rule, parties), reason);
}

const single =
  (rule: PreviousGroupRule, attempt = 1) =>
  () => [party(rule, '1001', attempt)];

// ---------------------------------------------------------------------------------------------
// The valid world.
// ---------------------------------------------------------------------------------------------

test('the history artifact of an attempt is named temrax-history-<attempt>', () => {
  assert.equal(historyArtifactName(1), 'temrax-history-1');
  assert.equal(historyArtifactName(3), 'temrax-history-3');
});

for (const [label, rule] of [
  ['the branch pin', branchPin],
  ['a pin to a commit', commitPin],
] as const) {
  test(`${label}: the one required merge_group run at B with its history is the donor`, async () => {
    const parties = [party(rule)];
    const api = standIn(seal(parties));
    const choice = await previousGroupOutput(api, rule);
    assertDonor(choice, parties[0]!);
    assert.ok(api.calls.includes(`queueRuns ${groupB}`), 'the runs are listed at B');
    assert.ok(api.calls.includes('runArtifacts 1001'), 'the artifacts of the donor run are listed');
    assert.ok(api.calls.includes(`artifactArchive ${own(parties[0]!).meta.id}`));
  });
}

test('there is no run at B: no donor, no_run', async () => {
  assertNone(await choose(branchPin, []), 'no_run');
});

test('a later attempt: the artifact of that attempt is read, not an earlier one', async () => {
  const parties = [party(branchPin, '1001', 2)];
  const older = historyArtifact(branchPin, '1001', 1);
  parties[0]!.listed.unshift(older);
  const choice = await choose(branchPin, parties);
  assertDonor(choice, parties[0]!);
});

test('other artifacts of the donor run beside its history do not disturb the choice', async () => {
  const parties = [party(branchPin)];
  const plan = historyArtifact(branchPin, '1001', 1);
  plan.meta.id = '555001';
  plan.meta.name = 'temrax-plan-1';
  const verify = historyArtifact(branchPin, '1001', 1);
  verify.meta.id = '555002';
  verify.meta.name = 'temrax-verify-1';
  parties[0]!.listed.unshift(plan, verify);
  assertDonor(await choose(branchPin, parties), parties[0]!);
});

test('runs that are never a donor, beside the donor, leave it the one donor', async () => {
  const donor = party(branchPin);
  const shadow = party(branchPin, '1002');
  shadow.run.path = shadowPath;
  shadow.run.workflowUrl = repositoryUrl;
  sourceAt(shadow.listed[0]!.content, shadowPath);
  const pullRequestStage = party(branchPin, '1003');
  pullRequestStage.run.event = 'pull_request';
  const otherRequired = party(branchPin, '1004');
  otherRequired.run.path = otherPath;
  otherRequired.run.workflowUrl = otherRequiredUrl;
  sourceAt(otherRequired.listed[0]!.content, otherPath);
  const repositoryWorkflow = party(branchPin, '1005');
  repositoryWorkflow.run.workflowUrl = repositoryUrl;
  const choice = await choose(branchPin, [
    shadow,
    pullRequestStage,
    donor,
    otherRequired,
    repositoryWorkflow,
  ]);
  assertDonor(choice, donor);
});

// ---------------------------------------------------------------------------------------------
// Each condition of "Carried forward" failing alone, beside its twin.
// ---------------------------------------------------------------------------------------------

interface Condition {
  readonly name: string;
  readonly rule?: PreviousGroupRule;
  readonly build?: () => Party[];
  readonly edit: (parties: Party[]) => void;
  readonly reason?: Reason;
}

const runConditions: readonly Condition[] = [
  {
    name: 'the event is push, not merge_group',
    edit: ([p]) => {
      p!.run.event = 'push';
    },
  },
  {
    name: 'a pull request stage run of the required workflow (event pull_request)',
    edit: ([p]) => {
      p!.run.event = 'pull_request';
    },
  },
  {
    name: 'the run, its artifact and its manifest are at another group commit than B',
    edit: ([p]) => {
      p!.run.head = elsewhere;
      own(p!).meta.head = elsewhere;
      own(p!).content.manifest.subject = { ...own(p!).content.manifest.subject, group: elsewhere };
    },
  },
  {
    name: 'the run and its manifest belong to another repository',
    edit: ([p]) => {
      p!.run.repository = 'acme/gadgets';
      own(p!).content.manifest.repository = 'acme/gadgets';
    },
  },
  {
    name: 'a repository workflow at the required path (workflow URL under workflows/)',
    edit: ([p]) => {
      p!.run.workflowUrl = repositoryUrl;
    },
  },
  {
    name: 'a run whose answer names no workflow URL',
    edit: ([p]) => {
      p!.run.workflowUrl = null;
    },
  },
  {
    name: 'a required run on another path than the required one',
    edit: ([p]) => {
      p!.run.path = otherPath;
    },
  },
  {
    name: 'another required workflow with a history artifact of its own',
    edit: ([p]) => {
      p!.run.path = otherPath;
      p!.run.workflowUrl = otherRequiredUrl;
      sourceAt(own(p!).content, otherPath);
    },
  },
  {
    name: 'a shadow (repository workflow at the shadow path) with a history artifact',
    edit: ([p]) => {
      p!.run.path = shadowPath;
      p!.run.workflowUrl = repositoryUrl;
      sourceAt(own(p!).content, shadowPath);
    },
  },
];

const stateConditions: readonly Condition[] = [
  {
    name: 'two required merge_group runs at B, each with a valid history',
    edit: (parties) => {
      parties.push(party(branchPin, '1002'));
    },
    reason: 'ambiguous',
  },
  ...(['requested', 'queued', 'pending', 'waiting', 'in_progress'] as RunStatus[]).map(
    (status): Condition => ({
      name: `the run is not completed (${status})`,
      edit: ([p]) => {
        p!.run.status = status;
        p!.run.conclusion = null;
      },
      reason: 'not_succeeded',
    }),
  ),
  ...(
    [
      'failure',
      'cancelled',
      'skipped',
      'timed_out',
      'stale',
      'startup_failure',
      'action_required',
      'neutral',
    ] as RunConclusion[]
  ).map((conclusion): Condition => ({
    name: `the run completed without success (${conclusion})`,
    edit: ([p]) => {
      p!.run.conclusion = conclusion;
    },
    reason: 'not_succeeded',
  })),
];

const artifactConditions: readonly Condition[] = [
  {
    name: 'no history artifact is listed for the run',
    edit: ([p]) => {
      p!.listed = [];
    },
    reason: 'artifact_missing',
  },
  {
    name: 'the latest attempt is 2, only the artifact of attempt 1 is listed',
    build: single(branchPin, 2),
    edit: ([p]) => {
      p!.listed = [historyArtifact(branchPin, '1001', 1)];
    },
  },
  {
    name: 'the artifact of the attempt is listed for another run',
    edit: ([p]) => {
      own(p!).meta.run = '999';
    },
  },
  {
    name: 'the artifact of the attempt names no run',
    edit: ([p]) => {
      own(p!).meta.run = null;
    },
  },
  {
    name: 'the artifact of the attempt is listed for another head',
    edit: ([p]) => {
      own(p!).meta.head = elsewhere;
    },
  },
  {
    name: 'the artifact of the attempt names no head',
    edit: ([p]) => {
      own(p!).meta.head = null;
    },
  },
  {
    name: 'two artifacts of the attempt’s name are listed for the run',
    edit: ([p]) => {
      const second = historyArtifact(branchPin, '1001', 1);
      second.meta.id = '555003';
      second.content.files = carriedFiles('a second upload');
      const [index] = second.content.files.keys();
      second.content.manifest.index = index!;
      second.content.manifest.records = [...second.content.files.keys()].sort();
      p!.listed.unshift(second);
    },
  },
  {
    name: 'the artifact of the attempt has expired',
    edit: ([p]) => {
      own(p!).meta.expired = true;
    },
  },
  {
    name: 'the archive is no ZIP archive',
    edit: ([p]) => {
      own(p!).content.bytes = encoder.encode('not an archive at all');
    },
    reason: 'artifact_unreadable',
  },
  {
    name: 'the archive holds a file outside manifest.json and evidence/',
    edit: ([p]) => {
      own(p!).content.extra.push({ name: 'notes.txt', bytes: encoder.encode('note') });
    },
  },
  {
    name: 'the archive holds no manifest',
    edit: ([p]) => {
      own(p!).content.manifestText = null;
    },
  },
  {
    name: 'the manifest is no JSON',
    edit: ([p]) => {
      own(p!).content.manifestText = '{"schemaVersion":1,';
    },
  },
  {
    name: 'the manifest is of another kind',
    edit: ([p]) => {
      own(p!).content.manifestText = JSON.stringify({
        ...own(p!).content.manifest,
        kind: 'ci-verify-run',
      });
    },
  },
  {
    name: 'the manifest has a field the schema does not know',
    edit: ([p]) => {
      own(p!).content.manifestText = JSON.stringify({
        ...own(p!).content.manifest,
        note: 'extra',
      });
    },
  },
];

function manifestCondition(
  name: string,
  edit: (manifest: Writable<CiHistoryRun>) => void,
  rule: PreviousGroupRule = branchPin,
): Condition {
  return {
    name: `the manifest disagrees: ${name}`,
    rule,
    build: single(rule),
    edit: ([p]) => edit(own(p!).content.manifest),
    reason: 'manifest_mismatch',
  };
}

const manifestConditions: readonly Condition[] = [
  manifestCondition('repository', (m) => {
    m.repository = 'acme/gadgets';
  }),
  manifestCondition('run ID', (m) => {
    m.run = { ...m.run, id: '1002' };
  }),
  manifestCondition('attempt', (m) => {
    m.run = { ...m.run, attempt: 2 };
  }),
  manifestCondition('group commit (not B)', (m) => {
    m.subject = { ...m.subject, group: elsewhere };
  }),
  manifestCondition('base (not B’s first parent)', (m) => {
    m.subject = { ...m.subject, base: elsewhere };
  }),
  manifestCondition('workflow ref at another branch', (m) => {
    m.workflow = { ...m.workflow, ref: `${repository}/${requiredPath}@refs/heads/next` };
  }),
  manifestCondition('workflow ref of another path (a rename)', (m) => {
    m.workflow = { ...m.workflow, ref: `${repository}/${shadowPath}@refs/heads/main` };
  }),
  manifestCondition('workflow ref of another repository', (m) => {
    m.workflow = { ...m.workflow, ref: `acme/gadgets/${requiredPath}@refs/heads/main` };
  }),
  manifestCondition('branch pin, workflow commit B instead of the donor’s base', (m) => {
    m.workflow = { ...m.workflow, sha: groupB };
  }),
  manifestCondition('branch pin, workflow commit elsewhere', (m) => {
    m.workflow = { ...m.workflow, sha: elsewhere };
  }),
  manifestCondition(
    'commit pin, workflow commit the donor’s base instead of the pinned commit',
    (m) => {
      m.workflow = { ...m.workflow, sha: parentOfB };
    },
    commitPin,
  ),
  manifestCondition(
    'commit pin, workflow commit B instead of the pinned commit',
    (m) => {
      m.workflow = { ...m.workflow, sha: groupB };
    },
    commitPin,
  ),
  manifestCondition(
    'commit pin, workflow commit elsewhere',
    (m) => {
      m.workflow = { ...m.workflow, sha: elsewhere };
    },
    commitPin,
  ),
];

for (const [group, conditions] of [
  ['run', runConditions],
  ['state', stateConditions],
  ['artifact', artifactConditions],
  ['manifest', manifestConditions],
] as const) {
  for (const condition of conditions) {
    test(`${group}: ${condition.name} gives no donor, its twin does`, async () => {
      const rule = condition.rule ?? branchPin;
      await pair(rule, condition.build ?? single(rule), condition.edit, condition.reason);
    });
  }
}

test('a pin to a commit: a donor written under the branch pin is no donor (a repoint)', async () => {
  // The donor's run had the branch-pin source; this run's entry now pins a commit.
  const parties = [party(branchPin)];
  assertDonor(await choose(branchPin, parties), parties[0]!, 'the same donor under its own rule');
  assertNone(await choose(commitPin, [party(branchPin)]));
});

test('the branch pin: a donor written under a pin to a commit is no donor', async () => {
  assertNone(await choose(branchPin, [party(commitPin)]));
});
