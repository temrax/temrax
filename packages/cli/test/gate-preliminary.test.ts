// `temrax gate --preliminary` and the merge path under a required queue gate (row M7.7a), end to end
// on the local VCS adapter: the bare repository holds the base, the head, the pull request and every
// store. Each case has its twin. The preliminary judgement reads only: every case also checks that
// the repository's refs are byte-equal before and after. Records, accounts and repositories are
// invented; everything lies below the test's folder.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { releasedPaths } from '@temrax/review';
import { routerLimits } from '@temrax/router';
import {
  canonicalGovernanceText,
  parseGovernanceRecord,
  type Verdict,
} from '@temrax/schema/governance';
import { parseVerifyRecord, type ContractHeadV2 } from '@temrax/schema/verify';
import {
  baseConfiguration,
  canonicalText,
  gitGovernanceStore,
  storeContract,
} from '@temrax/verify';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { readJobView } from '../src/job-run.ts';
import { contractHead, roleResult, screens, verdict } from '../../gate/test/support/world.ts';
import type { VerdictOptions } from '../../gate/test/support/world.ts';
import {
  APPROVER,
  git,
  gateWorld,
  NAME,
  plantRecords,
  PULL,
  type GateWorld,
  type GateWorldOptions,
} from './support/gate-world.ts';
import { gitPath, RELEASE } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

/** A contract head without surfaces, so no acceptance is required; `scope` as named. */
function head(scope: ContractHeadV2['scope'] = 'repository', name = 'demo'): ContractHeadV2 {
  return parseVerifyRecord(
    JSON.stringify({ ...contractHead({ surfaces: [] }), scope, package: name }),
    'contract-head',
  ) as ContractHeadV2;
}

const stage = (value: string) => ({
  component: 'queue-gate',
  stage: value,
  date: '2026-12-11',
  evidence: 'docs/delivery/self-hosting.md',
  decision: 'an invented decision',
});

async function world(t: TestContext, options: GateWorldOptions = {}): Promise<GateWorld> {
  return gateWorld(t, {
    contract: head(),
    ...options,
    config: {
      version: 6,
      ...options.config,
      extra: { security: { providerData: RELEASE }, ...options.config?.extra },
    },
  });
}

const preliminaryArgs = (g: GateWorld, extra: readonly string[] = []): string[] => [
  'gate',
  '--preliminary',
  '--repository',
  g.bare,
  '--repository-name',
  NAME,
  '--pull-request',
  String(PULL),
  '--contract',
  g.contractFile,
  '--git',
  gitPath(),
  ...extra,
];

/** Every ref of the bare repository with its object: what nothing may change. */
const refsOf = (g: GateWorld) =>
  git(g.bare, ['for-each-ref', '--format=%(refname) %(objectname)']).split('\n').sort();

/** The verdicts of `fields`, bound to the view the gate builds for the base and the head. */
async function addVerdicts(g: GateWorld, ...fields: VerdictOptions[]): Promise<void> {
  const records = { repository: g.bare, git: gitPath() };
  const { config } = await baseConfiguration(records, g.base);
  const read = await readJobView(
    g.world.host,
    placesOf(g.world.home),
    { repository: g.bare, base: g.base, candidate: g.head, git: gitPath() },
    config,
    Date.now() + routerLimits(config.router).limits.jobTimeoutMs,
  );
  assert.ok(!('cause' in read), JSON.stringify(read));
  if ('cause' in read) return;
  const view = { sha256: read.view.sha256, paths: releasedPaths(read.view) };
  const store = gitGovernanceStore(records, 'verdict');
  for (const field of fields) {
    const record = verdict({
      repository: NAME,
      pullRequest: PULL,
      base: g.base,
      head: g.head,
      ...field,
    });
    const bound: Verdict = parseGovernanceRecord(
      canonicalGovernanceText({ ...record, binding: { ...record.binding, view } }),
      'verdict',
    );
    await store.add(bound);
  }
}

const FIRST: VerdictOptions = {};
const SECOND: VerdictOptions = { role: 'second-review', used: 'astra' };

/** Runs the preliminary judgement; asserts the refs did not move; answers exit and line. */
async function preliminary(g: GateWorld, extra: readonly string[] = []) {
  const before = refsOf(g);
  const exit = await g.run(preliminaryArgs(g, extra));
  assert.deepEqual(refsOf(g), before, 'the preliminary judgement wrote nothing');
  return { exit, line: g.last() };
}

const codes = (line: Record<string, any>) =>
  (line.reasons as any[]).map((reason) => [reason.code, reason.role ?? null]);

test('the case pair, local half: only verify_missing is evidence_pending; without the first review it stops', async (t) => {
  const g = await world(t);
  await addVerdicts(g, FIRST, SECOND);
  const pending = await preliminary(g);
  assert.equal(pending.exit, EXIT.passed, JSON.stringify(pending.line));
  assert.equal(pending.line.mode, 'preliminary');
  assert.equal(pending.line.state, 'evidence_pending');
  assert.deepEqual(pending.line.reasons, []);
  assert.deepEqual(
    pending.line.pending.map((reason: any) => reason.code),
    ['verify_missing'],
  );
  assert.equal(pending.line.queueGate, 'absent');
  assert.equal(pending.line.base, g.base);
  assert.equal(pending.line.head, g.head);
  assert.equal(pending.line.tree, git(g.bare, ['rev-parse', `${g.head}^{tree}`]));
  // The twin: the same world without the required first review.
  const twin = await world(t);
  await addVerdicts(twin, SECOND);
  const stopped = await preliminary(twin);
  assert.equal(stopped.exit, EXIT.domainBlocked);
  assert.equal(stopped.line.state, 'stopped');
  assert.ok(
    codes(stopped.line).some(([code]) => code === 'first_review_missing'),
    JSON.stringify(stopped.line.reasons),
  );
  assert.ok(codes(stopped.line).every(([code]) => code !== 'verify_missing'));
});

test('a contract that is unknown or unauthorized stops; the stored, authorized one does not', async (t) => {
  const g = await world(t);
  await addVerdicts(g, FIRST, SECOND);
  // Unknown: a head no store holds.
  const unknown = g.world.file('unknown-head.json', canonicalText(head('repository', 'other')));
  let answer = await preliminary(g, []);
  assert.equal(answer.line.state, 'evidence_pending');
  const args = (file: string) => {
    const line = preliminaryArgs(g);
    line[line.indexOf('--contract') + 1] = file;
    return line;
  };
  let exit = await g.run(args(unknown));
  assert.equal(exit, EXIT.domainBlocked);
  // Without a contract there is no review order to compare.
  assert.deepEqual(codes(g.last()), [
    ['contract_unknown', null],
    ['validity_unknown', 'review'],
  ]);
  // Unauthorized: a second revision of the package, stored, makes the first one stale.
  const newer = parseVerifyRecord(
    JSON.stringify({ ...head(), revision: 2, previous: g.contract }),
    'contract-head',
  ) as ContractHeadV2;
  await storeContract({ repository: g.bare, git: gitPath(), ref: 'refs/temrax/contracts' }, newer, [
    APPROVER,
  ]);
  answer = await preliminary(g);
  assert.equal(answer.exit, EXIT.domainBlocked);
  assert.deepEqual(codes(answer.line), [['contract_unauthorized', null]]);
});

test('paths outside the contract scope stop with scope_exceeded; a scope that covers them does not', async (t) => {
  const g = await world(t, { contract: head(['src/']) });
  await addVerdicts(g, FIRST, SECOND);
  const answer = await preliminary(g);
  assert.equal(answer.exit, EXIT.domainBlocked, JSON.stringify(answer.line));
  assert.equal(answer.line.state, 'stopped');
  assert.deepEqual(answer.line.reasons, [{ code: 'scope_exceeded', paths: ['ui/screen.ts'] }]);
  const twin = await world(t, { contract: head(['src/', 'ui/']) });
  await addVerdicts(twin, FIRST, SECOND);
  assert.equal((await preliminary(twin)).line.state, 'evidence_pending');
});

test('a verdict that requests changes, and one bound to another view, stop', async (t) => {
  const blocking = await world(t);
  await addVerdicts(blocking, { line: 'VERDICT: REQUEST_CHANGES' }, SECOND);
  const changes = await preliminary(blocking);
  assert.equal(changes.line.state, 'stopped');
  assert.ok(codes(changes.line).some(([code]) => code === 'changes_requested'));
  // A verdict on another head of the pull request is stale here.
  const stale = await world(t);
  const other = stale.commitOn(stale.base, { 'src/a.ts': 'export const a = 3;\n' }, 'Earlier');
  await addVerdicts(stale, { head: other }, SECOND);
  const answer = await preliminary(stale);
  assert.equal(answer.line.state, 'stopped', JSON.stringify(answer.line));
  assert.ok(
    codes(answer.line).some(([code, role]) => code === 'record_stale' && role === 'review') ||
      codes(answer.line).some(([code, role]) => code === 'validity_unknown' && role === 'review'),
    JSON.stringify(answer.line.reasons),
  );
});

test('a required acceptance that is missing stops; without a required surface nothing is asked', async (t) => {
  const g = await world(t, { contract: contractHead({ surfaces: [screens] }) });
  await addVerdicts(g, FIRST, SECOND);
  const answer = await preliminary(g);
  assert.equal(answer.line.state, 'stopped');
  assert.deepEqual(codes(answer.line), [['acceptance_missing', null]]);
});

test('verdicts and results of one role stop as kinds_mixed', async (t) => {
  const g = await world(t);
  await addVerdicts(g, FIRST, SECOND);
  await gitGovernanceStore({ repository: g.bare, git: gitPath() }, 'role-result').add(
    roleResult({ role: 'review', repository: NAME, pullRequest: PULL, base: g.base, head: g.head }),
  );
  const answer = await preliminary(g);
  assert.equal(answer.line.state, 'stopped');
  assert.ok(codes(answer.line).some(([code, role]) => code === 'kinds_mixed' && role === 'review'));
});

test('a record its reader refuses is refused, nothing judged; exit 2', async (t) => {
  const g = await world(t);
  await addVerdicts(g, FIRST, SECOND);
  plantRecords(g.bare, 'refs/temrax/verdicts', ['{"kind":"verdict"}']);
  const answer = await preliminary(g);
  assert.equal(answer.exit, EXIT.jobBlocked, JSON.stringify(answer.line));
  assert.equal(answer.line.state, 'refused');
  assert.equal(answer.line.refusal.code, 'store_refused');
});

test('--green and --checkout are refused with --preliminary; the plain form needs them', async (t) => {
  const g = await world(t);
  for (const extra of [
    ['--green', 'a'.repeat(64)],
    ['--checkout', g.checkout],
  ]) {
    assert.equal(await g.run(preliminaryArgs(g, extra)), EXIT.refused);
    assert.equal(g.last().refusal, 'invalid_option');
  }
});

test('under a required queue gate plain gate refuses before it judges; observing gates as today; another stage refuses', async (t) => {
  const required = await world(t, {
    config: { extra: { delivery: { stages: [stage('required')] } } },
  });
  await addVerdicts(required, FIRST, SECOND);
  const before = refsOf(required);
  assert.equal(await required.run(required.gateArgs()), EXIT.refused);
  assert.equal(required.last().refusal, 'queue_gate_selected');
  assert.match(
    required.last().message,
    /temrax gate --preliminary --repository .*--repository-name .*--pull-request/u,
  );
  assert.deepEqual(refsOf(required), before, 'no decision, report or merge');
  assert.equal(required.main(), required.base);
  // The preliminary judgement works under it and names the stage.
  const answer = await preliminary(required);
  assert.equal(answer.line.state, 'evidence_pending');
  assert.equal(answer.line.queueGate, 'required');
  // The twin: observing; the gate judges as today (required gate effect, no green: blocked).
  const observing = await world(t, {
    config: { extra: { delivery: { stages: [stage('observing')] } } },
  });
  assert.equal(await observing.run(observing.gateArgs()), EXIT.domainBlocked);
  assert.equal(observing.last().outcome, 'blocked');
  // A stage that is not one of the queue gate's refuses both forms.
  const suspended = await world(t, {
    config: { extra: { delivery: { stages: [stage('observing'), stage('suspended')] } } },
  });
  assert.equal(await suspended.run(suspended.gateArgs()), EXIT.refused);
  assert.equal(suspended.last().refusal, 'queue_gate_stage_refused');
  assert.equal(await suspended.run(preliminaryArgs(suspended)), EXIT.refused);
  assert.equal(suspended.last().refusal, 'queue_gate_stage_refused');
});

test('both gate commands combine an explicit current declaration with the stored authors', async (t) => {
  const g = await world(t);
  await addVerdicts(g, FIRST, SECOND);
  const { family, model } = verdict(FIRST).profile.used;
  const file = g.world.file(
    'current-authors.json',
    JSON.stringify({ candidate: g.head, entries: [{ kind: 'writer', family, model }] }),
  );
  const fields = ['--authors', file];
  for (const args of [preliminaryArgs(g, fields), g.gateArgs(fields)]) {
    assert.equal(await g.run(args), EXIT.domainBlocked, JSON.stringify(g.last()));
    assert.ok(
      codes(args.includes('--preliminary') ? g.last() : g.last().decision).some(
        ([code, role]) => code === 'family_ineligible' && role === 'review',
      ),
      JSON.stringify(g.last()),
    );
  }
});
