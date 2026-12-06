// The workflow ci.yml as GitHub would run it: an independent table of every job's `needs` and `if`,
// and a small evaluator of the `if` expressions that plays whole runs through the real plan and the
// real gate (legacy and queue mode, a failed plan, a cancelled run, a draft, a failed preflight or
// obligation, pushes). GitHub counts a skipped required check as passed, so a run that should do
// work must show that work as run, and a red case must reach a red `ci-gate`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { NODE_LINES, OBLIGATIONS, judge } from '../ci/gate.ts';
import { outputLines, plan, type PlanInput, type PlanSources } from '../ci/plan.ts';
import type { RepositoryTree } from '../ci/select.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CI = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const AUDIT = readFileSync(path.join(ROOT, '.github/workflows/main-audit.yml'), 'utf8');
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

// ---- The oracle: written here by hand, not derived from ci.yml ----------------------------

const NOT_DRAFT = "(github.event_name != 'pull_request' || !github.event.pull_request.draft)";
const PREFLIGHT = "needs.static.result == 'success' && needs.secrets.result == 'success'";
const VERIFIED =
  "(needs.tree-check.result == 'success' && needs.tree-check.outputs.verified == 'true')";
const planned = (name: string) => `needs.plan.outputs.${name} != 'false'`;
const expensive = (name: string) => ({
  needs: ['plan', 'tree-check', 'static', 'secrets'],
  if: `!cancelled() && ${planned(name)} && ${PREFLIGHT} && !${VERIFIED} && ${NOT_DRAFT}`,
});

const EXPECTED: Readonly<Record<string, { needs: string[]; if: string }>> = {
  plan: {
    needs: [],
    if: "github.event_name != 'pull_request' || !github.event.pull_request.draft",
  },
  'tree-check': {
    needs: ['plan'],
    if: `!cancelled() && github.event_name == 'push' && ${planned('tree-check')}`,
  },
  static: { needs: ['plan'], if: `!cancelled() && ${planned('static')} && ${NOT_DRAFT}` },
  secrets: { needs: ['plan'], if: `!cancelled() && ${planned('secrets')} && ${NOT_DRAFT}` },
  'test-part': expensive('test-part'),
  test: {
    needs: ['plan', 'tree-check', 'test-part'],
    if: `always() && ${planned('test-part')} && !${VERIFIED} && ${NOT_DRAFT}`,
  },
  'resources-docker': expensive('resources-docker'),
  'synthetic-suite': expensive('synthetic-suite'),
  'windows-test-part': expensive('windows-test-part'),
  'windows-test': {
    needs: ['plan', 'tree-check', 'windows-test-part'],
    if: `always() && ${planned('windows-test-part')} && !${VERIFIED} && ${NOT_DRAFT}`,
  },
  'windows-proof': expensive('windows-proof'),
  'ci-gate': {
    needs: [
      'plan',
      'static',
      'secrets',
      'test-part',
      'resources-docker',
      'synthetic-suite',
      'windows-test-part',
      'windows-proof',
    ],
    if: `always() && github.event_name != 'push' && ${NOT_DRAFT}`,
  },
};

// ---- Reading ci.yml ------------------------------------------------------------------------

interface Job {
  readonly needs: string[];
  readonly if: string;
}

function readJobs(text: string): Map<string, Job> {
  const jobs = new Map<string, Job>();
  const body = text.slice(text.indexOf('\njobs:\n'));
  const pattern = /^ {2}([a-z][a-z0-9-]*):\n([\s\S]*?)(?=^ {2}[a-z][a-z0-9-]*:\n|(?![\s\S]))/gm;
  for (const [, name = '', block = ''] of body.matchAll(pattern)) {
    const inline = /^ {4}needs: (.+)$/m.exec(block)?.[1];
    const listed = /^ {4}needs:\n((?: {6}- .+\n)+)/m.exec(block)?.[1];
    const needs =
      inline !== undefined
        ? inline
            .replace(/^\[|\]$/g, '')
            .split(',')
            .map((part) => part.trim())
        : listed !== undefined
          ? [...listed.matchAll(/- (\S+)/g)].map((match) => match[1] ?? '')
          : [];
    const condition = /^ {4}if: \$\{\{ (.+) \}\}$/m.exec(block)?.[1];
    assert.ok(condition !== undefined, `job ${name} has a one-line if`);
    jobs.set(name, { needs, if: condition });
  }
  return jobs;
}

const JOBS = readJobs(CI);

test('ci.yml: exactly the expected jobs, each with exactly the expected needs and condition', () => {
  assert.deepEqual([...JOBS.keys()].sort(), Object.keys(EXPECTED).sort());
  for (const [name, expected] of Object.entries(EXPECTED)) {
    assert.deepEqual(JOBS.get(name)?.needs, expected.needs, `needs of ${name}`);
    assert.equal(JOBS.get(name)?.if, expected.if, `if of ${name}`);
  }
  assert.deepEqual(EXPECTED['ci-gate']?.needs, ['plan', ...OBLIGATIONS]);
});

test('ci.yml: triggers, concurrency and the plan outputs', () => {
  assert.match(
    CI,
    /\non:\n {2}# [^\n]*\n {2}# [^\n]*\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review\]\n {2}# [^\n]*\n {2}merge_group:\n {4}types: \[checks_requested\]\n {2}push:\n {4}branches:\n {6}- main\n/,
  );
  assert.ok(
    CI.includes(
      "\n  group: ci-${{ github.event_name }}-${{ github.event.pull_request.number && format('{0}-{1}', github.event.pull_request.number, github.event.pull_request.draft && 'draft' || 'ready') || github.sha }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
    ),
  );
  const planBlock = CI.slice(CI.indexOf('\n  plan:\n'), CI.indexOf('\n  tree-check:\n'));
  for (const name of [
    ...OBLIGATIONS,
    'tree-check',
    'contract',
    'mode',
    'test-files',
    'test-matrix',
    'windows-parts',
    'windows-matrix',
  ])
    assert.ok(planBlock.includes(`      ${name}: \${{ steps.plan.outputs.${name} }}\n`), name);
  const gateBlock = CI.slice(CI.indexOf('\n  ci-gate:\n'));
  assert.ok(
    gateBlock.includes(
      '          NEEDS: ${{ toJSON(needs) }}\n        run: node scripts/ci/gate.ts\n',
    ),
  );
});

// ---- A small evaluator of the `if` expressions used in ci.yml ------------------------------

type Value = string | boolean | undefined | Record<string, unknown>;

function evaluate(
  expression: string,
  context: Record<string, unknown>,
  cancelled: boolean,
): boolean {
  const tokens = [
    ...expression.matchAll(/\s*(&&|\|\||==|!=|!|\(|\)|'[^']*'|[A-Za-z_][A-Za-z0-9_.-]*)/gy),
  ].map((match) => match[1] ?? '');
  assert.equal(tokens.join(''), expression.replace(/\s+/g, ''), `tokenized: ${expression}`);
  let at = 0;
  const peek = () => tokens[at];
  const take = (expected?: string) => {
    const token = tokens[at++];
    if (expected !== undefined) assert.equal(token, expected);
    return token ?? '';
  };
  const truthy = (value: Value) => value !== undefined && value !== '' && value !== false;
  function primary(): Value {
    const token = take();
    if (token === '(') {
      const value = or();
      take(')');
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token === 'true' || token === 'false') return token === 'true';
    if (peek() === '(') {
      take('(');
      take(')');
      if (token === 'always') return true;
      if (token === 'cancelled') return cancelled;
      throw new Error(`unknown function ${token}`);
    }
    let current: unknown = context;
    for (const key of token.split('.'))
      current =
        typeof current === 'object' && current !== null
          ? (current as Record<string, unknown>)[key]
          : undefined;
    return current as Value;
  }
  function unary(): Value {
    if (peek() === '!') {
      take('!');
      return !truthy(unary());
    }
    return primary();
  }
  function comparison(): Value {
    const left = unary();
    if (peek() === '==' || peek() === '!=') {
      const equal = take() === '==';
      const right = unary();
      return (left === right) === equal;
    }
    return left;
  }
  function and(): Value {
    let value = truthy(comparison());
    while (peek() === '&&') {
      take();
      value = truthy(comparison()) && value;
    }
    return value;
  }
  function or(): Value {
    let value = truthy(and());
    while (peek() === '||') {
      take();
      value = truthy(and()) || value;
    }
    return value;
  }
  const result = truthy(or());
  assert.equal(at, tokens.length, `parsed all of: ${expression}`);
  return result;
}

test('the evaluator reads the expression forms of ci.yml as GitHub does', () => {
  const context = { needs: { plan: { outputs: { x: '' } } }, github: { event_name: 'push' } };
  assert.equal(evaluate("needs.plan.outputs.x != 'false'", context, false), true);
  assert.equal(evaluate("needs.plan.outputs.missing != 'false'", context, false), true);
  assert.equal(evaluate("!(github.event_name == 'push' && always())", context, false), false);
  assert.equal(evaluate('!cancelled() && always()', context, true), false);
  assert.equal(
    evaluate(
      "github.event_name != 'pull_request' || !github.event.pull_request.draft",
      context,
      false,
    ),
    true,
  );
});

// ---- Whole runs ------------------------------------------------------------------------------

interface Scenario {
  readonly eventName: 'pull_request' | 'merge_group' | 'push';
  readonly mode?: string;
  readonly draft?: boolean;
  /** The plan job fails: it writes no outputs. */
  readonly planFails?: boolean;
  readonly cancelled?: boolean;
  /** Jobs that run but fail. */
  readonly failing?: readonly string[];
  readonly treeVerified?: boolean;
  /** The change set of the run; unset means unreadable, so the full set. */
  readonly changes?: readonly string[];
}

const QUEUE_RULES = [
  { type: 'merge_queue', parameters: {} },
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'ci-gate' }] },
  },
];

/** An invented tree: a glossary with its contract test, a Windows proof script, a package. */
const TREE: RepositoryTree = {
  files: [
    'docs/glossary.md',
    'test/glossary.test.mjs',
    'packages/router/test/own-view.test.ts',
    'scripts/test/ci-select.test.ts',
    'test/support-modules.test.mjs',
    'scripts/windows-proof/run.ts',
    'packages/toy/src/toy.ts',
    'packages/toy/test/toy.test.ts',
  ],
  read: (file) => (file === 'test/glossary.test.mjs' ? "new URL('../docs/glossary.md')" : ''),
};

const sourcesFor = (changes: readonly string[] | undefined): PlanSources => ({
  ...SOURCES,
  changedPaths: async () => changes,
  tree: () => TREE,
});

const SOURCES: Omit<PlanSources, 'changedPaths' | 'tree'> = {
  rulesOfMain: async () => QUEUE_RULES,
  pullRequest: async (number) => ({
    number,
    state: 'open',
    draft: false,
    head: { sha: HEAD },
    base: { ref: 'main' },
  }),
};

function eventOf(scenario: Scenario): Record<string, unknown> {
  switch (scenario.eventName) {
    case 'pull_request':
      return {
        pull_request: {
          number: 7,
          draft: scenario.draft ?? false,
          head: { sha: HEAD },
          base: { sha: BASE, ref: 'main' },
        },
      };
    case 'merge_group':
      return { merge_group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main' } };
    case 'push':
      return { ref: 'refs/heads/main', after: SHA };
  }
}

function order(jobs: Map<string, Job>): string[] {
  const done: string[] = [];
  while (done.length < jobs.size)
    for (const [name, job] of jobs)
      if (!done.includes(name) && job.needs.every((need) => done.includes(need))) done.push(name);
  return done;
}

/** Plays one run; returns the result of every job (`success`, `failure` or `skipped`). */
async function run(scenario: Scenario): Promise<Record<string, string>> {
  const event = eventOf(scenario);
  const github = { event_name: scenario.eventName, event, sha: SHA };
  const results: Record<string, string> = {};
  const outputs: Record<string, Record<string, string>> = {};
  for (const name of order(JOBS)) {
    const job = JOBS.get(name)!;
    const needs = Object.fromEntries(
      job.needs.map((need) => [need, { result: results[need], outputs: outputs[need] ?? {} }]),
    );
    if (!evaluate(job.if, { github, needs }, scenario.cancelled ?? false)) {
      results[name] = 'skipped';
      continue;
    }
    outputs[name] = {};
    if (name === 'plan') {
      if (scenario.planFails) {
        results[name] = 'failure';
        continue;
      }
      const input: PlanInput = {
        eventName: scenario.eventName,
        sha: SHA,
        event,
        modeSetting: scenario.mode ?? '',
      };
      // GitHub leaves an output with an empty value out of the needs context.
      for (const line of outputLines(await plan(input, sourcesFor(scenario.changes)))) {
        const split = line.indexOf('=');
        if (split < line.length - 1) outputs[name][line.slice(0, split)] = line.slice(split + 1);
      }
    }
    if (name === 'tree-check') outputs[name] = { verified: String(scenario.treeVerified ?? false) };
    if (name === 'test' || name === 'windows-test') {
      results[name] = needs[job.needs.at(-1) ?? '']?.result === 'success' ? 'success' : 'failure';
      continue;
    }
    if (name === 'ci-gate') {
      results[name] = judge(JSON.stringify(needs), scenario.eventName, SHA).passed
        ? 'success'
        : 'failure';
      continue;
    }
    results[name] = scenario.failing?.includes(name) ? 'failure' : 'success';
  }
  return results;
}

const WORK = [...OBLIGATIONS, 'test', 'windows-test'];
const LEGACY_REQUIRED = ['static', 'secrets', 'test', 'windows-test', 'windows-proof'];

function ran(results: Record<string, string>, names: readonly string[]): void {
  for (const name of names) assert.notEqual(results[name], 'skipped', `${name} ran`);
}

test('run: a ready pull request in legacy mode runs everything and the gate is green', async () => {
  const results = await run({ eventName: 'pull_request' });
  ran(results, ['plan', ...WORK, 'ci-gate']);
  assert.equal(results['tree-check'], 'skipped');
  for (const name of [...WORK, 'ci-gate']) assert.equal(results[name], 'success', name);
});

test('run: a merge group runs everything; a failed obligation turns the gate red', async () => {
  const green = await run({ eventName: 'merge_group', mode: 'queue' });
  for (const name of ['plan', ...WORK, 'ci-gate']) assert.equal(green[name], 'success', name);
  for (const failing of OBLIGATIONS) {
    const results = await run({ eventName: 'merge_group', failing: [failing] });
    assert.equal(results['ci-gate'], 'failure', failing);
  }
});

test('run: a failed preflight skips the expensive jobs, and the gate and aggregators are red', async () => {
  for (const failing of ['static', 'secrets']) {
    const results = await run({ eventName: 'merge_group', failing: [failing] });
    for (const name of [
      'test-part',
      'windows-test-part',
      'windows-proof',
      'resources-docker',
      'synthetic-suite',
    ])
      assert.equal(results[name], 'skipped', name);
    for (const name of ['test', 'windows-test', 'ci-gate'])
      assert.equal(results[name], 'failure', name);
  }
});

test('run: a failed plan runs everything and the gate is red, in either event', async () => {
  for (const scenario of [
    { eventName: 'pull_request', planFails: true },
    { eventName: 'pull_request', mode: 'queue', planFails: true },
    { eventName: 'merge_group', planFails: true },
  ] as const) {
    const results = await run(scenario);
    ran(results, [...WORK, 'ci-gate']);
    for (const name of LEGACY_REQUIRED) assert.equal(results[name], 'success', name);
    assert.equal(results['ci-gate'], 'failure');
  }
});

test('run: a pull request in queue mode does admission only, and the gate is green', async () => {
  const results = await run({ eventName: 'pull_request', mode: 'queue' });
  for (const name of WORK) assert.equal(results[name], 'skipped', name);
  assert.equal(results.plan, 'success');
  assert.equal(results['ci-gate'], 'success');
});

test('run: a cancelled run reaches a red gate, never a skipped one', async () => {
  for (const eventName of ['pull_request', 'merge_group'] as const) {
    const results = await run({ eventName, cancelled: true });
    assert.equal(results['ci-gate'], 'failure', eventName);
  }
});

test('run: a draft runs nothing, not even the gate', async () => {
  const results = await run({ eventName: 'pull_request', draft: true });
  for (const name of JOBS.keys()) assert.equal(results[name], 'skipped', name);
});

test('run: pushes run in full (legacy), skip on a verified repeat, and run nothing in queue mode', async () => {
  const legacy = await run({ eventName: 'push' });
  ran(legacy, ['tree-check', ...WORK]);
  assert.equal(legacy['ci-gate'], 'skipped');
  const verified = await run({ eventName: 'push', treeVerified: true });
  assert.deepEqual(
    Object.keys(verified)
      .filter((name) => verified[name] !== 'skipped')
      .sort(),
    ['plan', 'secrets', 'static', 'tree-check'],
  );
  const queue = await run({ eventName: 'push', mode: 'queue' });
  assert.deepEqual(
    Object.keys(queue).filter((name) => queue[name] !== 'skipped'),
    ['plan'],
  );
});

test('run: a text change in the queue runs the preflight and its contract test, nothing else', async () => {
  const results = await run({ eventName: 'merge_group', changes: ['docs/glossary.md'] });
  for (const name of ['plan', 'static', 'secrets', 'test-part', 'test', 'ci-gate'])
    assert.equal(results[name], 'success', name);
  for (const name of [
    'windows-test-part',
    'windows-test',
    'windows-proof',
    'resources-docker',
    'synthetic-suite',
  ])
    assert.equal(results[name], 'skipped', name);
  const failing = await run({
    eventName: 'merge_group',
    changes: ['docs/glossary.md'],
    failing: ['test-part'],
  });
  assert.equal(failing['ci-gate'], 'failure');
});

test('run: a settings change runs the preflight and Linux tests only; a Windows input runs its job', async () => {
  const settings = await run({ eventName: 'merge_group', changes: ['.github/settings.json'] });
  assert.deepEqual(
    Object.keys(settings).filter((name) => settings[name] !== 'skipped'),
    ['plan', 'static', 'secrets', 'test-part', 'test', 'ci-gate'],
  );
  assert.equal(settings['ci-gate'], 'success');
  const proof = await run({ eventName: 'merge_group', changes: ['scripts/windows-proof/run.ts'] });
  assert.equal(proof['windows-proof'], 'success');
  assert.equal(proof['windows-test-part'], 'skipped');
  assert.equal(proof['ci-gate'], 'success');
});

test('run: a package change runs Linux, Windows and Python; a legacy pull request plans the same', async () => {
  for (const eventName of ['merge_group', 'pull_request'] as const) {
    const results = await run({ eventName, changes: ['packages/toy/src/toy.ts'] });
    ran(results, ['test-part', 'test', 'windows-test-part', 'windows-test', 'windows-proof']);
    ran(results, ['synthetic-suite']);
    assert.equal(results['resources-docker'], 'skipped');
    assert.equal(results['ci-gate'], 'success', eventName);
  }
});

test('ci.yml: the plan reads the whole history, and test-part runs the matrix and files of the plan', () => {
  const planBlock = CI.slice(CI.indexOf('\n  plan:\n'), CI.indexOf('\n  tree-check:\n'));
  assert.match(planBlock, /\n {10}fetch-depth: 0\n {10}persist-credentials: false\n/);
  const part = CI.slice(CI.indexOf('\n  test-part:\n'), CI.indexOf('\n  test:\n'));
  // The fallback of a failed plan is the whole suite: both lines, three parts.
  assert.ok(
    part.includes(
      `      matrix: \${{ fromJSON(needs.plan.outputs.test-matrix || '{"line":["24.12","26"],"part":[1,2,3],"parts":[3]}') }}\n`,
    ),
  );
  assert.ok(
    part.includes(
      "          node-version: ${{ matrix.line == '24.12' && '24.12.0' || '26.13.1' }}\n",
    ),
  );
  assert.ok(part.includes('          TEST_FILES: ${{ needs.plan.outputs.test-files }}\n'));
  assert.ok(
    part.includes(
      '          node --test --test-shard=${{ matrix.part }}/${{ matrix.parts }} "${files[@]}"\n',
    ),
  );
  assert.ok(
    part.includes(
      "        if: matrix.line == '26' && matrix.part == 1 && needs.plan.outputs.test-files == ''\n",
    ),
  );
  assert.deepEqual(NODE_LINES, ['24.12', '26']);
});

test('ci.yml: windows-test-part runs the parts of the plan, each proving the partition first', () => {
  const part = CI.slice(CI.indexOf('\n  windows-test-part:\n'), CI.indexOf('\n  windows-test:\n'));
  // The fallback of a failed plan is the old shard over eight parts.
  assert.ok(
    part.includes(
      `      matrix: \${{ fromJSON(needs.plan.outputs.windows-matrix || '{"part":[1,2,3,4,5,6,7,8],"parts":[8]}') }}\n`,
    ),
  );
  assert.ok(part.includes('          WINDOWS_PARTS: ${{ needs.plan.outputs.windows-parts }}\n'));
  assert.ok(
    part.includes(
      '            $files = @(node scripts/ci/windows-parts.ts part ${{ matrix.part }})\n            if ($LASTEXITCODE -ne 0 -or $files.Count -eq 0) { exit 1 }\n            node --test @files\n',
    ),
  );
  assert.ok(
    part.includes(
      '            node --test --test-shard=${{ matrix.part }}/${{ matrix.parts }} "packages/*/test/**/*.test.ts"\n',
    ),
  );
  assert.ok(part.includes('          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n'));
});

// ---- main-audit.yml --------------------------------------------------------------------------

test('main-audit.yml scans the whole history with the gitleaks pin of ci.yml and drops no run', () => {
  for (const pin of ['GITLEAKS_VERSION', 'GITLEAKS_SHA256']) {
    const value = (text: string) => new RegExp(`\\n {2}${pin}: (\\S+)\\n`).exec(text)?.[1];
    assert.ok(value(AUDIT) !== undefined && value(AUDIT) === value(CI), pin);
  }
  assert.match(AUDIT, /\non:\n {2}push:\n {4}branches:\n {6}- main\n/);
  assert.doesNotMatch(AUDIT, /^ *concurrency:/m);
  assert.match(AUDIT, /fetch-depth: 0/);
  assert.match(AUDIT, /\n {6}- name: Verify the checked-out commit\n/);
  assert.match(AUDIT, /run: '"\$RUNNER_TEMP\/gitleaks" git --redact --no-banner --verbose \.'/);
  assert.match(
    AUDIT,
    /run: PATH="\$RUNNER_TEMP:\$PATH" node \.githooks\/temrax-hook\.ts scan-history HEAD/,
  );
});
