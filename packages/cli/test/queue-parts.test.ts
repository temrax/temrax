// The join truth table. Build P and the job receipts directly, without running the planner,
// the supervisor or the gate to decide the expected answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeServerVerify, type RunArtifact, type RunContext } from '@temrax/gate';
import { nodeTestCommand, nodePartStep, nodeRunner } from '@temrax/runner-node';
import type { CiVerifyPlanV2, CiVerifyRunV2 } from '@temrax/schema/ci';
import type { PlanApprovalV2 } from '@temrax/schema/verify';
import {
  basePlan,
  canonicalJson,
  chooseBasis,
  executionParts,
  nextHistory,
  planBinding,
  planScaffold,
  readHistory,
  recordDigest,
  serverApproval,
  sha256,
  unlistedInventory,
  type History,
} from '@temrax/verify';
import { BASE, TREE, REPOSITORY, historyArtifact } from '../../verify/test/support/history.ts';
import { approvalOf } from '../../verify/test/support/approved.ts';
import { buildStep, testStep, toyContract, toyProfile } from '../../verify/test/support/world.ts';
import { partSteps } from '../src/verify-queue-run.ts';
import { assignment, partRules, suiteEnvironment, checkPartTools } from '../src/queue-parts.ts';

const at = '2026-12-11T12:00:00.000Z';
const head = 'a'.repeat(40);
const run = { id: '4712', attempt: 2 };
const subject = { base: BASE, tree: TREE, group: 'd'.repeat(40), head, pullRequest: 7 };
const context: RunContext = {
  repository: REPOSITORY,
  run,
  subject,
  pin: { tag: 'pin-12', commit: BASE },
  workflow: { ref: REPOSITORY + '/.github/workflows/queue-gate.yml@refs/heads/main', sha: BASE },
};
const members = ['a', 'b', 'c', 'd'];
const output = '.temrax/reports/node.xml';
const source = testStep('a', {
  runner: 'node',
  testKind: 'node',
  members,
  outputs: [output],
  command: nodeTestCommand(members, output),
});
const fixed = ['format', 'typecheck'].map((label) =>
  buildStep({ label, class: 'static', command: { tool: label, args: [], cwd: '.' }, outputs: [] }),
);
const common = {
  base: BASE,
  configuration: { digest: toyProfile, unknownPolicy: 'broad' as const },
  adapter: { name: 'node', version: 1 },
  changed: [],
  unknown: [],
};
const original = basePlan({ ...common, groups: [{ group: 'suite', steps: [...fixed, source] }] });
const node = original.steps.find((step) => step.class === 'test')!;
const contract = toyContract();
const binding = planBinding({
  head: subject.group,
  tree: TREE,
  base: BASE,
  contract,
  profile: toyProfile,
  basePlan: original,
});
const scaffold = planScaffold({
  binding,
  basePlan: original,
  inventory: unlistedInventory(original),
});
const confirmation: PlanApprovalV2 = {
  ...approvalOf(scaffold, { mode: 'team' }),
  schemaVersion: 2,
  subject: { base: BASE, head, tree: TREE },
};
const ordered = (values: readonly string[]) => [...values].sort();
const bytes = (value: unknown) => Buffer.from(canonicalJson(value));
const ids = original.steps.map((step) => step.id);
const split = [
  ['a', 'b'],
  ['c', 'd'],
];

interface Change {
  lists?: string[][];
  extraCase?: boolean;
  approved?: boolean;
  red?: boolean;
  old?: boolean;
  foreign?: boolean;
  omitFixed?: boolean;
  wrongPath?: boolean;
  wrongCount?: boolean;
  wrongDispatch?: boolean;
}

function matrix(history: History | null, change: Change = {}) {
  const lists = change.lists ?? split;
  const single = lists.length === 1;
  const tests = lists.map((list, at) => (single ? node : nodePartStep(node, list, at + 1)!));
  const execution = basePlan({
    ...common,
    groups: [{ group: 'suite', steps: [...fixed, ...tests] }],
  });
  const confirmed: PlanApprovalV2 = change.approved
    ? {
        ...confirmation,
        growth: {
          ...confirmation.growth,
          decision: 'approved',
          approver: { role: 'owner', profile: null },
        },
      }
    : confirmation;
  const records = new Map(
    [original, execution, contract, scaffold, confirmed].map((record) => [
      recordDigest(record),
      bytes(record),
    ]),
  );
  const parts = lists.map((list, at) => ({
    index: at + 1,
    files: sha256(JSON.stringify(list)),
    tools: [],
    host: [],
    obligations: ordered([tests[at]!.id, ...(at === 0 ? ids.filter((id) => id !== node.id) : [])]),
  }));
  const plan: CiVerifyPlanV2 = {
    ...context,
    schemaVersion: 2,
    kind: 'ci-verify-plan',
    run: { ...run, attempt: 1 },
    plannedAt: at,
    binding,
    confirmation: recordDigest(confirmed),
    path: 'correspondence',
    groups: ['suite'],
    obligations: ids,
    executionPlan: recordDigest(execution),
    parts,
    records: ordered([...records.keys()]),
  };
  const manifest = canonicalJson(plan);
  const digest = sha256(manifest);
  const plans = [{ name: 'temrax-plan-1', content: { manifest, files: records } }];
  const bound = { ...binding, basePlan: plan.executionPlan };
  const inventory = unlistedInventory(execution);
  const expanded = planScaffold({ binding: bound, basePlan: execution, inventory });
  const approval = serverApproval(confirmed, expanded, {
    head,
    plannedAt: at,
    basis: chooseBasis(history, binding.package, at),
  });
  const verify = sha256(JSON.stringify([digest, run.id, run.attempt])).slice(0, 32);
  const approvalId = recordDigest(approval);
  const artifacts = parts.map(({ obligations, ...part }) => {
    const second = part.index === 2;
    const red = second && change.red === true;
    const files = new Map<string, Uint8Array>();
    function add(record: unknown) {
      const content = bytes(record);
      const id = sha256(content);
      files.set(id, content);
      return id;
    }
    const steps = obligations.map((step, sequence) => {
      const body = execution.steps.find((entry) => entry.id === step)!;
      const isTest = body.class === 'test';
      const dispatch = add({
        schemaVersion: 1,
        kind: 'dispatch',
        step,
        run: verify,
        attempt: 1,
        sequence,
        binding: bound,
        approval: second && change.wrongDispatch ? toyProfile : approvalId,
        effective: { inputs: toyProfile, environment: toyProfile, tool: toyProfile },
        acquisition: null,
        startedAt: at,
      });
      const total = single ? 100 : second && change.extraCase ? 61 : 60;
      const failed = red ? 1 : 0;
      const record = add({
        schemaVersion: 1,
        kind: 'step-record',
        run: verify,
        step,
        class: body.class,
        attempt: 1,
        origin: 'fresh',
        original: null,
        outcome: red ? 'failed' : 'passed',
        receipt: {
          dispatch,
          endedAt: at,
          exit: failed,
          report: isTest ? toyProfile : null,
          cases: isTest ? { total, failed, passed: total - failed, skipped: 0 } : null,
          outputs: null,
        },
      });
      const paths = body.members.map((file, index) => ({
        path: second && change.wrongPath && file === 'd' ? 'e' : file,
        cases:
          index === 0
            ? total - (body.members.length - 1) + (second && change.wrongCount ? 1 : 0)
            : 1,
        failed: index === 0 ? failed : 0,
      }));
      return { step, record, files: paths };
    });
    const green = single
      ? add({
          schemaVersion: 1,
          kind: 'green-record',
          binding: bound,
          scaffold: recordDigest(expanded),
          approval: approvalId,
          run: verify,
          mode: 'required',
          steps: steps.map(({ step, record }) => ({ step, record })),
          finishedAt: at,
        })
      : null;
    const result: CiVerifyRunV2 = {
      ...context,
      schemaVersion: 2,
      kind: 'ci-verify-run',
      run: second && change.old ? plan.run : run,
      plan: {
        basePlan: plan.executionPlan,
        contract: binding.contract,
        confirmation: plan.confirmation,
        profile: binding.profile,
        serverApproval: approvalId,
      },
      inventory,
      manifest: second && change.foreign ? toyProfile : digest,
      part: { ...part, count: parts.length },
      obligations,
      complete: !red,
      steps: change.omitFixed && !second ? steps.filter((row) => row.files.length) : steps,
      green,
      records: ordered([...files.keys()]),
    };
    return {
      name: 'temrax-verify-2-' + part.index + '-of-' + parts.length,
      content: { manifest: canonicalJson(result), files },
    };
  });
  const digests = artifacts.map((job) => sha256(job.content.manifest));
  function judge(jobs: readonly RunArtifact[] = artifacts, outputs = digests) {
    return judgeServerVerify(
      {
        ...context,
        matrix: { rules: partRules, digests: outputs, mode: 'required', now: () => new Date(at) },
      },
      digest,
      plans,
      jobs,
      { history, threshold: 20 },
    );
  }
  return { judge, artifacts, digests, plan, digest };
}

// A real single-part history entry, with 100 cases in the same group and kind, for both bases.
function donor() {
  const result = matrix(null, { lists: [members], approved: true }).judge();
  assert.equal(result.status, 'verified', JSON.stringify(result));
  const texts = new Map(
    [...result.files].map(([id, content]) => [id, Buffer.from(content).toString()]),
  );
  const own = { ...result, greenDigest: result.digest, run, texts };
  const next = nextHistory(null, own, { repository: REPOSITORY, recordTips: [], now: at });
  const artifact = historyArtifact([
    { entry: next.index.entries[0]!, texts: next.texts, scaffold: result.scaffold },
  ]);
  return readHistory(artifact.manifest, artifact.files);
}

test('the join requires both jobs once and counts both before green', () => {
  const history = donor();
  const { judge, artifacts, digests } = matrix(history);
  const one = artifacts[0]!;
  const two = artifacts[1]!;
  for (const jobs of [
    [one],
    [one, one],
    [one, one, two],
    [one, two, { ...two, name: 'temrax-verify-2-3-of-2' }],
  ]) {
    assert.equal(judge(jobs).status, 'refused');
  }
  assert.equal(judge(artifacts, [...digests].reverse()).status, 'refused');
  for (const jobs of [
    [one, two],
    [two, one],
  ]) {
    const joined = judge(jobs);
    assert.equal(joined.status, 'verified', JSON.stringify(joined));
    assert.equal(joined.green.steps.length, 4);
    assert.equal(
      joined.steps.reduce((n, step) => n + (step.receipt?.cases?.total ?? 0), 0),
      120,
    );
    assert.equal(joined.files.size, 9);
    assert.equal(joined.digest, recordDigest(joined.green));
  }
  for (const change of [
    {
      lists: [
        ['a', 'b'],
        ['b', 'c', 'd'],
      ],
    },
    { lists: [['a', 'b'], ['c']] },
    { old: true },
    { foreign: true },
    { omitFixed: true },
    { wrongPath: true },
    { wrongCount: true },
    { wrongDispatch: true },
  ])
    assert.equal(matrix(history, change).judge().status, 'refused', JSON.stringify(change));
  assert.equal(matrix(history, { red: true }).judge().status, 'failed');
  assert.deepEqual(matrix(history, { extraCase: true }).judge(), {
    status: 'growth_blocked',
    reason: 'growth_unapproved',
  });
  assert.equal(matrix(history, { extraCase: true, approved: true }).judge().status, 'verified');
  assert.equal(matrix(null).judge().status, 'growth_blocked');
});

test('a subset is qualified only with its literal members, fixed concurrency and distinct report', () => {
  const expanded = executionParts(original, ids, split, partRules)!;
  assert.deepEqual(
    expanded.parts.map((part) => part.obligations.length),
    [3, 1],
  );
  const step = nodePartStep(node, split[0]!, 1)!;
  assert.deepEqual(step.command.args, [
    '--test',
    '--test-concurrency=3',
    '--test-reporter=junit',
    '--test-reporter-destination=.temrax/reports/node-part-1.xml',
    '--',
    'a',
    'b',
  ]);
  const runner = nodeRunner({ root: '.' });
  assert.equal(runner.qualify(step).outcome, 'qualified');
  assert.equal(runner.qualify({ ...step, members: ['b'] }).outcome, 'blocked');
  assert.equal(nodePartStep(node, ['b', 'e'], 1), null);
  assert.equal(executionParts(original, ids, [['a'], ['b', 'c']], partRules), null);
});

test('a failed execution retains its last receipt and the paths and counts from the runner', () => {
  const cases = { total: 3, passed: 1, failed: 1, skipped: 1 };
  const files = [
    { path: 'a', cases: 2, failed: 1 },
    { path: 'b', cases: 1, failed: 0 },
  ];
  const attempt = {
    attempt: 1 as const,
    sequence: 0,
    dispatch: toyProfile,
    execution: toyProfile,
    record: toyProfile,
    outcome: 'ended' as const,
  };
  const result = partSteps({
    outcome: 'executed',
    run: '1'.repeat(32),
    journal: 'journal',
    locked: [],
    releases: [],
    reuse: { state: 'not_requested', fresh: [] },
    verdict: 'failed',
    reason: 'red_evidence',
    obligations: [
      {
        step: node.id,
        outcome: 'failed',
        attempts: [attempt],
        cases,
        evidence: {
          cases,
          files: files.map((file) => ({ ...file, testKind: 'node' })),
          fingerprint: null,
          images: [],
        },
      },
    ],
  });
  assert.deepEqual(result, [{ step: node.id, record: toyProfile, files }]);
});

test('V checks its matrix entry and installed tools against the bound profile', () => {
  const { plan, digest } = matrix(null);
  const tools = partRules.tools([
    'packages/cli/test/stack-adapter.test.ts',
    '.githooks/test/check.test.ts',
    'scripts/test/pinned-review.test.ts',
    'packages/core/test/packed.test.ts',
    'packages/bench/test/resources-docker.test.ts',
  ]);
  assert.deepEqual(
    tools.tools.map((tool) => tool.name),
    ['gitleaks', 'postgres', 'pytest', 'python'],
  );
  assert.deepEqual(tools.host, ['gh', 'npm']);
  const part = { ...plan.parts[0]!, ...tools };
  const planned = { ...plan, parts: [part, plan.parts[1]!] };
  const input = {
    index: '1',
    count: '2',
    digest,
    tools: tools.tools.map((tool) => tool.name + '@' + tool.version + ':' + tool.digest),
  };
  assert.equal(assignment(planned, digest, input), part);
  for (const changed of [{ tools: [] }, { index: '2' }, { digest: toyProfile }, { count: '1' }])
    assert.throws(() => assignment(planned, digest, { ...input, ...changed }));
  const env = suiteEnvironment('example', { PATH: '' }, planned.parts);
  assert.equal(env['TEMRAX_DOCKER_EVIDENCE'], '1');
  assert.throws(() => checkPartTools(part, env));
  checkPartTools(plan.parts[1]!, env);
});
