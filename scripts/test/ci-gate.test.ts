// The plan and the gate of ci.yml: which jobs a run owes, and when `ci-gate` is green. The GitHub
// answers and the change lists are invented; no network, no Git.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { OBLIGATIONS, judge, readContract, type Contract, type Obligation } from '../ci/gate.ts';
import {
  PlanRefused,
  admit,
  outputLines,
  plan,
  queueProblem,
  type PlanInput,
  type PlanSources,
} from '../ci/plan.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

const QUEUE_RULES = [
  { type: 'pull_request', parameters: {} },
  { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } },
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'ci-gate', integration_id: 15368 }] },
  },
];

const LEGACY_RULES = [
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'static' }, { context: 'test (26)' }] },
  },
];

function sources(
  options: {
    rules?: unknown;
    pullRequest?: unknown;
    paths?: string[] | 'error';
  } = {},
): PlanSources & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    rulesOfMain: async () => {
      asked.push('rules');
      return options.rules ?? QUEUE_RULES;
    },
    pullRequest: async (number) => {
      asked.push(`pull ${number}`);
      return (
        options.pullRequest ?? {
          number: 7,
          state: 'open',
          draft: false,
          head: { sha: HEAD },
          base: { ref: 'main' },
        }
      );
    },
    changedPaths: (base, head) => {
      asked.push(`diff ${base.slice(0, 1)}..${head.slice(0, 1)}`);
      if (options.paths === 'error') throw new Error('no history');
      return options.paths ?? ['docs/guide.md'];
    },
  };
}

function pullRequestEvent(overrides: Record<string, unknown> = {}): PlanInput {
  return {
    eventName: 'pull_request',
    sha: SHA,
    modeSetting: '',
    event: {
      pull_request: {
        number: 7,
        draft: false,
        head: { sha: HEAD },
        base: { sha: BASE, ref: 'main' },
      },
    },
    ...overrides,
  };
}

function mergeGroupEvent(group: Record<string, unknown> = {}): PlanInput {
  return {
    eventName: 'merge_group',
    sha: SHA,
    modeSetting: 'queue',
    event: {
      merge_group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main', ...group },
    },
  };
}

function pushEvent(modeSetting: string): PlanInput {
  return {
    eventName: 'push',
    sha: SHA,
    modeSetting,
    event: { ref: 'refs/heads/main', after: SHA },
  };
}

function requiredJobs(contract: Contract): Obligation[] {
  return OBLIGATIONS.filter((name) => contract.jobs[name]);
}

/** The `needs` context of the gate job as GitHub would give it. */
function needsOf(
  contract: Contract | null,
  results: Partial<Record<Obligation, string>> = {},
  plan: Record<string, unknown> = {},
): Record<string, unknown> {
  const outputs: Record<string, string> = {};
  if (contract !== null)
    for (const line of outputLines(contract)) {
      const at = line.indexOf('=');
      outputs[line.slice(0, at)] = line.slice(at + 1);
    }
  const needs: Record<string, unknown> = { plan: { result: 'success', outputs, ...plan } };
  for (const name of OBLIGATIONS)
    needs[name] = {
      result: results[name] ?? (contract?.jobs[name] ? 'success' : 'skipped'),
      outputs: {},
    };
  return needs;
}

function gate(needs: Record<string, unknown>, event: string, sha = SHA) {
  return judge(JSON.stringify(needs), event, sha);
}

// ---- Plan ----------------------------------------------------------------------------------

test('plan: a merge group owes the full set; release-dry-run follows the change list', async () => {
  const docs = sources({ paths: ['docs/guide.md'] });
  const contract = await plan(mergeGroupEvent(), docs);
  assert.deepEqual(
    requiredJobs(contract),
    OBLIGATIONS.filter((name) => name !== 'release-dry-run'),
  );
  assert.equal(contract.mode, null);
  assert.deepEqual(
    docs.asked,
    ['diff c..a'],
    'the group base against the group head; no mode read',
  );
  const code = await plan(
    mergeGroupEvent(),
    sources({ paths: ['docs/guide.md', 'packages/core/src/a.ts'] }),
  );
  assert.deepEqual(requiredJobs(code), [...OBLIGATIONS]);
});

test('plan: a deleted or renamed path, an empty or unreadable change list never narrows the plan', async () => {
  // The change list comes without rename detection: a rename is a delete and an add.
  for (const paths of [
    ['packages/core/src/gone.ts'],
    ['docs/a.md', 'packages/x/test/a.test.ts'],
    [],
    'error',
  ] as const) {
    const contract = await plan(
      mergeGroupEvent(),
      sources({ paths: paths === 'error' ? 'error' : [...paths] }),
    );
    assert.equal(contract.jobs['release-dry-run'], true, String(paths));
    assert.deepEqual(requiredJobs(contract), [...OBLIGATIONS]);
  }
});

test('plan: a merge group for another branch or another commit is refused', async () => {
  await assert.rejects(
    plan(mergeGroupEvent({ base_ref: 'refs/heads/other' }), sources()),
    PlanRefused,
  );
  await assert.rejects(plan(mergeGroupEvent({ head_sha: HEAD }), sources()), PlanRefused);
  await assert.rejects(plan(mergeGroupEvent({ base_sha: 'short' }), sources()), PlanRefused);
  await assert.rejects(plan({ ...mergeGroupEvent(), event: {} }, sources()), PlanRefused);
});

test('plan: legacy mode runs a ready pull request in full and reads no rules', async () => {
  for (const modeSetting of ['', 'legacy']) {
    const seen = sources({ paths: ['packages/router/test/support/x.ts'] });
    const contract = await plan(pullRequestEvent({ modeSetting }), seen);
    assert.equal(contract.mode, 'legacy');
    assert.equal(contract.admission, null);
    assert.deepEqual(requiredJobs(contract), [...OBLIGATIONS]);
    assert.deepEqual(seen.asked, ['diff c..b'], 'the pull request base against its head');
  }
});

test('plan: queue mode with proof does admission only on a pull request', async () => {
  const seen = sources();
  const contract = await plan(pullRequestEvent({ modeSetting: 'queue' }), seen);
  assert.equal(contract.mode, 'queue');
  assert.deepEqual(contract.admission?.admitted, true);
  assert.deepEqual(requiredJobs(contract), []);
  assert.deepEqual(seen.asked, ['rules', 'pull 7']);
});

test('plan: queue mode without a proven queue ruleset is a contradiction, and nothing is skipped', async () => {
  const unproven: unknown[] = [
    LEGACY_RULES,
    QUEUE_RULES.filter((rule) => rule.type !== 'merge_queue'),
    [...QUEUE_RULES, ...LEGACY_RULES],
    QUEUE_RULES.filter((rule) => rule.type !== 'required_status_checks'),
    [...QUEUE_RULES, { type: 'required_status_checks', parameters: {} }],
    [...QUEUE_RULES, { parameters: {} }],
    Array.from({ length: 100 }, () => QUEUE_RULES[1]),
    { rules: QUEUE_RULES },
  ];
  for (const rules of unproven) {
    assert.notEqual(queueProblem(rules), undefined);
    await assert.rejects(
      plan(pullRequestEvent({ modeSetting: 'queue' }), sources({ rules })),
      PlanRefused,
    );
    await assert.rejects(plan(pushEvent('queue'), sources({ rules })), PlanRefused);
  }
  assert.equal(queueProblem(QUEUE_RULES), undefined);
  await assert.rejects(plan(pullRequestEvent({ modeSetting: 'Queue' }), sources()), /CI_MODE/);
});

test('admission: only an open, ready pull request into main at the head of the run', () => {
  const event = { number: 7, headSha: HEAD, baseSha: BASE };
  const current = {
    number: 7,
    state: 'open',
    draft: false,
    head: { sha: HEAD },
    base: { ref: 'main' },
  };
  assert.equal(admit(current, event).admitted, true);
  for (const answer of [
    { ...current, head: { sha: SHA } },
    { ...current, draft: true },
    { ...current, state: 'closed' },
    { ...current, base: { ref: 'release' } },
    { ...current, number: 8 },
    { ...current, draft: undefined },
    null,
  ])
    assert.equal(admit(answer, event).admitted, false, JSON.stringify(answer));
});

test('plan: a push to main runs in full in legacy mode and nothing in queue mode', async () => {
  const legacy = await plan(pushEvent(''), sources());
  assert.deepEqual(requiredJobs(legacy), [...OBLIGATIONS]);
  assert.equal(legacy.treeCheck, true);
  const queue = await plan(pushEvent('queue'), sources());
  assert.deepEqual(requiredJobs(queue), []);
  assert.equal(queue.treeCheck, false);
  await assert.rejects(
    plan({ ...pushEvent(''), event: { ref: 'refs/heads/x', after: SHA } }, sources()),
    PlanRefused,
  );
});

test('plan: drafts, unknown events and short commits are refused', async () => {
  const draft = pullRequestEvent();
  (draft.event as { pull_request: { draft: boolean } }).pull_request.draft = true;
  await assert.rejects(plan(draft, sources()), PlanRefused);
  await assert.rejects(
    plan({ ...pullRequestEvent(), eventName: 'workflow_dispatch' }, sources()),
    PlanRefused,
  );
  await assert.rejects(plan({ ...mergeGroupEvent(), sha: 'abc' }, sources()), PlanRefused);
});

// ---- Gate ----------------------------------------------------------------------------------

test('gate: every planned obligation succeeded, the rest skipped: green', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  const verdict = gate(needsOf(contract), 'merge_group');
  assert.deepEqual(verdict.problems, []);
  assert.equal(verdict.passed, true);
  assert.match(verdict.meaning, /merge group/);
});

test('gate: a failed, cancelled or skipped required job is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  for (const result of ['failure', 'cancelled', 'skipped'])
    for (const name of requiredJobs(contract)) {
      const verdict = gate(needsOf(contract, { [name]: result }), 'merge_group');
      assert.equal(verdict.passed, false, `${name} ${result}`);
      assert.ok(verdict.problems.includes(`required job ${name} is ${result}`));
    }
});

test('gate: a job that ran though the plan did not require it is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  const verdict = gate(needsOf(contract, { 'release-dry-run': 'success' }), 'merge_group');
  assert.equal(verdict.passed, false);
});

test('gate: a failed, cancelled or silent planner is red', async () => {
  for (const result of ['failure', 'cancelled', 'skipped'])
    assert.equal(gate(needsOf(null, {}, { result }), 'merge_group').passed, false, result);
  assert.match(gate(needsOf(null), 'merge_group').problems[0] ?? '', /no contract/);
});

test('gate: a plan for another commit or event is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  assert.equal(gate(needsOf(contract), 'merge_group', HEAD).passed, false);
  assert.equal(gate(needsOf(contract), 'pull_request').passed, false);
  const push = await plan(pushEvent(''), sources());
  assert.equal(gate(needsOf(push), 'push').passed, false, 'the gate does not decide pushes');
});

test('gate: an unknown or missing obligation, or one below the event minimum, is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  const unknown = { ...contract, jobs: { ...contract.jobs, 'lint-extra': true } };
  assert.match(readContract(JSON.stringify(unknown)) as string, /unknown obligation: lint-extra/);
  const missing = { ...contract, jobs: { ...contract.jobs } } as Record<string, unknown>;
  delete (missing.jobs as Record<string, unknown>)['windows-proof'];
  assert.match(
    readContract(JSON.stringify(missing)) as string,
    /misses the obligation windows-proof/,
  );
  // A plan that leaves out Windows on a merge group contradicts the event, even with matching jobs.
  const narrowed: Contract = {
    ...contract,
    jobs: { ...contract.jobs, 'windows-test-part': false },
  };
  const verdict = gate(needsOf(narrowed), 'merge_group');
  assert.equal(verdict.passed, false);
  assert.match(verdict.problems.join('\n'), /leaves out windows-test-part/);
  // A plan whose job outputs disagree with its contract is red.
  const needs = needsOf(contract);
  (needs.plan as { outputs: Record<string, string> }).outputs['windows-proof'] = 'false';
  needs['windows-proof'] = { result: 'skipped' };
  assert.equal(gate(needs, 'merge_group').passed, false);
});

test('gate: a job it does not know, or a missing one, is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  assert.equal(
    gate({ ...needsOf(contract), extra: { result: 'success' } }, 'merge_group').passed,
    false,
  );
  const without = needsOf(contract);
  delete without['windows-proof'];
  assert.equal(gate(without, 'merge_group').passed, false);
  assert.equal(judge('not json', 'merge_group', SHA).passed, false);
});

test('gate: a pull request in queue mode is green on admission only, and says so', async () => {
  const contract = await plan(pullRequestEvent({ modeSetting: 'queue' }), sources());
  const verdict = gate(needsOf(contract), 'pull_request');
  assert.equal(verdict.passed, true);
  assert.match(verdict.meaning, /admission/);
  assert.match(verdict.meaning, /no suite ran/);
  const refused = await plan(
    pullRequestEvent({ modeSetting: 'queue' }),
    sources({
      pullRequest: {
        number: 7,
        state: 'open',
        draft: false,
        head: { sha: SHA },
        base: { ref: 'main' },
      },
    }),
  );
  assert.equal(gate(needsOf(refused), 'pull_request').passed, false);
  // Queue mode without an admission, or legacy mode with fewer jobs, contradicts the event.
  assert.equal(gate(needsOf({ ...contract, admission: null }), 'pull_request').passed, false);
  const legacy = await plan(pullRequestEvent(), sources());
  assert.equal(gate(needsOf(legacy), 'pull_request').passed, true);
  assert.equal(
    gate(needsOf({ ...legacy, jobs: { ...legacy.jobs, static: false } }), 'pull_request').passed,
    false,
  );
});

// ---- The workflow --------------------------------------------------------------------------

function jobBlocks(text: string): Map<string, string> {
  const blocks = new Map<string, string>();
  const body = text.slice(text.indexOf('\njobs:\n'));
  const pattern = /^ {2}([a-z][a-z0-9-]*):\n([\s\S]*?)(?=^ {2}[a-z][a-z0-9-]*:\n|(?![\s\S]))/gm;
  for (const match of body.matchAll(pattern)) blocks.set(match[1] ?? '', match[2] ?? '');
  return blocks;
}

test('ci.yml: the gate needs exactly the plan and the obligations, and every obligation follows the plan', () => {
  const ci = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /\n {2}merge_group:\n {4}types: \[checks_requested\]\n/);
  const jobs = jobBlocks(ci);
  const gateJob = jobs.get('ci-gate') ?? '';
  const needs = [
    ...(/ {4}needs:\n((?: {6}- [a-z0-9-]+\n)+)/.exec(gateJob)?.[1] ?? '').matchAll(
      /- ([a-z0-9-]+)/g,
    ),
  ].map((match) => match[1]);
  assert.deepEqual(needs, ['plan', ...OBLIGATIONS]);
  assert.match(gateJob, /if: \$\{\{ always\(\) /);
  assert.match(gateJob, /node scripts\/ci\/gate\.ts/);
  const planJob = jobs.get('plan') ?? '';
  for (const name of [...OBLIGATIONS, 'tree-check', 'contract', 'mode'])
    assert.ok(planJob.includes(`      ${name}: \${{ steps.plan.outputs.${name} }}\n`), name);
  for (const name of OBLIGATIONS) {
    const job = jobs.get(name);
    assert.ok(job !== undefined, `job ${name} exists`);
    assert.ok(job.includes(`needs.plan.outputs.${name} != 'false'`), `${name} follows the plan`);
    if (name !== 'static' && name !== 'secrets')
      assert.ok(
        job.includes("needs.static.result == 'success' && needs.secrets.result == 'success'"),
        `${name} waits for the preflight`,
      );
  }
});

test('main-audit.yml scans the whole history with the gitleaks pin of ci.yml and drops no run', () => {
  const ci = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const audit = readFileSync(path.join(ROOT, '.github/workflows/main-audit.yml'), 'utf8');
  for (const pin of ['GITLEAKS_VERSION', 'GITLEAKS_SHA256']) {
    const value = (text: string) => new RegExp(`\\n {2}${pin}: (\\S+)\\n`).exec(text)?.[1];
    assert.ok(value(audit) !== undefined && value(audit) === value(ci), pin);
  }
  assert.doesNotMatch(audit, /^ *concurrency:/m);
  assert.match(audit, /fetch-depth: 0/);
  assert.match(audit, /scan-history HEAD/);
  assert.match(audit, /gitleaks" git --redact/);
});
