// The join truth table. Build P and the job receipts directly, without running the planner,
// the supervisor or the gate to decide the expected answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { resolveConfig } from '@temrax/core/config';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { judgeServerVerify, verifyInputOf, type RunArtifact, type RunContext } from '@temrax/gate';
import { nodeTestCommand, nodePartStep, nodeRunner } from '@temrax/runner-node';
import { parseCiRecord, type CiVerifyPlanV2, type CiVerifyRunV2 } from '@temrax/schema/ci';
import {
  parseVerifyRecord,
  type Confirmation,
  type GreenRecord,
  type PlanApprovalV2,
  type StepBody,
} from '@temrax/schema/verify';
import {
  basePlan,
  canonicalJson,
  executionParts,
  matchesParts,
  environmentProfileDigest,
  planBinding,
  planScaffold,
  recordDigest,
  serverApproval,
  sha256,
  unlistedInventory,
} from '@temrax/verify';
import { BASE, TREE, REPOSITORY } from '../../verify/test/support/history.ts';
import { approvalOf } from '../../verify/test/support/approved.ts';
import {
  buildStep,
  testStep,
  toyContract,
  toyProfile,
  temporaryFolder,
} from '../../verify/test/support/world.ts';
import { checkout, partCommand, type PartChange } from './support/queue-part-job.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { partSteps } from '../src/verify-queue-run.ts';
import {
  assignment,
  partRules,
  scheduleParts,
  suiteEnvironment,
  checkPartTools,
} from '../src/queue-parts.ts';
import { gitPath } from './support/world.ts';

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
const singleUser = resolveConfig();
const team = resolveConfig({ project: JSON.stringify({ schemaVersion: 5, ...teamProject }) });
const confirmation: PlanApprovalV2 = {
  ...approvalOf(scaffold),
  schemaVersion: 2,
  subject: { base: BASE, head, tree: TREE },
};
const approved: PlanApprovalV2 = {
  ...confirmation,
  growth: {
    ...confirmation.growth,
    decision: 'approved',
    approver: { role: 'owner', profile: null },
  },
};
const actor = { role: 'architect', profile: 'toy-architect', account: 'toy-owner' } as const;
const teamConfirmation: Confirmation = {
  ...confirmation,
  schemaVersion: 3,
  mode: 'team',
  approver: actor,
  growth: { initial: confirmation.scaffold, previous: null, decision: 'approved', approver: actor },
};
const ordered = (values: readonly string[]) => [...values].sort();
const bytes = (value: unknown) => Buffer.from(canonicalJson(value));
const ids = original.steps.map((step) => step.id);
const split = [
  ['a', 'b'],
  ['c', 'd'],
];

interface Change {
  chunked?: boolean;
  confirmation?: Confirmation;
  lists?: string[][];
  extraCase?: boolean;
  red?: boolean;
  old?: boolean;
  foreign?: boolean;
  omitFixed?: boolean;
  wrongPath?: boolean;
  wrongCount?: boolean;
  wrongDispatch?: boolean;
  changeGreen?: (record: GreenRecord) => GreenRecord;
}

const chunked = basePlan({
  ...common,
  groups: [
    {
      group: 'suite',
      steps: [...fixed, queueTest(['a', 'b', 'c'], 'node-1'), queueTest(['d'], 'node-2')],
    },
  ],
});

function matrix(change: Change = {}, config = singleUser) {
  const input = change.chunked ? chunked : original;
  const bindingForInput = { ...binding, basePlan: recordDigest(input) };
  const lists = change.lists ?? split;
  const single = lists.length === 1;
  const sources = input.steps.filter((step) => step.class === 'test');
  const tests = lists.map((list, at) =>
    sources.flatMap((source, index) => {
      if (single) return [source];
      const files = list.filter((file) => source.members.includes(file));
      return files.length
        ? [nodePartStep(source, files, at + 1, change.chunked ? index + 1 : undefined)!]
        : [];
    }),
  );
  const execution = basePlan({
    ...common,
    groups: [{ group: 'suite', steps: [...fixed, ...tests.flat()] }],
  });
  const confirmed = change.confirmation;
  const records = new Map(
    [input, execution, contract, ...(confirmed ? [scaffold, confirmed] : [])].map((record) => [
      recordDigest(record),
      bytes(record),
    ]),
  );
  const parts = lists.map((list, at) => ({
    index: at + 1,
    files: sha256(JSON.stringify(list)),
    tools: [],
    host: [],
    obligations: ordered([
      ...tests[at]!.map((step) => step.id),
      ...(at === 0 ? ids.filter((id) => id !== node.id) : []),
    ]),
  }));
  const plan: CiVerifyPlanV2 = {
    ...context,
    schemaVersion: 2,
    kind: 'ci-verify-plan',
    run: { ...run, attempt: 1 },
    plannedAt: at,
    binding: bindingForInput,
    confirmation: confirmed ? recordDigest(confirmed) : bindingForInput.basePlan,
    path: 'correspondence',
    groups: ['suite'],
    obligations: input.steps.map((step) => step.id),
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
  const approval = confirmed
    ? serverApproval(confirmed, expanded, { head, plannedAt: at })
    : expanded;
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
        path: (single || second) && change.wrongPath && file === 'd' ? 'e' : file,
        cases:
          index === 0
            ? total - (body.members.length - 1) + (second && change.wrongCount ? 1 : 0)
            : 1,
        failed: index === 0 ? failed : 0,
      }));
      return { step, record, files: paths };
    });
    function addGreen(record: GreenRecord) {
      const changed = change.changeGreen?.(record) ?? record;
      // Each variant is a readable green record. Rebind its bytes and the job output
      // so that only G's comparison with the independently rebuilt fields can refuse it.
      return add(parseVerifyRecord(canonicalJson(changed), 'green-record'));
    }
    const green = single
      ? addGreen({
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
      config,
    );
  }
  return { judge, artifacts, digests, plan, digest, records };
}

test('the join needs both commands assigned to the worker with the last file', () => {
  const joined = matrix({ chunked: true }).judge();
  assert.equal(joined.status, 'verified');
  assert.equal(joined.green.steps.length, 5);
  assert.equal(matrix({ chunked: true, wrongPath: true }).judge().status, 'refused');
});

test('G checks a parted plan against the operation mode of its own base', () => {
  const change = { confirmation: teamConfirmation };
  assert.equal(matrix(change, team).judge().status, 'verified');
  for (const mismatch of [matrix(change, singleUser), matrix({ confirmation: approved }, team)])
    assert.deepEqual(mismatch.judge(), { status: 'refused', code: 'plan_unreadable' });
});

test('a single v2 job must supply exactly the green record G reconstructs', () => {
  const single = { lists: [members] };
  assert.equal(matrix(single).judge().status, 'verified');
  const changes: Record<string, (record: GreenRecord) => GreenRecord> = {
    steps: (green) => ({ ...green, steps: green.steps.slice(1) }),
    binding: (green) => ({ ...green, binding: { ...green.binding, tree: '9'.repeat(40) } }),
    scaffold: (green) => ({ ...green, scaffold: '8'.repeat(64) }),
    run: (green) => ({ ...green, run: '7'.repeat(32) }),
    mode: (green) => ({ ...green, mode: 'observing' }),
  };
  for (const [field, changeGreen] of Object.entries(changes)) {
    assert.deepEqual(
      matrix({ ...single, changeGreen }).judge(),
      { status: 'refused', code: 'green_unbound' },
      field,
    );
  }
  assert.deepEqual(matrix({ ...single, wrongPath: true }).judge(), {
    status: 'refused',
    code: 'receipt_unbound',
  });
});

test('the join requires both jobs once and counts both before green', () => {
  const { judge, artifacts, digests } = matrix();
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
    assert.equal(matrix(change).judge().status, 'refused', JSON.stringify(change));
  assert.equal(matrix({ red: true }).judge().status, 'failed');
  assert.equal(matrix({ extraCase: true }).judge().status, 'verified');
});

test('G binds every stopped part and never counts a refusal as green', () => {
  // Recompute the output after removing receipts so a stale digest cannot explain the refusal.
  function stopped(confirmation: Confirmation | undefined, change: Partial<CiVerifyRunV2> = {}) {
    const { judge, artifacts } = matrix({ confirmation }, confirmation ? team : singleUser);
    const second = artifacts[1]!;
    const manifest = canonicalJson({
      ...JSON.parse(second.content.manifest),
      complete: false,
      steps: [],
      records: [],
      ...change,
    });
    const jobs = [artifacts[0]!, { name: second.name, content: { manifest, files: new Map() } }];
    const result = judge(
      jobs,
      jobs.map((job) => sha256(job.content.manifest)),
    );
    assert.equal(verifyInputOf(result), null);
    return result;
  }
  assert.deepEqual(stopped(undefined), { status: 'failed', part: 2 });
  assert.deepEqual(stopped(teamConfirmation), { status: 'failed', part: 2 });
  for (const [change, code] of [
    [{ run: { ...run, id: '4713' } }, 'artifact_foreign_run'],
    [{ run: { ...run, attempt: 1 } }, 'artifact_foreign_attempt'],
    [{ subject: { ...subject, group: '9'.repeat(40) } }, 'artifact_subject_mismatch'],
    [{ manifest: toyProfile }, 'artifact_plan_mismatch'],
    [{ complete: true }, 'manifest_unreadable'],
  ] as const)
    assert.deepEqual(stopped(undefined, change), { status: 'refused', code });
});

test('V admits the full selection and dispatches just its part without green', async (t) => {
  const root = temporaryFolder(t, 'part-job');
  const tool = join(root, 'tool');
  writeFileSync(tool, 'example tool for profile hashing');
  // Every Windows has it, and a private folder cannot be made without it.
  const system: Record<string, string> =
    process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot! } : {};
  const environment = { ...system, PATH: root };
  const profile = environmentProfileDigest(
    environment,
    new Map([['node', { executable: tool, args: [] }]]),
  );
  const command = await partCommand();
  function prepare(confirmation?: Confirmation, chunked = false) {
    const { plan, records } = matrix({ confirmation, chunked });
    const planFolder = join(root, plan.confirmation);
    const evidence = join(planFolder, 'evidence');
    mkdirSync(evidence, { recursive: true });
    for (const [id, content] of records) writeFileSync(join(evidence, id), content);
    return { plan, planFolder };
  }
  const plans = {
    full: prepare(),
    chunked: prepare(undefined, true),
    legacy: prepare(approved),
    team: prepare(teamConfirmation),
  };

  // The oracle names the original fixed checks and members. It never asks V which steps to expect.
  const first = ordered([...fixed.map((step) => step.label), 'a,b']);
  const second = ['c,d'];
  const all = ordered([...first, ...second]);
  const labels = (steps: readonly StepBody[]) =>
    ordered(steps.map((step) => (step.class === 'test' ? step.members.join(',') : step.label)));
  interface JobChange {
    teamBase?: boolean;
    plan?: keyof typeof plans;
    attempt?: number;
    foreignPartition?: boolean;
    extraTool?: boolean;
    otherEnvironment?: boolean;
    replan?: boolean;
    failedListing?: boolean;
    partChange?: PartChange;
    omitFormat?: boolean;
    dirty?: boolean;
  }
  const rows: [JobChange, number, string, string[]][] = [
    [{ plan: 'team', teamBase: true }, 2, 'ran', second],
    [{ plan: 'team' }, 2, 'plan_unreadable', []],
    [{ teamBase: true }, 2, 'plan_unreadable', []],
    [{ attempt: 1 }, 2, 'plan_unreadable', []],
    [{ foreignPartition: true }, 2, 'plan_unreadable', []],
    [{ extraTool: true }, 2, 'plan_unreadable', []],
    [{ otherEnvironment: true }, 2, 'environment_mismatch', []],
    [{ replan: true }, 2, 'plan_mismatch', []],
    [{ failedListing: true }, 2, 'case_count_failed', []],
    [{ partChange: 'refusedInventory' }, 2, 'case_count_failed', []],
    [{ partChange: 'listed' }, 2, 'plan_mismatch', []],
    [{ dirty: true }, 2, 'dirty_tree', []],
    [{ omitFormat: true }, 2, 'unbound_obligations', []],
    [{ plan: 'legacy' }, 2, 'plan_unreadable', []],
    [{ plan: 'chunked' }, 2, 'ran', ['c', 'd']],
    [{}, 1, 'ran', first],
    [{}, 2, 'ran', second],
    [{ attempt: 3 }, 2, 'ran', second],
  ];
  for (const [row, [change, index, expected, dispatched]] of rows.entries()) {
    const name = JSON.stringify({ index, ...change });
    const { plan, planFolder } = plans[change.plan ?? 'full'];
    const parts = plan.parts.map((part) =>
      change.foreignPartition && part.index === index ? { ...part, files: '0'.repeat(64) } : part,
    );
    const text = canonicalJson({
      ...plan,
      run: { ...run, attempt: 2 },
      parts,
      binding: { ...plan.binding, profile },
    });
    writeFileSync(join(planFolder, 'manifest.json'), text);
    const home = join(root, 'job-' + row);
    const out = join(home, 'out');
    const lines: string[] = [];
    const unexpected = (): never => {
      throw Error('unexpected process or network call');
    };
    const host: Host = {
      home,
      node: tool,
      platform: process.platform,
      environment: change.otherEnvironment ? { ...system, PATH: home } : environment,
      write: (line) => lines.push(line),
      transport: unexpected,
      execution: () => unexpected,
      wslExecution: unexpected,
      wslShell: unexpected,
      output: unexpected,
    };
    let starts = 0;
    const job = checkout({
      config: change.teamBase ? team : singleUser,
      group: subject.group,
      tree: subject.tree,
      replan: change.replan
        ? { ...original, changed: ['other.ts'] }
        : change.plan === 'chunked'
          ? chunked
          : original,
      failedListing: change.failedListing,
      partChange: change.partChange,
      incomplete: change.omitFormat ?? false,
      dirty: change.dirty ?? false,
      onDispatch({ admission, obligations }) {
        starts++;
        assert.deepEqual(labels(admission.steps), dispatched, name);
        assert.deepEqual(labels(obligations.map(({ step }) => step)), dispatched, name);
      },
    });
    const attempt = change.attempt ?? 2;
    const argv = [
      'queue-run',
      '--repository',
      root,
      '--git',
      tool,
      '--plan',
      planFolder,
      '--out',
      out,
      '--attempt',
      String(attempt),
      '--plan-digest',
      sha256(text),
      '--part',
      String(index),
      '--parts',
      '2',
    ];
    if (change.extraTool) argv.push('--part-tool', 'python@3.14.10:' + BASE);
    if (expected === 'plan_unreadable' || expected === 'environment_mismatch') {
      await assert.rejects(command(argv, host), { name: 'CliRefusal', code: expected }, name);
    } else {
      const exit = await command(argv, host);
      assert.equal(exit, expected === 'ran' ? EXIT.passed : EXIT.domainBlocked, name);
      const line = JSON.parse(lines.at(-1)!);
      assert.equal(line.reason ?? line.outcome, expected, name);
      const written = readFileSync(join(out, 'manifest.json'), 'utf8');
      assert.equal(line.manifest, sha256(written), name);
      assert.equal(line.part, index, name);
      const manifest = parseCiRecord(written, 'ci-verify-run');
      assert.equal(manifest.schemaVersion, 2);
      assert.equal(manifest.complete, expected === 'ran', name);
      assert.equal(manifest.green, null, name);
      assert.equal(manifest.part.index, index, name);
      assert.equal(manifest.run.attempt, attempt, name);
      assert.deepEqual(
        manifest.steps.flatMap((row) => row.files.map((file) => file.path)).sort(),
        expected === 'ran' ? (index === 1 ? ['a', 'b'] : ['c', 'd']) : [],
        name,
      );
    }
    if (expected === 'ran' && change.plan !== 'team') assert.ok(!job.stored, name);
    if (change.plan === 'team' && expected === 'ran') {
      assert.equal(job.stored?.approval.binding.basePlan, plan.executionPlan, name);
      assert.equal(job.stored?.approval.schemaVersion, 3);
      assert.deepEqual(job.stored?.approval.approver, actor);
      assert.deepEqual(job.stored?.approval.growth.approver, actor);
    }
    assert.equal(starts, expected === 'ran' ? 1 : 0, name);
    assert.deepEqual(
      labels(job.submitted),
      change.plan === 'chunked'
        ? ordered([...first, 'c', 'd'])
        : ['ran', 'dirty_tree', 'unbound_obligations'].includes(expected)
          ? all
          : [],
      name,
    );
    assert.deepEqual(
      job.writes,
      dispatched.flatMap(() => ['dispatch', 'step-record']),
      name,
    );
  }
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

test('the suite bin directory stands alone when PATH is absent or empty', () => {
  const part = {
    ...matrix().plan.parts[0]!,
    ...partRules.tools(['scripts/test/checked-gh.test.ts']),
  };
  const bin = join('home', '.temrax', 'suite', 'bin');
  assert.equal(suiteEnvironment('home', {}, [part])['PATH'], bin);
  assert.equal(suiteEnvironment('home', { PATH: '' }, [part])['PATH'], bin);
  assert.equal(
    suiteEnvironment('home', { PATH: 'tools' }, [part])['PATH'],
    bin + delimiter + 'tools',
  );
});

test('V checks its matrix entry and installed tools against the bound profile', () => {
  const { plan, digest } = matrix();
  const tools = partRules.tools([
    'packages/cli/test/stack-adapter.test.ts',
    'scripts/test/pinned-review.test.ts',
    'packages/core/test/packed.test.ts',
    'packages/bench/test/resources-docker.test.ts',
  ]);
  assert.deepEqual(
    tools.tools.map((tool) => tool.name),
    ['postgres', 'pytest', 'python'],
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

test('scheduleParts budgets fixed steps onto part 1 only when fixed obligations are present', async (t) => {
  const root = temporaryFolder(t, 'schedule-fixed');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: root, encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  const files = Array.from(
    { length: 120 },
    (_, i) => `test/f${String(i).padStart(3, '0')}.test.mjs`,
  );
  mkdirSync(join(root, 'scripts/ci'), { recursive: true });
  writeFileSync(
    join(root, 'scripts/ci/linux-times.json'),
    JSON.stringify(Object.fromEntries(files.map((file) => [file, 10_000]))),
  );
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');

  const bigNode = testStep('a', {
    runner: 'node',
    testKind: 'node',
    members: files,
    outputs: [output],
    command: nodeTestCommand(files, output),
  });
  const plan = basePlan({
    ...common,
    base,
    groups: [{ group: 'suite', steps: [...fixed, bigNode] }],
  });
  const testOnlyId = plan.steps.find((step) => step.class === 'test')!.id;
  const allIds = plan.steps.map((step) => step.id);
  const target = { repository: root, git: gitPath() };

  const withFixed = await scheduleParts(target, plan, allIds);
  const withoutFixed = await scheduleParts(target, plan, [testOnlyId]);

  const part1CountWith = withFixed.execution.steps.find((s) => s.label === 'node-part-1')!.members
    .length;
  const part2CountWith = withFixed.execution.steps.find((s) => s.label === 'node-part-2')!.members
    .length;
  const part1CountWithout = withoutFixed.execution.steps.find((s) => s.label === 'node-part-1')!
    .members.length;
  const part2CountWithout = withoutFixed.execution.steps.find((s) => s.label === 'node-part-2')!
    .members.length;

  assert.ok(
    part1CountWith < part2CountWith,
    `with fixed: p1=${part1CountWith}, p2=${part2CountWith}`,
  );
  assert.equal(withFixed.slowestMs, 60_000);
  assert.equal(part1CountWithout, part2CountWithout);
  assert.equal(withoutFixed.slowestMs, 50_000);
});

function queueTest(files: readonly string[], label: string) {
  const report = '.temrax/reports/' + label + '.xml';
  return testStep(files[0]!, {
    label,
    runner: 'node',
    testKind: 'node',
    members: files,
    outputs: [report],
    command: nodeTestCommand(files, report),
  });
}

test('a split keeps a shared step in both groups and cannot fill a gap with a duplicate', () => {
  const first = queueTest(['a', 'c'], 'node-1');
  const last = queueTest(['b', 'd'], 'node-2');
  const plan = basePlan({
    ...common,
    groups: [
      { group: 'first', steps: [first] },
      { group: 'both', steps: [first, last] },
    ],
  });
  const obligations = plan.steps.map((step) => step.id);
  const divide = (lists: string[][]) => executionParts(plan, obligations, lists, partRules);
  const divided = divide(split)!;
  for (const group of divided.execution.groups) {
    const steps = divided.execution.steps.filter((step) => group.steps.includes(step.id));
    assert.deepEqual(
      ordered(steps.flatMap((step) => step.members)),
      group.group === 'first' ? ['a', 'c'] : ['a', 'b', 'c', 'd'],
    );
  }
  assert.equal(
    divide([
      ['a', 'b'],
      ['b', 'd'],
    ]),
    null,
  );
  assert.equal(
    divide([
      ['a', 'b'],
      ['c', 'e'],
    ]),
    null,
  );
  assert.equal(divide([['a', 'b'], ['c']]), null);
});

for (const count of [1_001, 1_000]) {
  test(`the queue shares ${count} Node files without losing a step`, async (t) => {
    const root = temporaryFolder(t, 'large-suite');
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
        { cwd: root, encoding: 'utf8' },
      ).trim();
    const files = Array.from(
      { length: count },
      (_, i) => 'test/f' + String(i).padStart(4, '0') + '.test.mjs',
    );
    git('init', '-q', '-b', 'main');
    mkdirSync(join(root, 'scripts/ci'), { recursive: true });
    writeFileSync(
      join(root, 'scripts/ci/linux-times.json'),
      JSON.stringify(Object.fromEntries(files.map((file) => [file, 10_000]))),
    );
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    const suite =
      count === 1_000
        ? [queueTest(files, 'node')]
        : [queueTest(files.slice(0, 1_000), 'node-1'), queueTest(files.slice(1_000), 'node-2')];
    const plan = basePlan({
      ...common,
      base: git('rev-parse', 'HEAD'),
      groups: [
        { group: 'fixed', steps: fixed },
        { group: 'node', steps: suite },
      ],
    });
    const before = recordDigest(plan);
    const obligations = plan.steps.map((step) => step.id);
    const { execution, parts } = await scheduleParts(
      { repository: root, git: gitPath() },
      plan,
      obligations,
    );
    assert.equal(parts.length, 8);
    assert.equal(recordDigest(plan), before);
    assert.deepEqual(
      ordered(parts.flatMap((part) => part.obligations)),
      execution.steps.map((s) => s.id),
    );
    const checks = plan.steps.filter((s) => s.fixed);
    assert.deepEqual(
      execution.steps.filter((s) => s.fixed),
      checks,
    );
    for (const check of checks) assert.ok(parts[0]!.obligations.includes(check.id));
    const tests = execution.steps.filter((s) => s.class === 'test');
    assert.deepEqual(ordered(tests.flatMap((s) => s.members)), files);
    assert.deepEqual(
      execution.groups.find((g) => g.group === 'node')!.steps,
      tests.map((s) => s.id),
    );
    assert.equal(new Set(tests.flatMap((s) => s.outputs)).size, tests.length);
    const runner = nodeRunner({ root });
    for (const step of tests) {
      assert.equal(runner.qualify(step).outcome, 'qualified');
      assert.ok(step.command.args.length <= 1_024);
    }
    const manifest = {
      ...matrix().plan,
      binding: { ...binding, basePlan: before },
      executionPlan: recordDigest(execution),
      obligations,
      parts,
    };
    assert.ok(matchesParts(manifest, plan, execution, partRules));
    assert.equal(
      matchesParts({ ...manifest, parts: parts.slice(1) }, plan, execution, partRules),
      false,
    );
  });
}
