// The plan and the gate of ci.yml: which jobs a run owes, and when `ci-gate` is green. The GitHub
// answers are invented; no network, no Git. The workflow itself: ci-workflow.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OBLIGATIONS,
  judge,
  linuxPartsOf,
  readContract,
  testMatrixOutput,
  windowsMatrixOutput,
  windowsPartsOutput,
  type Contract,
  type Obligation,
} from '../ci/gate.ts';
import {
  PlanRefused,
  admit,
  outputLines,
  plan,
  queueProblem,
  type PlanInput,
  type PlanSources,
} from '../ci/plan.ts';
import type { RepositoryTree } from '../ci/select.ts';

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

/** An invented tree: a glossary with its contract test, and a package. */
const TREE: RepositoryTree = {
  files: [
    'docs/glossary.md',
    'test/glossary.test.mjs',
    'packages/router/test/own-view.test.ts',
    'packages/toy/src/toy.ts',
    'packages/toy/test/toy.test.ts',
  ],
  read: (path) => (path === 'test/glossary.test.mjs' ? "readFileSync('../docs/glossary.md')" : ''),
};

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
    /** The change set; undefined (unreadable) gives the full set. */
    changes?: readonly string[];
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
    changedPaths: async (base, head) => {
      asked.push(`changes ${base.slice(0, 1)}..${head.slice(0, 1)}`);
      return options.changes;
    },
    tree: () => TREE,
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
    // GitHub leaves an output with an empty value out of the needs context.
    for (const line of outputLines(contract)) {
      const at = line.indexOf('=');
      if (at < line.length - 1) outputs[line.slice(0, at)] = line.slice(at + 1);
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

test('plan: a merge group with an unreadable change set owes the full set and asks no API', async () => {
  for (const modeSetting of ['', 'legacy', 'queue', 'unknown']) {
    const seen = sources();
    const contract = await plan({ ...mergeGroupEvent(), modeSetting }, seen);
    assert.deepEqual(requiredJobs(contract), [...OBLIGATIONS]);
    assert.equal(contract.mode, null);
    assert.equal(contract.admission, null);
    assert.equal(contract.linuxTests, null);
    assert.deepEqual(seen.asked, ['changes c..a']);
  }
});

test('plan: a merge group owes what its change set selects, from the group base to its head', async () => {
  const text = await plan(mergeGroupEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.deepEqual(requiredJobs(text), ['static', 'secrets', 'test-part']);
  assert.deepEqual(text.linuxTests, [
    'packages/router/test/own-view.test.ts',
    'test/glossary.test.mjs',
  ]);
  assert.match(text.reasons.join('\n'), /docs\/glossary\.md/);
  const product = await plan(mergeGroupEvent(), sources({ changes: ['packages/toy/src/toy.ts'] }));
  assert.deepEqual(
    requiredJobs(product),
    OBLIGATIONS.filter((name) => name !== 'resources-docker'),
  );
  assert.equal(product.linuxTests, null);
  const empty = await plan(mergeGroupEvent(), sources({ changes: [] }));
  assert.deepEqual(requiredJobs(empty), [...OBLIGATIONS]);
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

test('plan: legacy mode plans a ready pull request from its change set and reads no rules', async () => {
  for (const modeSetting of ['', 'legacy']) {
    const seen = sources();
    const contract = await plan(pullRequestEvent({ modeSetting }), seen);
    assert.equal(contract.mode, 'legacy');
    assert.equal(contract.admission, null);
    assert.deepEqual(requiredJobs(contract), [...OBLIGATIONS]);
    assert.deepEqual(seen.asked, ['changes c..a']);
  }
  const text = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.deepEqual(requiredJobs(text), ['static', 'secrets', 'test-part']);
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
  const contract = await plan(pullRequestEvent({ modeSetting: 'queue' }), sources());
  const verdict = gate(needsOf(contract, { 'windows-proof': 'success' }), 'pull_request');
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
  // A plan that leaves out the preflight on a merge group contradicts the event, even with
  // matching job outputs.
  for (const name of ['static', 'secrets'] as const) {
    const narrowed: Contract = { ...contract, jobs: { ...contract.jobs, [name]: false } };
    const verdict = gate(needsOf(narrowed), 'merge_group');
    assert.equal(verdict.passed, false);
    assert.match(verdict.problems.join('\n'), new RegExp(`leaves out ${name}`));
  }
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

test('gate: a selected run is green only when its Linux tests and matrix match the contract', async () => {
  const contract = await plan(mergeGroupEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.deepEqual(gate(needsOf(contract), 'merge_group').problems, []);
  assert.deepEqual(JSON.parse(testMatrixOutput(contract)), {
    line: ['24.12', '26'],
    part: [1],
    parts: [1],
  });
  for (const output of ['test-files', 'test-matrix']) {
    const needs = needsOf(contract);
    (needs.plan as { outputs: Record<string, string> }).outputs[output] = '';
    assert.equal(gate(needs, 'merge_group').passed, false, output);
  }
  // A skipped Windows run is green for a text change; running it anyway is red.
  assert.equal(
    gate(needsOf(contract, { 'windows-test-part': 'success' }), 'merge_group').passed,
    false,
  );
  assert.equal(gate(needsOf(contract, { 'test-part': 'skipped' }), 'merge_group').passed, false);
});

test('gate: Linux tests must be a sorted list of test files, and only with test-part', async () => {
  const contract = await plan(mergeGroupEvent(), sources({ changes: ['docs/glossary.md'] }));
  for (const linuxTests of [
    [],
    ['test/b.test.mjs', 'test/a.test.mjs'],
    ['test/a.test.mjs', 'test/a.test.mjs'],
    ['../outside.test.mjs'],
    ['test/../x.test.mjs'],
    ['docs/glossary.md'],
    ['test/a b.test.mjs'],
    [7],
    'test/a.test.mjs',
  ])
    assert.match(
      readContract(JSON.stringify({ ...contract, linuxTests })) as string,
      /Linux tests/,
      JSON.stringify(linuxTests),
    );
  const withoutPart = { ...contract, jobs: { ...contract.jobs, 'test-part': false } };
  assert.match(
    gate(needsOf(withoutPart), 'merge_group').problems.join('\n'),
    /names Linux tests but does not require test-part/,
  );
  assert.equal(linuxPartsOf(null), 3);
  assert.equal(linuxPartsOf(['test/a.test.mjs']), 1);
  assert.equal(linuxPartsOf(Array.from({ length: 16 }, (_, at) => `test/${at}.test.mjs`)), 2);
  assert.equal(linuxPartsOf(Array.from({ length: 99 }, (_, at) => `test/${at}.test.mjs`)), 3);
});

test('plan: a run that owes Windows gives every package test file to exactly one part', async () => {
  const product = await plan(mergeGroupEvent(), sources({ changes: ['packages/toy/src/toy.ts'] }));
  const packageTests = ['packages/router/test/own-view.test.ts', 'packages/toy/test/toy.test.ts'];
  assert.deepEqual(product.windowsParts, [packageTests]);
  assert.deepEqual(JSON.parse(windowsMatrixOutput(product)), { part: [1], parts: [1] });
  assert.equal(windowsPartsOutput(product), JSON.stringify([packageTests]));
  const text = await plan(mergeGroupEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.equal(text.windowsParts, null);
  assert.equal(windowsPartsOutput(text), '');
  const queue = await plan(pullRequestEvent({ modeSetting: 'queue' }), sources());
  assert.equal(queue.windowsParts, null);
});

test('gate: Windows parts must match the plan outputs, exist exactly with the job, and be disjoint', async () => {
  const contract = await plan(mergeGroupEvent(), sources({ changes: ['packages/toy/src/toy.ts'] }));
  assert.deepEqual(gate(needsOf(contract), 'merge_group').problems, []);
  for (const output of ['windows-parts', 'windows-matrix']) {
    const needs = needsOf(contract);
    (needs.plan as { outputs: Record<string, string> }).outputs[output] = '[]';
    assert.equal(gate(needs, 'merge_group').passed, false, output);
  }
  assert.match(
    gate(needsOf({ ...contract, windowsParts: null }), 'merge_group').problems.join('\n'),
    /Windows parts exactly when it requires windows-test-part/,
  );
  const toy = 'packages/toy/test/toy.test.ts';
  for (const windowsParts of [
    [],
    [[]],
    [[toy], [toy]],
    [[toy, 'packages/toy/test/b.test.ts']],
    [['scripts/test/x.test.ts']],
    Array.from({ length: 9 }, (_, at) => [`packages/toy/test/${at}.test.ts`]),
    'packages/toy/test/toy.test.ts',
  ])
    assert.match(
      readContract(JSON.stringify({ ...contract, windowsParts })) as string,
      /Windows parts/,
      JSON.stringify(windowsParts),
    );
});
