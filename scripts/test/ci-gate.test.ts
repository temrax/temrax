// The plan and the gate of ci.yml: which jobs a run owes, and when `ci-gate` is green. The GitHub
// answers are invented; no network, no Git. The workflow itself: ci-workflow.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OBLIGATIONS,
  judge,
  readContract,
  needsGitleaks,
  testGitleaksOutput,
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
  type PlanInput,
  type PlanSources,
} from '../ci/plan.ts';
import { queueProblem } from '../ci/queue-rules.ts';
import type { RepositoryTree } from '../ci/select.ts';
import { linuxArguments } from '../ci/linux-part.ts';
import { MAX_PARTS, UNKNOWN_MS } from '../ci/test-parts.ts';

const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const REPOSITORY_ID = 1101;
const AUDIT = { repositoryId: REPOSITORY_ID, stage: 'observing' } as const;

const WINDOWS = ['windows-test-part', 'windows-proof'];
const GROUP = OBLIGATIONS.filter((name) => !WINDOWS.includes(name));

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
    'test/workspace-inputs.test.mjs',
    'packages/router/test/own-view.test.ts',
    'packages/toy/src/toy.ts',
    'packages/toy/test/toy.test.ts',
  ],
  read: (path) =>
    path === 'scripts/ci/linux-times.json'
      ? '{"test/glossary.test.mjs":80}'
      : path === 'test/glossary.test.mjs'
        ? "readFileSync('../docs/glossary.md')"
        : path === 'temrax.config.json'
          ? '{"schemaVersion":9,"delivery":{"stages":[]}}'
          : '',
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
    baseConfiguration: () => '{"schemaVersion":1}',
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
    repositoryId: REPOSITORY_ID,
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
    repositoryId: REPOSITORY_ID,
    event: {
      merge_group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main', ...group },
    },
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

test('plan: a broad merge group runs every group job and writes all outputs', async () => {
  for (const changes of [undefined, [], ['mystery.bin'], ['packages/toy/src/toy.ts', 'x/y.z']]) {
    const seen = sources({ ...(changes === undefined ? {} : { changes }) });
    const contract = await plan(mergeGroupEvent(), seen);
    assert.deepEqual(requiredJobs(contract), GROUP, JSON.stringify(changes));
    assert.equal(contract.admission, null);
    assert.equal(contract.linuxTests, null);
    assert.equal(contract.typecheck, true);
    assert.deepEqual(seen.asked, ['changes c..a']);
    // A valid broad plan writes every output, each with an explicit value.
    const names = outputLines(contract).map((line) => line.slice(0, line.indexOf('=')));
    assert.deepEqual(names, [
      'contract',
      ...OBLIGATIONS,
      'test-files',
      'test-matrix',
      'test-gitleaks',
      'windows-parts',
      'windows-matrix',
      'typecheck',
    ]);
    for (const name of OBLIGATIONS)
      assert.ok(outputLines(contract).includes(`${name}=${GROUP.includes(name)}`));
    assert.ok(outputLines(contract).includes('test-gitleaks=true'));
  }
});

test('plan: a merge group owes what its change set selects, from the group base to its head', async () => {
  const text = await plan(mergeGroupEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.deepEqual(requiredJobs(text), ['static', 'secrets', 'test-part']);
  assert.deepEqual(text.linuxTests, [
    'packages/router/test/own-view.test.ts',
    'test/glossary.test.mjs',
    'test/workspace-inputs.test.mjs',
  ]);
  assert.match(text.reasons.join('\n'), /docs\/glossary\.md/);
  const product = await plan(mergeGroupEvent(), sources({ changes: ['packages/toy/src/toy.ts'] }));
  assert.deepEqual(
    requiredJobs(product),
    GROUP.filter((name) => name !== 'resources-docker'),
  );
  assert.equal(product.linuxTests, null);
  const empty = await plan(mergeGroupEvent(), sources({ changes: [] }));
  assert.deepEqual(requiredJobs(empty), GROUP);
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

test('plan: admission selects Windows from the event base to the tested PR merge', async () => {
  const seen = sources({ changes: ['packages/toy/src/toy.ts'] });
  const contract = await plan(pullRequestEvent(), seen);
  assert.deepEqual(contract.admission?.admitted, true);
  assert.deepEqual(requiredJobs(contract), WINDOWS);
  assert.equal(contract.typecheck, false);
  assert.deepEqual(seen.asked, ['rules', 'pull 7', 'changes c..a']);
  const docs = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.deepEqual(requiredJobs(docs), []);
  const unknown = await plan(pullRequestEvent(), sources());
  assert.deepEqual(requiredJobs(unknown), WINDOWS);
  const shortBase = pullRequestEvent();
  (shortBase.event as { pull_request: { base: { sha: string } } }).pull_request.base.sha = 'short';
  await assert.rejects(plan(shortBase, sources()), PlanRefused);
  assert.equal(testGitleaksOutput(contract), 'false');
});

test('plan: without a proven queue ruleset a pull request run is refused, so nothing is admitted', async () => {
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
    assert.notEqual(queueProblem(rules, AUDIT), undefined);
    await assert.rejects(plan(pullRequestEvent(), sources({ rules })), PlanRefused);
  }
  assert.equal(queueProblem(QUEUE_RULES, AUDIT), undefined);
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

test('plan: drafts, unknown events and short commits are refused', async () => {
  const draft = pullRequestEvent();
  (draft.event as { pull_request: { draft: boolean } }).pull_request.draft = true;
  await assert.rejects(plan(draft, sources()), PlanRefused);
  for (const eventName of ['repository_dispatch', 'push'])
    await assert.rejects(plan({ ...pullRequestEvent(), eventName }, sources()), PlanRefused);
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
  const contract = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  const verdict = gate(needsOf(contract, { 'windows-proof': 'success' }), 'pull_request');
  assert.equal(verdict.passed, false);
});

test('gate: a failed, cancelled or silent planner is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(gate(needsOf(null, {}, { result }), 'merge_group').passed, false, result);
    // A plan job that wrote its outputs and failed afterwards is red too.
    const verdict = gate(needsOf(contract, {}, { result }), 'merge_group');
    assert.deepEqual(verdict.problems, [`the planner did not succeed (${result})`]);
  }
  assert.match(gate(needsOf(null), 'merge_group').problems[0] ?? '', /no contract/);
});

test('gate: a plan for another commit or event is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  assert.equal(gate(needsOf(contract), 'merge_group', HEAD).passed, false);
  assert.equal(gate(needsOf(contract), 'pull_request').passed, false);
  assert.match(
    readContract(JSON.stringify({ ...contract, event: 'push' })) as string,
    /unknown event/,
    'the gate does not decide pushes',
  );
  for (const old of [
    { ...contract, version: 4 },
    { ...contract, mode: null },
  ])
    assert.equal(typeof readContract(JSON.stringify(old)), 'string', 'an older contract is red');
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
    const narrowed: Contract = {
      ...contract,
      typecheck: name === 'static' ? false : contract.typecheck,
      jobs: { ...contract.jobs, [name]: false },
    };
    const verdict = gate(needsOf(narrowed), 'merge_group');
    assert.equal(verdict.passed, false);
    assert.match(verdict.problems.join('\n'), new RegExp(`leaves out ${name}`));
  }
  // A plan whose job outputs disagree with its contract is red.
  const needs = needsOf(contract);
  (needs.plan as { outputs: Record<string, string> }).outputs['windows-proof'] = 'true';
  needs['windows-proof'] = { result: 'success' };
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

test('gate: selected Windows checks are required for admission', async () => {
  const contract = await plan(pullRequestEvent(), sources());
  const verdict = gate(needsOf(contract), 'pull_request');
  assert.equal(verdict.passed, true);
  assert.match(verdict.meaning, /admission/);
  for (const job of WINDOWS)
    for (const result of ['failure', 'cancelled', 'skipped']) {
      assert.equal(gate(needsOf(contract, { [job]: result }), 'pull_request').passed, false);
    }
  const refused = await plan(
    pullRequestEvent(),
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
  assert.deepEqual(requiredJobs(refused), []);
  // A pull request plan cannot claim group jobs.
  assert.equal(gate(needsOf({ ...contract, admission: null }), 'pull_request').passed, false);
  const withJob = { ...contract, jobs: { ...contract.jobs, static: true } };
  assert.match(gate(needsOf(withJob), 'pull_request').problems.join('\n'), /only selected Windows/);
  // Neither Windows job can move back to a group.
  const group = await plan(mergeGroupEvent(), sources());
  for (const job of WINDOWS) {
    const bad = {
      ...group,
      jobs: { ...group.jobs, [job]: true },
      windowsParts: job === 'windows-test-part' ? contract.windowsParts : null,
    };
    assert.equal(gate(needsOf(bad), 'merge_group').passed, false);
  }
  assert.equal(
    gate(needsOf({ ...group, admission: { admitted: true, reason: 'x' } }), 'merge_group').passed,
    false,
  );
});

test('plan and gate: Markdown alone skips the type check; anything else keeps it, and the outputs must agree', async () => {
  const prose = await plan(
    mergeGroupEvent(),
    sources({ changes: ['docs/glossary.md', 'packages/toy/README.md'] }),
  );
  assert.equal(prose.typecheck, false);
  assert.ok(prose.jobs.static, 'static still checks the format');
  assert.deepEqual(gate(needsOf(prose), 'merge_group').problems, []);
  for (const changes of [
    ['docs/glossary.md', '.github/settings.json'],
    ['docs/glossary.md', 'docs/data.json'],
    ['scripts/ci/notes.md'],
    ['packages/toy/src/toy.ts'],
  ]) {
    const contract = await plan(mergeGroupEvent(), sources({ changes }));
    assert.equal(contract.typecheck, true, JSON.stringify(changes));
  }
  for (const output of ['typecheck', 'test-gitleaks']) {
    const needs = needsOf(prose);
    const outputs = (needs.plan as { outputs: Record<string, string> }).outputs;
    outputs[output] = outputs[output] === 'true' ? 'false' : 'true';
    assert.equal(gate(needs, 'merge_group').passed, false, output);
  }
  const checked = await plan(mergeGroupEvent(), sources({ changes: ['docs/data.json'] }));
  const needs = needsOf(checked);
  (needs.plan as { outputs: Record<string, string> }).outputs.typecheck = 'false';
  assert.equal(gate(needs, 'merge_group').passed, false, 'a dropped type check is red');
  assert.match(
    gate(
      needsOf({ ...prose, typecheck: true, jobs: { ...prose.jobs, static: false } }),
      'merge_group',
    ).problems.join('\n'),
    /type check but does not require static/,
  );
});

test('gate: gitleaks is installed exactly for the whole suite or a selected test that needs it', async () => {
  const text = await plan(mergeGroupEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.equal(testGitleaksOutput(text), 'false');
  for (const linuxTests of [
    ['.githooks/test/hooks.test.ts'],
    ['scripts/test/bootstrap-hooks.test.ts'],
    ['scripts/test/checked-gh.test.ts'],
  ])
    assert.equal(testGitleaksOutput({ ...text, linuxTests }), 'true', linuxTests[0]);
  assert.equal(testGitleaksOutput({ ...text, linuxTests: null }), 'true');
  assert.equal(
    testGitleaksOutput({ ...text, linuxTests: null, jobs: { ...text.jobs, 'test-part': false } }),
    'false',
  );
  assert.equal(needsGitleaks('scripts/test/checked-gh.test.ts.bak'), false);
  assert.equal(needsGitleaks('x/.githooks/test/a.test.ts'), false);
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
});

// Comparing a sorted list (with repetitions) to the inventory catches both omissions and overlap.
function assertPartition(parts: readonly (readonly string[])[], expected: readonly string[]) {
  assert.deepEqual(parts.flat().sort(), [...expected].sort());
}

test('Linux: both lines cover the whole checkout or just the selection, once per file', async () => {
  const suite = [
    '.githooks/test/hook.test.ts',
    'packages/router/test/own-view.test.ts',
    'packages/toy/test/toy.test.ts',
    'scripts/test/sub/ci.test.ts',
    'test/glossary.test.mjs',
    'test/workspace-inputs.test.mjs',
  ];
  const tree = {
    files: [...suite, 'docs/glossary.md', 'test/sub/extra.test.mjs'],
    read: TREE.read,
  };
  for (const changes of [[], ['docs/glossary.md']]) {
    const contract = await plan(mergeGroupEvent(), { ...sources({ changes }), tree: () => tree });
    const expected = changes.length ? [suite[1]!, suite[4]!, suite[5]!] : suite;
    const matrix = JSON.parse(testMatrixOutput(contract));
    assert.deepEqual(matrix.line, ['24.12', '26']);
    assert.ok(contract.linuxParts);
    const parts = matrix.part.map((n: number) =>
      linuxArguments(contract, n, matrix.parts[0], suite),
    );
    assertPartition(parts, expected);
    assert.throws(() => linuxArguments(contract, 1, parts.length, suite.slice(0, -1)));
    assert.throws(() => linuxArguments(contract, 1, parts.length + 1, suite));
  }
});

test('Linux: the oracle and the checkout both reject a missing file and an overlap', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  const a = 'test/a.test.mjs';
  const b = 'test/b.test.mjs';
  const c = 'test/c.test.mjs';
  const suite = [a, b, c];
  for (const linuxParts of [
    [[a], [c]],
    [
      [a, b],
      [b, c],
    ],
  ]) {
    assert.throws(() => assertPartition(linuxParts, suite));
    assert.throws(() => linuxArguments({ ...contract, linuxParts }, 1, 2, suite), /partition/);
  }
});

test('Linux: unreadable weights send all files to five shards, missing entries get the default', async () => {
  const files = Array.from({ length: 7 }, (_, at) => `test/${at}.test.mjs`);
  const withTimes = (text?: string) =>
    plan(mergeGroupEvent(), {
      ...sources(),
      tree: () => ({
        files,
        read: (file) => {
          if (file !== 'scripts/ci/linux-times.json') return '';
          if (text === undefined) throw new Error('unreadable');
          return text;
        },
      }),
    });
  for (const text of [undefined, '{']) {
    const contract = await withTimes(text);
    assert.equal(contract.linuxParts, null);
    assert.deepEqual(JSON.parse(testMatrixOutput(contract)).part, [1, 2, 3, 4, 5]);
    for (let n = 1; n <= 5; n++)
      assert.deepEqual(linuxArguments(contract, n, 5, files), [`--test-shard=${n}/5`, ...files]);
  }
  const last = files.at(-1)!;
  const times = Object.fromEntries(files.slice(0, -1).map((file) => [file, 1000]));
  const fresh = await withTimes(JSON.stringify(times));
  const measured = await withTimes(JSON.stringify({ ...times, [last]: UNKNOWN_MS }));
  const short = await withTimes(JSON.stringify({ ...times, [last]: 1000 }));
  assert.deepEqual(fresh.linuxParts, measured.linuxParts);
  assert.deepEqual(linuxArguments(fresh, 1, 2, files), [last]);
  assert.deepEqual(linuxArguments(short, 3, 3, files), [last]);
  assertPartition(short.linuxParts!, files);
});

test('plan: a run that owes Windows gives every package test file to exactly one part', async () => {
  const product = await plan(pullRequestEvent(), sources({ changes: ['packages/toy/src/toy.ts'] }));
  const packageTests = ['packages/router/test/own-view.test.ts', 'packages/toy/test/toy.test.ts'];
  assert.deepEqual(product.windowsParts, [packageTests]);
  assert.deepEqual(JSON.parse(windowsMatrixOutput(product)), { part: [1], parts: [1] });
  assert.equal(windowsPartsOutput(product), JSON.stringify([packageTests]));
  const text = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.equal(text.windowsParts, null);
  assert.equal(windowsPartsOutput(text), '');
  const group = await plan(mergeGroupEvent(), sources());
  assert.equal(group.windowsParts, null);
});

test('gate: the plan contract and the matrices carry the most Windows parts and the whole-suite Linux parts', async () => {
  const contract = await plan({ eventName: 'schedule', sha: SHA, event: {} }, sources());
  const parts = Array.from({ length: MAX_PARTS.windows }, (_, at) => [
    `packages/toy/test/${at}.test.ts`,
  ]);
  const widest = { ...contract, windowsParts: parts };
  assert.equal(typeof readContract(JSON.stringify(widest)), 'object');
  assert.deepEqual(gate(needsOf(widest), 'schedule').problems, []);
  assert.deepEqual(JSON.parse(windowsMatrixOutput(widest)), {
    part: Array.from({ length: MAX_PARTS.windows }, (_, at) => at + 1),
    parts: [MAX_PARTS.windows],
  });
  const whole = {
    ...contract,
    linuxParts: Array.from({ length: 8 }, (_, i) => [`test/${i}.test.mjs`]),
  };
  assert.deepEqual(gate(needsOf(whole), 'schedule').problems, []);
  assert.deepEqual(JSON.parse(testMatrixOutput(whole)), {
    line: ['24.12', '26'],
    part: [1, 2, 3, 4, 5, 6, 7, 8],
    parts: [8],
  });
});

test('gate: Windows parts must match the plan outputs, exist exactly with the job, and be disjoint', async () => {
  const contract = await plan(
    pullRequestEvent(),
    sources({ changes: ['packages/toy/src/toy.ts'] }),
  );
  assert.deepEqual(gate(needsOf(contract), 'pull_request').problems, []);
  for (const output of ['windows-parts', 'windows-matrix']) {
    const needs = needsOf(contract);
    (needs.plan as { outputs: Record<string, string> }).outputs[output] = '[]';
    assert.equal(gate(needs, 'pull_request').passed, false, output);
  }
  assert.match(
    gate(needsOf({ ...contract, windowsParts: null }), 'pull_request').problems.join('\n'),
    /Windows parts exactly when it requires windows-test-part/,
  );
  const toy = 'packages/toy/test/toy.test.ts';
  for (const windowsParts of [
    [],
    [[]],
    [[toy], [toy]],
    [[toy, 'packages/toy/test/b.test.ts']],
    [['scripts/test/x.test.ts']],
    Array.from({ length: MAX_PARTS.windows + 1 }, (_, at) => [`packages/toy/test/${at}.test.ts`]),
    'packages/toy/test/toy.test.ts',
  ])
    assert.match(
      readContract(JSON.stringify({ ...contract, windowsParts })) as string,
      /Windows parts/,
      JSON.stringify(windowsParts),
    );
});

test('only the protected base can assign the Linux selection to the queue verifier', async () => {
  const change = 'packages/toy/src/toy.ts';
  const run = (paths: string[], mode = 'single-user', verify = 'required', queue = 'required') =>
    plan(mergeGroupEvent(), {
      ...sources({ changes: paths }),
      baseConfiguration: (base) => {
        assert.equal(base, BASE);
        return JSON.stringify({
          schemaVersion: 9,
          operation: { mode },
          delivery: {
            stages: [
              { component: 'queue-gate', stage: queue },
              { component: 'verify', stage: verify },
            ],
          },
        });
      },
    });
  const product = await run([change]);
  assert.equal(product.jobs['test-part'], false);
  assert.equal(product.linuxTests, null);
  assert.equal(product.linuxParts, null);
  assert.equal(product.jobs.static, true);
  assert.equal(product.jobs.secrets, true);
  assert.equal(product.jobs['windows-test-part'], false);
  assert.equal(product.jobs['windows-proof'], false);
  assert.equal(gate(needsOf(product), 'merge_group').passed, true);
  assert.equal(gate(needsOf(product, { 'test-part': 'success' }), 'merge_group').passed, false);
  const pin = 'temrax.pin.json';
  assert.equal((await run([pin])).jobs['test-part'], true);
  const wrapper = ['scripts/queue-gate/v5/repair.ts', '.github/workflows/queue-gate.yml'];
  assert.equal((await run(wrapper)).jobs['test-part'], true);
  assert.equal((await run([...wrapper, change])).jobs['test-part'], false);
  assert.equal((await run([pin, change])).jobs['test-part'], false);
  assert.equal((await run([pin], 'team')).jobs['test-part'], false);
  assert.equal((await run([change], 'single-user', 'observing')).jobs['test-part'], true);
  assert.equal(
    (await run([change], 'single-user', 'required', 'observing')).jobs['test-part'],
    true,
  );
});
for (const eventName of ['schedule', 'workflow_dispatch'] as const) {
  test(`${eventName} requires both Node lines and refuses selections or skipped jobs`, async () => {
    const full = await plan({ eventName, sha: SHA, ref: 'refs/heads/main', event: {} }, sources());
    assert.deepEqual(requiredJobs(full), ['test-part', ...WINDOWS]);
    assert.equal(full.linuxTests, null);
    assert.deepEqual(JSON.parse(testMatrixOutput(full)).line, ['24.12', '26']);
    assert.equal(gate(needsOf(full), eventName).passed, true);
    for (const result of ['skipped', 'failure', 'cancelled']) {
      assert.equal(gate(needsOf(full, { 'test-part': result }), eventName).passed, false);
    }
    for (const job of WINDOWS) {
      for (const result of ['failure', 'skipped', 'cancelled'])
        assert.equal(gate(needsOf(full, { [job]: result }), eventName).passed, false);
      const narrowed = {
        ...full,
        jobs: { ...full.jobs, [job]: false },
        windowsParts: job === 'windows-test-part' ? null : full.windowsParts,
      };
      assert.equal(gate(needsOf(narrowed), eventName).passed, false);
    }
    const short = { ...full, linuxTests: ['scripts/test/ci-gate.test.ts'] };
    assert.equal(gate(needsOf(short), eventName).passed, false);
    const empty = { ...full, jobs: { ...full.jobs, 'test-part': false }, linuxParts: null };
    assert.equal(gate(needsOf(empty), eventName).passed, false);
    const wrong = needsOf(full);
    const outputs = (wrong.plan as { outputs: Record<string, string> }).outputs;
    outputs['test-matrix'] = JSON.stringify({
      ...JSON.parse(outputs['test-matrix']!),
      line: ['26'],
    });
    assert.equal(gate(wrong, eventName).passed, false);
    for (const other of ['merge_group', 'pull_request', 'schedule', 'workflow_dispatch']) {
      if (other !== eventName) assert.equal(gate(needsOf(full), other).passed, false);
    }
  });
}
