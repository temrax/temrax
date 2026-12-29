// The workflow ci.yml as GitHub would run it: an independent table of every job's `needs` and `if`
// and of the step conditions of the short text path, and a small evaluator of the `if` expressions
// that plays whole runs through the real plan and the real gate (admission, merge groups with and
// without the queue verifier, a failed plan, a plan that left an output out, a cancelled run, a
// draft, a failed obligation). GitHub counts a skipped required check as passed, so a run that should
// do work must show that work as run, a red case must reach a red `ci-gate`, and a failed plan must
// start nothing but the gate.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { versionDiff } from '../../packages/verify/src/version-diff.ts';
import { OBLIGATIONS, judge, needsFromEnvironment, readContract } from '../ci/gate.ts';
import { PlanRefused, outputLines, plan, type PlanInput, type PlanSources } from '../ci/plan.ts';
import type { RepositoryTree } from '../ci/select.ts';
import { MAX_MERGE_GROUP_WINDOWS_PARTS, MAX_PARTS, TEST_CONCURRENCY } from '../ci/test-parts.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CI = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
const AUDIT = readFileSync(path.join(ROOT, '.github/workflows/main-audit.yml'), 'utf8');
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

// ---- The oracle: written here by hand, not derived from ci.yml ----------------------------

const NOT_DRAFT = "(github.event_name != 'pull_request' || !github.event.pull_request.draft)";
const PLANNED = "needs.plan.result == 'success'";
const owed = (name: string) => `needs.plan.outputs.${name} == 'true'`;
// Every job but the gate needs only `plan`: no job waits for `static` or `secrets`.
const job = (name: string) => ({
  needs: ['plan'],
  if: `!cancelled() && ${PLANNED} && ${owed(name)}`,
});

const EXPECTED: Readonly<Record<string, { needs: string[]; if: string }>> = {
  plan: {
    needs: [],
    if: "github.event_name != 'pull_request' || !github.event.pull_request.draft",
  },
  static: job('static'),
  secrets: job('secrets'),
  'test-part': job('test-part'),
  'resources-docker': job('resources-docker'),
  'synthetic-suite': job('synthetic-suite'),
  'windows-test-part': job('windows-test-part'),
  'windows-proof': job('windows-proof'),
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
    if: `always() && ${NOT_DRAFT}`,
  },
};

// The runner of every job, written by hand: GitHub for the two jobs that need no compute and for
// the Docker and Windows jobs, the plan's `linux-runner` output for the four Linux jobs.
const PLAN_RUNNER = '${{ needs.plan.outputs.linux-runner }}';
const EXPECTED_RUNNERS: Readonly<Record<string, string>> = {
  plan: 'ubuntu-latest',
  static: PLAN_RUNNER,
  secrets: PLAN_RUNNER,
  'test-part': PLAN_RUNNER,
  'resources-docker': 'ubuntu-latest',
  'synthetic-suite': PLAN_RUNNER,
  'windows-test-part': 'windows-latest',
  'windows-proof': 'windows-latest',
  'ci-gate': 'ubuntu-latest',
};

const TYPES = 'Check types';
const GITLEAKS = 'Install gitleaks with a checked digest for the hook tests';

/** The step conditions of the short text path, by job and step name. */
const EXPECTED_STEPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  static: {
    'Check release workflows': owed('version-only'),
    'Install dependencies': "needs.plan.outputs.version-only != 'true'",
    'Check formatting': "needs.plan.outputs.version-only != 'true'",
    [TYPES]: `!cancelled() && steps.install.outcome == 'success' && ${owed('typecheck')}`,
  },
  'test-part': { [GITLEAKS]: owed('test-gitleaks') },
};

const PLAN_OUTPUTS = [
  'windows-group',
  'contract',
  ...OBLIGATIONS,
  'test-matrix',
  'test-gitleaks',
  'windows-parts',
  'windows-matrix',
  'typecheck',
  'version-only',
  'linux-runner',
];

// ---- Reading ci.yml ------------------------------------------------------------------------

interface Job {
  readonly needs: string[];
  readonly if: string;
  readonly block: string;
}

function readJobs(text: string): Map<string, Job> {
  const jobs = new Map<string, Job>();
  const body = text.slice(text.indexOf('\njobs:\n'));
  const pattern =
    /^ {2}([A-Za-z_][A-Za-z0-9_-]*):\n([\s\S]*?)(?=^ {2}[A-Za-z_][A-Za-z0-9_-]*:\n|(?![\s\S]))/gm;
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
    jobs.set(name, { needs, if: condition, block });
  }
  return jobs;
}

test('CI test parts allow 15 minutes on Linux and 25 on Windows', () => {
  const jobs = readJobs(CI);
  for (const [id, minutes] of [
    ['test-part', 15],
    ['windows-test-part', 25],
  ] as const) {
    const block = jobs.get(id)!.block;
    assert.deepEqual(
      block.match(/^    timeout-minutes: .*$/gm),
      ['    timeout-minutes: ' + minutes],
      id,
    );
  }
});

/** Every named step of a job with its condition (empty when it has none). */
function stepsOf(job: Job): Map<string, string> {
  const steps = new Map<string, string>();
  for (const step of job.block.split(/\n(?= {6}- )/).slice(1)) {
    const name = /^ {6}- name: (.+)$/m.exec(step)?.[1];
    if (name === undefined) continue;
    const condition = /^ {8}if: (.+)$/m.exec(step)?.[1] ?? '';
    steps.set(name, condition.replace(/^\$\{\{ (.+) \}\}$/, '$1'));
  }
  return steps;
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

test('ci.yml: plan and ci-gate run on GitHub, the four Linux jobs on the plan output, the rest as before', () => {
  for (const [name, runner] of Object.entries(EXPECTED_RUNNERS))
    assert.deepEqual(
      [...JOBS.get(name)!.block.matchAll(/^ {4}runs-on: (.+)$/gm)].map((match) => match[1]),
      [runner],
      `runs-on of ${name}`,
    );
  // Every runner declaration of the file belongs to one of those jobs: a job the reader missed
  // (any valid job id: letters, digits, `-` and `_`) cannot ask for another label unseen.
  assert.equal(CI.split(/^ {4}runs-on:/m).length - 1, Object.keys(EXPECTED_RUNNERS).length);
  assert.deepEqual([...JOBS.keys()].sort(), Object.keys(EXPECTED_RUNNERS).sort());
  // The plan alone reads the variable and passes it on as CI_RUNNER.
  assert.equal(CI.split('vars.CI_RUNNER').length - 1, 1);
  assert.ok(
    JOBS.get('plan')!.block.includes(
      "          CI_RUNNER: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}\n        run: node scripts/ci/plan.ts\n",
    ),
  );
  assert.equal(CI.split('needs.plan.outputs.linux-runner').length - 1, 4);
});

test('ci.yml: the type check and gitleaks steps run on the plan outputs, every other step as before', () => {
  for (const [job, expected] of Object.entries(EXPECTED_STEPS)) {
    const steps = stepsOf(JOBS.get(job)!);
    for (const [step, condition] of Object.entries(expected))
      assert.equal(steps.get(step), condition, `${job}: ${step}`);
  }
  // Each flag controls its step and is checked again by the gate.
  assert.equal(CI.split('needs.plan.outputs.typecheck').length - 1, 2);
  // Both the archive cache and installation follow the hook test flag.
  assert.equal(CI.split('needs.plan.outputs.test-gitleaks').length - 1, 3);
  assert.deepEqual(
    [...stepsOf(JOBS.get('static')!).keys()],
    [
      'Verify the checked-out commit',
      'Check release workflows',
      'Install dependencies',
      'Check formatting',
      TYPES,
    ],
  );
});

test('ci.yml: triggers, concurrency and the plan outputs; no push, no mode, no tree-check', () => {
  assert.match(
    CI,
    /\non:\n {2}# [^\n]*\n {2}# [^\n]*\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review\]\n {2}# [^\n]*\n {2}# [^\n]*\n {2}merge_group:\n {4}types: \[checks_requested\]\n {2}schedule:\n {4}- cron: '43 4 \* \* \*'\n {2}workflow_dispatch:\n\n/,
  );
  assert.doesNotMatch(CI, /^ {2}push:/m);
  for (const gone of ['CI_MODE', 'tree-check', 'legacy', "event_name == 'push'"])
    assert.ok(!CI.includes(gone), gone);
  assert.ok(
    CI.includes(
      "\n  group: ci-${{ github.event_name }}-${{ github.event.pull_request.number && format('{0}-{1}', github.event.pull_request.number, github.event.pull_request.draft && 'draft' || 'ready') || github.sha }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
    ),
  );
  const planBlock = JOBS.get('plan')!.block;
  const outputs = [
    ...planBlock.matchAll(/^ {6}([a-z-]+): \$\{\{ steps\.plan\.outputs\.\1 \}\}$/gm),
  ];
  assert.deepEqual(
    outputs.map((match) => match[1]),
    PLAN_OUTPUTS,
  );
  const gate = JOBS.get('ci-gate')!.block;
  assert.ok(gate.includes('          CI_RESULTS: ${{ toJSON(needs.*.result) }}\n'));
  assert.ok(gate.includes('        run: node scripts/ci/gate.ts\n'));
  assert.ok(!gate.includes('toJSON(needs)'));
  const binding = (name: string) => name.toUpperCase().replaceAll('-', '_');
  for (const name of EXPECTED['ci-gate']!.needs)
    assert.ok(
      gate.includes(
        '          CI_RESULT_' + binding(name) + ': ${{ needs.' + name + '.result }}\n',
      ),
    );
  for (const name of PLAN_OUTPUTS.filter(
    (key) => key !== 'windows-group' && key !== 'linux-runner',
  ))
    assert.ok(
      gate.includes(
        '          CI_OUT_' + binding(name) + ': ${{ needs.plan.outputs.' + name + ' }}\n',
      ),
    );
});

type Needs = Record<string, { result: string | undefined; outputs: Record<string, string> }>;

// Read the actual workflow bindings. GitHub supplies an empty string for an absent output.
function gateEnvironment(needs: Needs): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const gate = JOBS.get('ci-gate')!.block;
  for (const [, key, expression] of gate.matchAll(/^ {10}(CI_[A-Z_]+): \$\{\{ (.+) \}\}$/gm)) {
    assert.ok(key && expression);
    if (expression === 'toJSON(needs.*.result)') {
      env[key] = JSON.stringify(Object.values(needs).map((job) => job.result));
    } else {
      const [, job, field, output] =
        /^needs\.([a-z-]+)\.(result|outputs)(?:\.([a-z-]+))?$/.exec(expression) ?? [];
      assert.ok(job && field, expression);
      env[key] = (output ? needs[job]?.outputs[output] : needs[job]?.result) ?? '';
    }
  }
  return env;
}

test('the full CI plan fits the Linux environment with room for twice the suite', async (t) => {
  const files = globSync(
    [
      'packages/*/test/**/*.test.ts',
      'scripts/test/**/*.test.ts',
      '.githooks/test/**/*.test.ts',
      'test/*.test.mjs',
    ],
    { cwd: ROOT },
  ).map((f) => f.replaceAll('\\', '/'));
  const windows = files.filter((file) => file.startsWith('packages/'));
  assert.ok(windows.length > 0 && files.length > windows.length);
  for (const eventName of ['workflow_dispatch', 'schedule'] as const) {
    const contract = await plan(
      { sha: SHA, eventName, event: {}, ref: 'refs/heads/main', repositoryId: 1101 },
      {
        ...sourcesFor({ eventName }),
        tree: () => ({ files, read: (file) => readFileSync(path.join(ROOT, file), 'utf8') }),
      },
    );
    const outputs = Object.fromEntries(
      outputLines(contract).map((line) => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ]),
    );
    const needs = {
      plan: { result: 'success', outputs },
      ...Object.fromEntries(
        OBLIGATIONS.map((name) => [
          name,
          { result: contract.jobs[name] ? 'success' : 'skipped', outputs: {} },
        ]),
      ),
    };
    assert.deepEqual(contract.linuxParts?.flat().sort(), [...files].sort());
    assert.deepEqual(contract.windowsParts?.flat().sort(), [...windows].sort());
    const env = gateEnvironment(needs);
    const sizes = Object.entries(env).map(
      ([name, value]) => [name, Buffer.byteLength(name + '=' + value) + 1] as const,
    );
    t.diagnostic(eventName + ' ' + JSON.stringify(Object.fromEntries(sizes)));
    for (const [name, bytes] of sizes) assert.ok(bytes * 2 < 131072, name + ' ' + bytes + ' bytes');
    const passed = (input: NodeJS.ProcessEnv) =>
      judge(needsFromEnvironment(input), eventName, SHA).passed;
    assert.ok(passed(env));
    if (process.platform === 'linux') {
      // Exercise the same per-string limit that applies before the workflow shell can start.
      const run = spawnSync(process.execPath, ['scripts/ci/gate.ts'], {
        cwd: ROOT,
        env: { ...env, GITHUB_EVENT_NAME: eventName, GITHUB_SHA: SHA },
        encoding: 'utf8',
      });
      assert.equal(run.status, 0, run.error?.message ?? run.stderr);
      assert.match(run.stdout, /^ci-gate: green/);
    }
    for (const key of Object.keys(env)) {
      const incomplete = { ...env };
      delete incomplete[key];
      assert.equal(passed(incomplete), false, key);
      assert.equal(passed({ ...env, [key]: 'unreadable' }), false, key);
    }
    assert.equal(
      // A valid partition in a different order must not match the original digest.
      passed({
        ...env,
        CI_OUT_WINDOWS_PARTS: JSON.stringify([...contract.windowsParts!].reverse()),
      }),
      false,
    );
    assert.equal(
      passed(gateEnvironment({ ...needs, extra: { result: 'success', outputs: {} } })),
      false,
    );
  }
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
  const context = { needs: { plan: { result: 'failure', outputs: { x: '' } } } };
  assert.equal(evaluate("needs.plan.outputs.x == 'true'", context, false), false);
  assert.equal(evaluate("needs.plan.outputs.missing == 'true'", context, false), false);
  assert.equal(evaluate("needs.plan.outputs.missing != 'false'", context, false), true);
  assert.equal(evaluate("needs.plan.result == 'success'", context, false), false);
  assert.equal(evaluate("!(needs.plan.result == 'failure' && always())", context, false), false);
  assert.equal(evaluate('!cancelled() && always()', context, true), false);
  assert.equal(
    evaluate(
      "github.event_name != 'pull_request' || !github.event.pull_request.draft",
      { github: { event_name: 'merge_group' } },
      false,
    ),
    true,
  );
});

// ---- Whole runs ------------------------------------------------------------------------------

const WINDOWS = ['windows-test-part', 'windows-proof'];
/** A product change in a group whose Linux tests, format and types the queue verifier runs. */
const BESIDE_VERIFIER = ['secrets', ...WINDOWS];
const PRODUCT = ['packages/toy/src/toy.ts'];
const WINDOWS_CODE = ['packages/toy/src/windows/job.ts'];

interface Scenario {
  readonly eventName: 'pull_request' | 'merge_group' | 'schedule' | 'workflow_dispatch';
  readonly ref?: string;
  /** The protected base requires the queue verifier. */
  readonly verified?: boolean;
  readonly versionOnly?: PlanSources['versionOnly'];
  readonly draft?: boolean;
  /** The plan job fails before it writes anything (a runner fault, a broken script). */
  readonly planFails?: boolean;
  /** Plan outputs GitHub did not pass on, though the plan wrote them. */
  readonly dropOutputs?: readonly string[];
  /** The active rules of `main`; unset means a proven queue. */
  readonly rules?: unknown;
  readonly cancelled?: boolean;
  /** Jobs that run but fail. */
  readonly failing?: readonly string[];
  /** The change set of the run; unset means unreadable. */
  readonly changes?: readonly string[];
}

const QUEUE_RULES = [
  { type: 'merge_queue', parameters: {} },
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'ci-gate', integration_id: 15368 }] },
  },
];

/** An invented tree: a glossary with its contract test, a package, a hook test. */
const TREE: RepositoryTree = {
  files: [
    'docs/glossary.md',
    'test/glossary.test.mjs',
    'scripts/checked-gh.ts',
    'scripts/test/checked-gh.test.ts',
    'packages/toy/src/toy.ts',
    'packages/toy/src/windows/job.ts',
    'packages/toy/test/toy.test.ts',
  ],
  read: (file) =>
    file === 'test/glossary.test.mjs'
      ? "new URL('../docs/glossary.md')"
      : file === 'scripts/test/checked-gh.test.ts'
        ? "import '../checked-gh.ts';"
        : file === 'packages/toy/test/toy.test.ts'
          ? "import '../src/toy.ts'; import '../src/windows/job.ts';"
          : file === 'temrax.config.json'
            ? '{"schemaVersion":1}'
            : '',
};

function sourcesFor(scenario: Scenario): PlanSources {
  return {
    ...(scenario.versionOnly ? { versionOnly: scenario.versionOnly } : {}),
    rulesOfMain: async () => scenario.rules ?? QUEUE_RULES,
    pullRequest: async (number) => ({
      number,
      state: 'open',
      draft: false,
      head: { sha: HEAD },
      base: { ref: 'main' },
    }),
    baseConfiguration: () =>
      scenario.verified
        ? JSON.stringify({
            schemaVersion: 9,
            operation: { mode: 'single-user' },
            evidence: { stack: { checks: ['typecheck', 'format'] } },
            delivery: {
              stages: ['verify', 'queue-gate'].map((component) => ({
                component,
                stage: 'required',
              })),
            },
          })
        : '{"schemaVersion":1}',
    changedPaths: async () => scenario.changes,
    tree: () => TREE,
  };
}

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
    case 'schedule':
    case 'workflow_dispatch':
      return {};
    case 'merge_group':
      return { merge_group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main' } };
  }
}

function order(jobs: Map<string, Job>): string[] {
  const done: string[] = [];
  while (done.length < jobs.size)
    for (const [name, job] of jobs)
      if (!done.includes(name) && job.needs.every((need) => done.includes(need))) done.push(name);
  return done;
}

/**
 * Plays one run; returns the result of every job (`success`, `failure` or `skipped`) and, as
 * `<job>: <step>`, whether each step of the short text path ran (`ran` or `skipped`).
 */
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
    // The steps of the short text path, by their conditions in ci.yml (earlier steps succeeded).
    for (const step of Object.keys(EXPECTED_STEPS[name] ?? {})) {
      const condition = stepsOf(job).get(step);
      const steps = { install: { outcome: 'success' } };
      results[`${name}: ${step}`] =
        condition === undefined
          ? 'missing'
          : condition === '' ||
              evaluate(condition, { github, needs, steps }, scenario.cancelled ?? false)
            ? 'ran'
            : 'skipped';
    }
    if (name === 'plan') {
      const input: PlanInput = {
        eventName: scenario.eventName,
        ref: scenario.ref ?? 'refs/heads/main',
        sha: SHA,
        event,
        repositoryId: 1101,
      };
      let lines: string[];
      try {
        if (scenario.planFails) throw new Error('the plan job failed');
        lines = outputLines(await plan(input, sourcesFor(scenario)));
      } catch {
        // A failed plan writes no output.
        results[name] = 'failure';
        continue;
      }
      // GitHub leaves an output with an empty value out of the needs context.
      for (const line of lines) {
        const split = line.indexOf('=');
        const key = line.slice(0, split);
        if (split < line.length - 1 && !scenario.dropOutputs?.includes(key))
          outputs[name][key] = line.slice(split + 1);
      }
    }
    if (name === 'ci-gate') {
      results[name] = judge(needsFromEnvironment(gateEnvironment(needs)), scenario.eventName, SHA)
        .passed
        ? 'success'
        : 'failure';
      continue;
    }
    results[name] = scenario.failing?.includes(name) ? 'failure' : 'success';
  }
  return results;
}

/** The jobs that ran, sorted by name. */
function jobsThatRan(results: Record<string, string>): string[] {
  return [...JOBS.keys()].filter((name) => results[name] !== 'skipped').sort();
}

test('run: a failed plan starts nothing but the gate, and the gate is red, in either event', async () => {
  for (const scenario of [
    { eventName: 'pull_request', planFails: true },
    { eventName: 'merge_group', planFails: true },
    { eventName: 'merge_group', planFails: true, changes: PRODUCT },
    // A pull request run without a proven merge queue or without a readable change set: the plan
    // refuses, nothing is admitted.
    { eventName: 'pull_request', changes: PRODUCT, rules: [] },
    { eventName: 'pull_request', changes: PRODUCT, rules: QUEUE_RULES.slice(1) },
    { eventName: 'pull_request' },
  ] as const) {
    const results = await run(scenario);
    assert.deepEqual(jobsThatRan(results), ['ci-gate', 'plan'], JSON.stringify(scenario));
    assert.equal(results.plan, 'failure');
    assert.equal(results['ci-gate'], 'failure');
  }
});

test('run: a plan output GitHub did not pass on skips its job, and the gate is red', async () => {
  for (const name of OBLIGATIONS) {
    const results = await run({ eventName: 'merge_group', dropOutputs: [name] });
    assert.equal(results[name], 'skipped', name);
    assert.equal(results['ci-gate'], 'failure', name);
  }
  for (const name of [
    'typecheck',
    'test-gitleaks',
    'test-matrix',
    'windows-parts',
    'windows-matrix',
  ]) {
    const results = await run({ eventName: 'merge_group', dropOutputs: [name] });
    assert.equal(results['ci-gate'], 'failure', name);
  }
});

test('run: without the queue verifier a merge group runs its whole share; a failed job turns the gate red', async () => {
  for (const [scenario, windows] of [
    [{}, true],
    [{ changes: PRODUCT }, true],
    [{ changes: ['docs/glossary.md'] }, false],
    // The verifier is required, but a repair of its wrapper or an unreadable change set skips it.
    [{ verified: true, changes: ['scripts/queue-gate/v5/main.ts'] }, false],
    [{ verified: true }, true],
  ] as const) {
    const results = await run({ eventName: 'merge_group', ...scenario });
    assert.deepEqual(
      jobsThatRan(results),
      ['ci-gate', 'plan', ...OBLIGATIONS]
        .filter((name) => windows || !WINDOWS.includes(name))
        .sort(),
      JSON.stringify(scenario),
    );
    assert.equal(results['ci-gate'], 'success');
    assert.equal(results[`static: ${TYPES}`], 'ran');
    assert.equal(results[`test-part: ${GITLEAKS}`], 'ran');
  }
  for (const failing of OBLIGATIONS) {
    const results = await run({ eventName: 'merge_group', failing: [failing] });
    // A failed job holds back no other one.
    for (const name of OBLIGATIONS) assert.notEqual(results[name], 'skipped', name);
    assert.equal(results['ci-gate'], 'failure', failing);
  }
});

test('run: beside the queue verifier a merge group runs the secret scan, and Windows unless the change cannot matter there', async () => {
  for (const [changes, jobs] of [
    [PRODUCT, BESIDE_VERIFIER],
    [['mystery.bin'], BESIDE_VERIFIER],
    [[], BESIDE_VERIFIER],
    [['docs/glossary.md'], ['secrets']],
    [['scripts/checked-gh.ts'], ['secrets']],
  ] as const) {
    const group = { eventName: 'merge_group', verified: true, changes } as const;
    const results = await run(group);
    assert.deepEqual(
      jobsThatRan(results),
      ['ci-gate', 'plan', ...jobs].sort(),
      JSON.stringify(changes),
    );
    assert.equal(results['ci-gate'], 'success');
    for (const job of jobs)
      assert.equal((await run({ ...group, failing: [job] }))['ci-gate'], 'failure', job);
  }
});

test('run: a ready pull request runs static and the tests near its change, on Windows only for Windows code', async () => {
  for (const [changes, jobs] of [
    [PRODUCT, ['static', 'test-part']],
    [['docs/glossary.md'], ['static', 'test-part']],
    [WINDOWS_CODE, ['static', 'test-part', ...WINDOWS]],
    [['mystery.bin'], ['static']],
  ] as const) {
    const scenario = { eventName: 'pull_request', changes } as const;
    const results = await run(scenario);
    assert.deepEqual(jobsThatRan(results), ['ci-gate', 'plan', ...jobs].sort(), changes.join());
    assert.equal(results['ci-gate'], 'success');
    for (const job of jobs)
      assert.equal((await run({ ...scenario, failing: [job] }))['ci-gate'], 'failure', job);
  }
});

test('run: a cancelled run reaches the gate, never a skipped one; a cancelled merge group is red', async () => {
  const group = await run({ eventName: 'merge_group', cancelled: true });
  assert.deepEqual(jobsThatRan(group), ['ci-gate', 'plan']);
  assert.equal(group['ci-gate'], 'failure');
  const admission = await run({ eventName: 'pull_request', changes: PRODUCT, cancelled: true });
  assert.deepEqual(jobsThatRan(admission), ['ci-gate', 'plan']);
  assert.equal(admission['ci-gate'], 'failure');
});

test('run: a draft runs nothing, not even the gate', async () => {
  const results = await run({ eventName: 'pull_request', draft: true });
  for (const name of JOBS.keys()) assert.equal(results[name], 'skipped', name);
});

// Independent release fixture. Build both trees by hand. Do not call the version tool.
function versionFixture() {
  const files = new Map<string, string>();
  const manifests = ['cli', ...Array.from({ length: 24 }, (_, i) => 'lib-' + i)].map(
    (name) => 'packages/' + name + '/package.json',
  );
  const changes = [...manifests, 'CHANGELOG.md', 'pnpm-lock.yaml'];
  for (const [rev, version] of [
    [BASE, '2.0.0'],
    [SHA, '2.0.1'],
  ] as const) {
    for (const [index, path] of manifests.entries()) {
      const record =
        index === 0
          ? {
              name: 'temrax',
              version,
              dependencies: { '@temrax/lib-0': 'workspace:' + version, external: '1.0.0' },
            }
          : { name: '@temrax/lib-' + (index - 1), version };
      files.set(rev + ':' + path, JSON.stringify(record, null, 2) + '\n');
    }
    files.set(rev + ':pnpm-lock.yaml', '        specifier: workspace:' + version + '\n');
    files.set(
      rev + ':CHANGELOG.md',
      (rev === SHA ? '## 2.0.1\n\nFix installation.\n\n' : '') + '## 2.0.0\n',
    );
  }
  let mode = '100644';
  const read = async (args: string[]) => {
    if (args[0] === 'diff-tree')
      return changes
        .map((path) => ':100644 ' + mode + ' ' + BASE + ' ' + SHA + ' M\0' + path + '\0')
        .join('');
    if (args[0] === 'ls-tree') return manifests.join('\0') + '\0';
    return files.get(args.at(-1)!)!;
  };
  return {
    changes,
    files,
    manifests,
    read,
    chmod: () => {
      mode = '100755';
    },
    versionOnly: async (base: string, head: string) =>
      (await versionDiff(read, base, head)) !== null,
  };
}

test('patch recognition requires a strictly increasing version on the same line', async () => {
  const { patchAfter } = await import('../../packages/verify/src/version-diff.ts');
  assert.equal(patchAfter('3.0.1', '3.0.1'), false);
  for (const [before, after, expected] of [
    ['3.0.0', '3.0.1', true],
    ['3.0.0', '3.1.1', false],
    ['3.0.0', '4.0.1', false],
    ['3.0.10', '3.0.9', false],
    ['3.0.9', '3.0.10', true],
  ] as const) {
    const f = versionFixture();
    for (const [key, value] of f.files)
      f.files.set(key, value.replaceAll('2.0.0', before).replaceAll('2.0.1', after));
    assert.equal(await f.versionOnly(BASE, SHA), expected, before + ' to ' + after);
  }
});

test('a missing head object or duplicate input retains ordinary checks', async () => {
  const f = versionFixture();
  const path = 'packages/lib-0/package.json';
  const key = SHA + ':' + path;
  const unavailable = async (args: string[]) => {
    if (args[0] === 'cat-file' && args.at(-1) === key) throw new Error('missing object');
    return f.read(args);
  };
  assert.equal(await versionDiff(unavailable, BASE, SHA), null);

  // The last value is correct, so parsing JSON alone would hide the earlier value.
  const duplicate = versionFixture();
  duplicate.files.set(key, duplicate.files.get(key)!.replace('{', '{"version":"9.9.9",'));
  assert.equal(await duplicate.versionOnly(BASE, SHA), false);

  // Leave the distinct public name count at 25. Both manifests would otherwise match.
  const names = versionFixture();
  const copy = 'packages/copy/package.json';
  names.manifests.push(copy);
  names.changes.push(copy);
  for (const rev of [BASE, SHA])
    names.files.set(rev + ':' + copy, names.files.get(rev + ':' + path)!);
  assert.equal(await names.versionOnly(BASE, SHA), false);

  const repeated = async (args: string[]) => {
    const data = await f.read(args);
    return args[0] === 'diff-tree'
      ? data + ':100644 100644 ' + BASE + ' ' + HEAD + ' M\0' + path + '\0'
      : data;
  };
  assert.equal(await versionDiff(repeated, BASE, SHA), null);
});

test('only mechanical version references may change in the README', async () => {
  const f = versionFixture();
  f.changes.push('README.md');
  f.files.set(BASE + ':README.md', '2.0.0 [2.0.0](CHANGELOG.md#200)\n');
  const next = '2.0.1 [2.0.1](CHANGELOG.md#201)\n';
  f.files.set(SHA + ':README.md', next);
  assert.equal(await f.versionOnly(BASE, SHA), true);
  f.files.set(SHA + ':README.md', next + 'Another change.\n');
  assert.equal(await f.versionOnly(BASE, SHA), false);
});

test('only a pure version change removes product jobs, including in the merge group', async () => {
  const fixture = versionFixture();
  const settings = { ...fixture, verified: true };
  const pr = { ...settings, eventName: 'pull_request' } as const;
  const group = { ...settings, eventName: 'merge_group' } as const;
  assert.deepEqual(jobsThatRan(await run(pr)), ['ci-gate', 'plan']);
  const result = await run(group);
  assert.equal(result['ci-gate'], 'success');
  assert.deepEqual(jobsThatRan(result), ['ci-gate', 'plan', 'secrets', 'static']);
  assert.equal(result['static: Check release workflows'], 'ran');
  for (const step of ['Install dependencies', 'Check formatting', TYPES])
    assert.equal(result['static: ' + step], 'skipped');
  assert.equal((await run({ ...group, dropOutputs: ['version-only'] }))['ci-gate'], 'failure');
  assert.equal((await run({ ...group, failing: ['static'] }))['ci-gate'], 'failure');
  fixture.changes.push('packages/toy/src/toy.ts');
  assert.deepEqual(jobsThatRan(await run(pr)), ['ci-gate', 'plan', 'static', 'test-part']);
  assert.deepEqual(jobsThatRan(await run(group)), ['ci-gate', 'plan', ...BESIDE_VERIFIER].sort());
});

test('a lock resolution, extra file, script, stale pin, lost history or mode change keeps normal selection', async () => {
  for (const file of [
    'package.json',
    'docs/readme.md',
    '.github/workflows/release.yml',
    'packages/cli/src/main.ts',
  ]) {
    const f = versionFixture();
    f.changes.push(file);
    assert.equal(await f.versionOnly(BASE, SHA), false);
  }
  const f = versionFixture();
  assert.equal(await f.versionOnly(BASE, SHA), true);
  for (const [path, from, to] of [
    ['pnpm-lock.yaml', '\n', '\nversion: link:../elsewhere\n'],
    ['packages/cli/package.json', 'workspace:2.0.1', 'workspace:2.0.0'],
    ['packages/cli/package.json', '"version"', '"scripts": {}, "version"'],
    ['packages/cli/package.json', '"external": "1.0.0"', '"external": "1.0.1"'],
    ['packages/lib-0/package.json', '2.0.1', '2.0.0'],
    ['packages/lib-0/package.json', '2.0.1', '2.0.2'],
    ['packages/lib-0/package.json', '{', ''],
    ['CHANGELOG.md', '## 2.0.1', '## missing'],
    ['CHANGELOG.md', '## 2.0.0', '## prior'],
  ] as const) {
    const key = SHA + ':' + path,
      original = f.files.get(key)!;
    assert.ok(original.includes(from), path);
    f.files.set(key, original.replace(from, to));
    assert.equal(await f.versionOnly(BASE, SHA), false);
    f.files.set(key, original);
  }
  f.chmod();
  assert.equal(await f.versionOnly(BASE, SHA), false);
  const absent = versionFixture();
  absent.changes.length = 0;
  assert.equal(await absent.versionOnly(BASE, SHA), false);
});

test('run: Markdown alone runs the format check and its contract test, no type check and no gitleaks', async () => {
  const scenario = { eventName: 'pull_request', changes: ['docs/glossary.md'] } as const;
  const results = await run(scenario);
  assert.equal(results['static: Check formatting'], 'ran');
  assert.equal(results[`static: ${TYPES}`], 'skipped');
  assert.equal(results[`test-part: ${GITLEAKS}`], 'skipped');
  // Everything else keeps the type check, and a hook-side test installs gitleaks.
  const settings = await run({ ...scenario, changes: ['.github/settings.json'] });
  assert.equal(settings[`static: ${TYPES}`], 'ran');
  const hookSide = await run({ ...scenario, changes: ['scripts/checked-gh.ts'] });
  assert.equal(hookSide[`test-part: ${GITLEAKS}`], 'ran');
  assert.equal(hookSide['ci-gate'], 'success');
});

// ---- The run lines -----------------------------------------------------------------------------

const REPORTERS =
  '--test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/ci/test-file-times-reporter.ts --test-reporter-destination=stdout';

test('ci.yml: the plan reads the whole history, and test-part runs the matrix of the plan', () => {
  assert.match(JOBS.get('plan')!.block, /\n {10}fetch-depth: 0\n {10}persist-credentials: false\n/);
  const part = JOBS.get('test-part')!.block;
  // The fallback only keeps a skipped job readable: part 0 of 0 would fail if it ever ran.
  assert.ok(
    part.includes(
      `      matrix: \${{ fromJSON(needs.plan.outputs.test-matrix || '{"line":["26"],"part":[0],"parts":[0]}') }}\n`,
    ),
  );
  assert.ok(
    part.includes(
      "          node-version: ${{ matrix.line == '24.12' && '24.12.0' || '26.13.1' }}\n",
    ),
  );
  assert.ok(part.includes('          TEST_PLAN: ${{ needs.plan.outputs.contract }}\n'));
  assert.ok(part.includes('          WINDOWS_PARTS: ${{ needs.plan.outputs.windows-parts }}\n'));
  assert.ok(
    part.includes('test "$(node -p \'require("./package.json").scripts.test\')" = "$expected"'),
  );
  assert.ok(
    part.includes(
      [
        '          node scripts/ci/linux-part.ts ${{ matrix.part }} "${patterns[@]}" > "$RUNNER_TEMP/test-args"',
        '          mapfile -t args < "$RUNNER_TEMP/test-args"',
        '          test "${#args[@]}" -gt 0',
        `          node --test --test-concurrency=${TEST_CONCURRENCY} ${REPORTERS} "\${args[@]}"`,
      ].join('\n'),
    ),
  );
  // The lowest line runs only with the whole suite, so the trace runs once there and in no pull request.
  assert.equal(
    stepsOf(JOBS.get('test-part')!).get('Trace the offline mechanics suite'),
    "matrix.line == '24.12' && matrix.part == 1",
  );
});

test('ci.yml: windows-test-part runs the parts of the plan at the concurrency the balance models', () => {
  const part = JOBS.get('windows-test-part')!.block;
  assert.ok(
    part.includes(
      `      matrix: \${{ fromJSON(needs.plan.outputs.windows-matrix || '{"part":[0],"parts":[0]}') }}\n`,
    ),
  );
  assert.ok(part.includes('          WINDOWS_GROUP: ${{ needs.plan.outputs.windows-group }}\n'));
  assert.match(part, /\n {10}fetch-depth: 2\n {10}persist-credentials: false\n/);
  assert.ok(part.includes('          WINDOWS_PARTS: ${{ needs.plan.outputs.windows-parts }}\n'));
  // The spec reporter keeps the console readable and a failing test visible; the second reporter
  // adds one line per test file, which scripts/ci/windows-times.ts reads back.
  assert.ok(
    part.includes(
      `          $files = @(node scripts/ci/windows-parts.ts part \${{ matrix.part }})\n          if ($LASTEXITCODE -ne 0 -or $files.Count -eq 0) { exit 1 }\n          node --test --test-concurrency=${TEST_CONCURRENCY} ${REPORTERS} @files\n          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n`,
    ),
  );
  // One way to run the parts: no shard fallback, no second `node --test` line.
  assert.equal(part.split('node --test').length - 1, 1);
  assert.equal(TEST_CONCURRENCY, 3);
});

// ---- The pnpm of the Windows jobs: pinned release, checked digest ------------------------------

const PNPM_STEP = 'Install the pinned pnpm with a checked digest';
const PNPM_ACTION = 'pnpm/action-setup@';

/** The text of a named step of a job, up to the next step. */
function stepText(block: string, name: string): string {
  const parts = block.split(`      - name: ${name}\n`);
  assert.equal(parts.length, 2, `${name} is a step of the job exactly once`);
  return (parts[1] ?? '').split('\n      - ')[0] ?? '';
}

test('ci.yml: both Windows jobs reuse only the pinned pnpm archive and verify it on a hit', () => {
  for (const job of ['windows-test-part', 'windows-proof']) {
    const block = JOBS.get(job)!.block;
    const name = 'Cache the pnpm archive';
    const cache = stepText(block, name);
    assert.ok(block.indexOf(name) < block.indexOf(PNPM_STEP));
    assert.match(cache, /uses: actions\/cache@[a-f0-9]{40} /u);
    assert.ok(cache.includes('path: ${{ runner.temp }}/pnpm-win32-x64.zip\n'));
    assert.ok(
      cache.includes(
        'key: pnpm-win32-x64-${{ env.PNPM_VERSION }}-${{ env.PNPM_WIN32_X64_SHA256 }}',
      ),
    );
    const install = stepText(block, PNPM_STEP);
    assert.ok(install.includes('if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {'));
    assert.match(install, /curl\.exe[^\n]*\n[^]*?\n          \}\n          if \(\(Get-FileHash/u);
  }
});

test('ci.yml: both Linux users verify the Gitleaks archive after a cache hit or a download', () => {
  for (const job of ['test-part', 'secrets']) {
    const block = JOBS.get(job)!.block;
    const name = 'Cache the Gitleaks archive';
    const step = job === 'test-part' ? GITLEAKS : 'Install gitleaks with a checked digest';
    const cache = stepText(block, name);
    assert.ok(block.indexOf(name) < block.indexOf(step));
    assert.equal(stepsOf(JOBS.get(job)!).get(name), stepsOf(JOBS.get(job)!).get(step));
    assert.match(cache, /uses: actions\/cache@[a-f0-9]{40} /u);
    assert.ok(
      cache.includes(
        'path: ${{ runner.temp }}/gitleaks_${{ env.GITLEAKS_VERSION }}_linux_x64.tar.gz\n',
      ),
    );
    assert.ok(
      cache.includes(
        'key: gitleaks-linux-x64-${{ env.GITLEAKS_VERSION }}-${{ env.GITLEAKS_SHA256 }}',
      ),
    );
    const install = stepText(block, step);
    assert.ok(install.includes('if [[ ! -f "$RUNNER_TEMP/$archive" ]]; then\n            curl '));
    assert.ok(
      install.includes(
        'fi\n          echo "${GITLEAKS_SHA256}  $RUNNER_TEMP/$archive" | sha256sum --check --strict\n          tar ',
      ),
    );
  }
});

test('ci.yml: the Windows jobs install the pinned pnpm from its release; version and digest are workflow constants', () => {
  const constant = (name: string) => new RegExp(`\\n {2}${name}: (\\S+)\\n`).exec(CI)?.[1];
  const version = constant('PNPM_VERSION');
  const digest = constant('PNPM_WIN32_X64_SHA256');
  // The constant is the version package.json pins, so there is one pnpm in the repository.
  const pinned = (
    JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { packageManager: string }
  ).packageManager;
  assert.equal(pinned, `pnpm@${version}`);
  assert.match(digest ?? '', /^[0-9a-f]{64}$/);

  const steps = [];
  for (const name of ['windows-test-part', 'windows-proof']) {
    const block = JOBS.get(name)!.block;
    assert.ok(!block.includes(PNPM_ACTION), `${name} does not use pnpm/action-setup`);
    const whole = stepText(block, PNPM_STEP);
    steps.push(whole);
    // What the step runs: its comments say nothing about a check that is not made.
    const step = whole
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    // The version and the digest are read from the constants, never written into the step.
    assert.ok(!step.includes(version!) && !step.includes(digest!), `${name}: constants only`);
    assert.match(step, /(^|\n) {8}shell: pwsh\n/);
    assert.ok(step.includes('/releases/download/v$env:PNPM_VERSION/pnpm-win32-x64.zip'));
    // A mismatch stops the step before the archive is unpacked or put on the PATH.
    const check = step.indexOf(
      '(Get-FileHash -Algorithm SHA256 -Path $archive).Hash.ToLowerInvariant() -ne $env:PNPM_WIN32_X64_SHA256) { throw',
    );
    assert.ok(check > 0, `${name}: the digest is compared and a mismatch throws`);
    assert.ok(check < step.indexOf('tar.exe'), `${name}: checked before unpacking`);
    // A package test starts `pnpm.cmd`, which the standalone program does not bring.
    const shim = step.indexOf('pnpm.cmd');
    assert.ok(step.indexOf('tar.exe') < shim, `${name}: the pnpm.cmd shim after unpacking`);
    assert.ok(step.includes(`'@"%~dp0pnpm.exe" %*'`), `${name}: the shim runs the unpacked pnpm`);
    assert.ok(shim < step.indexOf('GITHUB_PATH'), `${name}: PATH comes last`);
    // The pnpm is there before anything installs with it.
    const at = (text: string) => block.indexOf(text);
    assert.ok(at(PNPM_STEP) < at('pnpm install --frozen-lockfile'), `${name}: pnpm first`);
  }
  assert.equal(steps[0], steps[1], 'both Windows jobs run the same step');
  // The Linux jobs keep the action.
  for (const name of ['static', 'test-part', 'resources-docker', 'synthetic-suite'])
    assert.ok(JOBS.get(name)!.block.includes(PNPM_ACTION), `${name} keeps pnpm/action-setup`);
});

// ---- main-audit.yml --------------------------------------------------------------------------

test('main-audit.yml scans with the gitleaks pin of ci.yml, scopes incrementally or full, and drops no run', () => {
  for (const pin of ['GITLEAKS_VERSION', 'GITLEAKS_SHA256']) {
    const value = (text: string) => new RegExp(`\\n {2}${pin}: (\\S+)\\n`).exec(text)?.[1];
    assert.ok(value(AUDIT) !== undefined && value(AUDIT) === value(CI), pin);
  }
  assert.match(AUDIT, /\non:\n {2}push:\n {4}branches:\n {6}- main\n\n/);
  assert.doesNotMatch(AUDIT, /^ *concurrency:/m);
  assert.match(AUDIT, /fetch-depth: 0/);
  assert.match(AUDIT, /\n {6}- name: Verify the checked-out commit\n/);
  assert.match(
    AUDIT,
    /\n {6}- name: Determine audit scope\n {8}id: scope\n {8}env:\n {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}\n {8}run: node scripts\/ci\/main-audit-range\.ts\n/,
  );
  // Both scans use the same range output when set and fall back to the full history when empty.
  assert.match(AUDIT, /--log-opts="\$AUDIT_RANGE" \./);
  assert.match(
    AUDIT,
    /PATH="\$RUNNER_TEMP:\$PATH" node \.githooks\/temrax-hook\.ts scan-history "\$AUDIT_RANGE"/,
  );
  assert.match(
    AUDIT,
    /PATH="\$RUNNER_TEMP:\$PATH" node \.githooks\/temrax-hook\.ts scan-history HEAD/,
  );
});

test('main-audit.yml always runs on GitHub: it needs no slot and ignores the variable', () => {
  assert.deepEqual(
    [...AUDIT.matchAll(/^ +runs-on: (.+)$/gm)].map((match) => match[1]),
    ['ubuntu-latest'],
  );
  assert.ok(!/CI_RUNNER|ubicloud/.test(AUDIT));
});

test('main-audit.yml is the tripwire of the queue: it proves the rules on every push, after a failed scan too', () => {
  assert.ok(
    AUDIT.includes(
      [
        '      - name: Prove the merge queue is the only path into main',
        '        # Runs after a failed scan too, so one run shows both results.',
        '        if: ${{ !cancelled() }}',
        '        env:',
        '          GITHUB_TOKEN: ${{ github.token }}',
        '        run: node scripts/ci/queue-rules.ts',
        '',
      ].join('\n'),
    ),
  );
  // Node is set up before the first step that may fail, so the later steps can run.
  assert.ok(AUDIT.indexOf('actions/setup-node@') < AUDIT.indexOf('Install gitleaks'));
  assert.match(AUDIT, /\n {4}permissions:\n {6}contents: read\n {4}steps:/);
});

test('a dispatch to a PR branch fails the gate before any tests run', async () => {
  const result = await run({ eventName: 'workflow_dispatch', ref: 'refs/heads/topic' });
  assert.deepEqual(jobsThatRan(result), ['ci-gate', 'plan']);
  assert.equal(result['ci-gate'], 'failure');
});

for (const eventName of ['schedule', 'workflow_dispatch'] as const) {
  test(`${eventName} runs both full suites and the Windows proof`, async () => {
    const jobs = ['test-part', ...WINDOWS];
    const full = await run({ eventName });
    assert.deepEqual(jobsThatRan(full), ['ci-gate', 'plan', ...jobs].sort());
    assert.equal(full['ci-gate'], 'success');
    assert.equal(full[`test-part: ${GITLEAKS}`], 'ran');
    for (const job of jobs)
      assert.equal((await run({ eventName, failing: [job] }))['ci-gate'], 'failure');
  });
}

test('fullWindowsParts applies only to full-suite merge_group; pull requests stay capped at 36 and gate enforces both', async () => {
  const bigFiles = Array.from(
    { length: 120 },
    (_, i) => `packages/toy/test/f${String(i).padStart(3, '0')}.test.ts`,
  );
  const bigTree: RepositoryTree = {
    files: ['packages/toy/src/windows/job.ts', ...bigFiles],
    read: (file) =>
      file === 'temrax.config.json' ? '{"schemaVersion":1}' : "import '../src/windows/job.ts';",
  };
  const bigSources = (verified = true): PlanSources => ({
    ...sourcesFor({
      eventName: 'merge_group',
      verified,
      changes: ['packages/toy/src/windows/job.ts'],
    }),
    tree: () => bigTree,
  });
  const groupEvent = {
    merge_group: { base_ref: 'refs/heads/main', base_sha: BASE, head_sha: SHA },
  };
  const prEvent = {
    pull_request: { number: 7, draft: false, head: { sha: HEAD }, base: { sha: BASE } },
  };

  // Default (unset/empty) stays <= 36; valid explicit '48' gives 48 parts on full merge_group and passes gate.
  const defGroup = await plan(
    { sha: SHA, eventName: 'merge_group', event: groupEvent, fullWindowsParts: '' },
    bigSources(),
  );
  assert.ok((defGroup.windowsParts?.length ?? 0) <= MAX_PARTS.windows);
  const exactGroup = await plan(
    { sha: SHA, eventName: 'merge_group', event: groupEvent, fullWindowsParts: '48' },
    bigSources(),
  );
  assert.equal(exactGroup.windowsParts?.length, 48);
  assert.equal(typeof readContract(JSON.stringify(exactGroup)), 'object');
  assert.deepEqual(exactGroup.reasons, defGroup.reasons);

  // Invalid values ('61', ' 48', 'x') stop nothing: full merge_group falls back to the ordinary plan
  // with one summary line noting the ignored value; non-full events stay identical with no note.
  const prEmpty = await plan(
    { sha: SHA, eventName: 'pull_request', event: prEvent, repositoryId: 1, fullWindowsParts: '' },
    bigSources(false),
  );
  const prPlan = await plan(
    {
      sha: SHA,
      eventName: 'pull_request',
      event: prEvent,
      repositoryId: 1,
      fullWindowsParts: '48',
    },
    bigSources(false),
  );
  assert.deepEqual(prPlan, prEmpty);
  assert.ok((prPlan.windowsParts?.length ?? 0) <= MAX_PARTS.windows);

  const emptyByEvent = new Map<string, Awaited<ReturnType<typeof plan>>>();
  for (const eventName of ['schedule', 'workflow_dispatch'] as const) {
    const emptyPlan = await plan(
      { sha: SHA, eventName, ref: 'refs/heads/main', event: {}, fullWindowsParts: '' },
      bigSources(false),
    );
    emptyByEvent.set(eventName, emptyPlan);
    const fullPlan = await plan(
      { sha: SHA, eventName, ref: 'refs/heads/main', event: {}, fullWindowsParts: '48' },
      bigSources(false),
    );
    assert.deepEqual(fullPlan, emptyPlan, eventName);
    assert.ok((fullPlan.windowsParts?.length ?? 0) <= MAX_PARTS.windows, eventName);
  }

  for (const bad of ['61', ' 48', 'x']) {
    const fallback = await plan(
      { sha: SHA, eventName: 'merge_group', event: groupEvent, fullWindowsParts: bad },
      bigSources(),
    );
    assert.deepEqual({ ...fallback, reasons: defGroup.reasons }, defGroup, bad);
    assert.equal(fallback.reasons.length, defGroup.reasons.length + 1, bad);
    const note = fallback.reasons.at(-1)!;
    assert.ok(note.includes(JSON.stringify(bad)) && note.includes('was not used'), note);
    assert.equal(typeof readContract(JSON.stringify(fallback)), 'object', bad);

    // Pull request, schedule, and workflow_dispatch stay identical to empty with no note.
    assert.deepEqual(
      await plan(
        {
          sha: SHA,
          eventName: 'pull_request',
          event: prEvent,
          repositoryId: 1,
          fullWindowsParts: bad,
        },
        bigSources(false),
      ),
      prEmpty,
      `pull_request ${bad}`,
    );
    for (const eventName of ['schedule', 'workflow_dispatch'] as const) {
      assert.deepEqual(
        await plan(
          { sha: SHA, eventName, ref: 'refs/heads/main', event: {}, fullWindowsParts: bad },
          bigSources(false),
        ),
        emptyByEvent.get(eventName),
        `${eventName} ${bad}`,
      );
    }
  }

  // Oversized invalid CI_FULL_WINDOWS_PARTS (e.g. 32,768 quotes) stays bounded in reasons and
  // keeps CI_OUT_CONTRACT well below Linux's 131,072-byte per-string environment limit.
  const hugeBad = '"'.repeat(32_768);
  const hugeFallback = await plan(
    { sha: SHA, eventName: 'merge_group', event: groupEvent, fullWindowsParts: hugeBad },
    bigSources(),
  );
  assert.deepEqual({ ...hugeFallback, reasons: defGroup.reasons }, defGroup);
  const hugeNote = hugeFallback.reasons.at(-1)!;
  assert.ok(hugeNote.includes('was not used') && hugeNote.includes('...'), hugeNote);
  assert.ok(hugeNote.length < 300, `note length ${hugeNote.length}`);
  const hugeOut = Object.fromEntries(
    outputLines(hugeFallback).map((line) => {
      const i = line.indexOf('=');
      return [line.slice(0, i), line.slice(i + 1)];
    }),
  );
  const hugeNeeds = {
    plan: { result: 'success', outputs: hugeOut },
    ...Object.fromEntries(
      OBLIGATIONS.map((name) => [
        name,
        { result: hugeFallback.jobs[name] ? 'success' : 'skipped', outputs: {} },
      ]),
    ),
  };
  const hugeEnv = gateEnvironment(hugeNeeds);
  for (const [name, value] of Object.entries(hugeEnv)) {
    const bytes = Buffer.byteLength(name + '=' + value) + 1;
    assert.ok(bytes * 2 < 131072, `${name} ${bytes} bytes`);
  }
  assert.equal(judge(needsFromEnvironment(hugeEnv), 'merge_group', SHA).passed, true);

  // Gate keeps the simple boundary by event: > 36 Windows parts are refused on pull_request,
  // schedule and workflow_dispatch, accepted up to MAX_MERGE_GROUP_WINDOWS_PARTS on merge_group,
  // and refused above MAX_MERGE_GROUP_WINDOWS_PARTS even on merge_group.
  const overDefault = bigFiles.slice(0, MAX_PARTS.windows + 1).map((f) => [f]);
  const fullNeeds = (contract: typeof exactGroup) => {
    const out = Object.fromEntries(
      outputLines(contract).map((line) => {
        const i = line.indexOf('=');
        return [line.slice(0, i), line.slice(i + 1)];
      }),
    );
    return JSON.stringify({
      plan: { result: 'success', outputs: out },
      ...Object.fromEntries(
        OBLIGATIONS.map((name) => [name, { result: contract.jobs[name] ? 'success' : 'skipped' }]),
      ),
    });
  };
  assert.equal(judge(fullNeeds(exactGroup), 'merge_group', SHA).passed, true);
  const pr37 = { ...prPlan, windowsParts: overDefault };
  assert.equal(typeof readContract(JSON.stringify(pr37)), 'string');
  assert.equal(judge(fullNeeds(pr37), 'pull_request', SHA).passed, false);
  assert.equal(
    typeof readContract(
      JSON.stringify({
        ...exactGroup,
        event: 'workflow_dispatch',
        jobs: { ...exactGroup.jobs, 'test-part': true, secrets: false },
        linuxParts: [bigFiles],
        windowsParts: overDefault,
      }),
    ),
    'string',
  );
  const overMerge = bigFiles.slice(0, MAX_MERGE_GROUP_WINDOWS_PARTS + 1).map((f) => [f]);
  assert.equal(
    typeof readContract(JSON.stringify({ ...exactGroup, windowsParts: overMerge })),
    'string',
  );
  // ci.yml wires CI_FULL_WINDOWS_PARTS only into plan with an empty default (nothing switched on).
  assert.equal(CI.split('vars.CI_FULL_WINDOWS_PARTS').length - 1, 1);
  assert.ok(
    JOBS.get('plan')!.block.includes(
      "          CI_FULL_WINDOWS_PARTS: ${{ vars.CI_FULL_WINDOWS_PARTS || '' }}\n",
    ),
  );
});
