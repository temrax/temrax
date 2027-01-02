import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { processHost, type Host } from '../src/host.ts';
import { formatHumanAnswer, isHumanAnswerTarget } from '../src/human-answer.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { recordingTerminal } from './support/progress.ts';
import { makeHost } from './support/world.ts';

function cleanHumanEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const copy = { ...env };
  for (const key of [
    'CI',
    'GITHUB_ACTIONS',
    'GITLAB_CI',
    'BUILDKITE',
    'CIRCLECI',
    'JENKINS_URL',
    'CLAUDECODE',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_THREAD_ID',
    'CODEX_SANDBOX',
    'ANTIGRAVITY_CONVERSATION_ID',
    'TEMRAX_BACKGROUND_OBSERVE',
  ]) {
    delete copy[key];
  }
  return copy;
}

function interactiveHost(
  base: Host,
  overrides: Partial<Host> = {},
): {
  readonly host: Host;
  readonly shown: string[];
} {
  const term = recordingTerminal();
  return {
    shown: term.shown,
    host: {
      ...base,
      environment: cleanHumanEnv(base.environment),
      stdoutTty: true,
      terminal: () => term.terminal,
      ...overrides,
    },
  };
}

test('V1.503: formatHumanAnswer turns deliver and verify JSON into readable lines covering outcome, tests, next steps, and reports', () => {
  const merged = formatHumanAnswer(
    JSON.stringify({
      command: 'deliver',
      exit: 0,
      outcome: 'merged',
      message:
        'Verified: 2 of 2 criteria, checked by tests. All 10 tests passed on commit abc1234. Pull request #59 is merged into main.',
      report: {
        status: 'reported',
        where: 'local Git ref refs/temrax/reports/59 (not a pull request comment)',
      },
      next: {
        note: 'Your main checkout still sits behind origin/main: run `git pull --ff-only origin main`.',
      },
    }),
  );
  assert.deepEqual(merged.split('\n'), [
    'Verified: 2 of 2 criteria, checked by tests. All 10 tests passed on commit abc1234. Pull request #59 is merged into main.',
    'Next: Your main checkout still sits behind origin/main: run `git pull --ff-only origin main`.',
    'Report: local Git ref refs/temrax/reports/59 (not a pull request comment)',
  ]);

  const red = formatHumanAnswer(
    JSON.stringify({
      command: 'deliver',
      exit: 1,
      outcome: 'blocked',
      stage: 'execution',
      reason: 'red_evidence',
      hint: 'A test failed; its name stands under "failures". Nothing was merged. Repair the cause, commit, push and run Temrax again.',
      failures: [
        {
          step: 'node',
          failed: ['\u001b[31mCLI splits bill evenly\u001b[0m'],
          problems: ['Expected 99.99 EUR, received 25.00 EUR'],
          details: '/state/verify/evidence/b9/abcdef',
        },
      ],
    }),
  );
  assert.deepEqual(red.split('\n'), [
    'deliver: blocked (red_evidence, execution).',
    'Failed (node): CLI splits bill evenly',
    '  Expected 99.99 EUR, received 25.00 EUR',
    'Next: A test failed. Nothing was merged. Repair the cause, commit, push and run Temrax again.',
    'Report: /state/verify/evidence/b9/abcdef',
  ]);
  assert.ok(!red.includes('\u001b'), 'ANSI escape sequences must be stripped');

  const verifyPassed = formatHumanAnswer(
    JSON.stringify({
      command: 'verify',
      operation: 'run',
      exit: 0,
      outcome: 'passed',
      green: 'a'.repeat(64),
    }),
  );
  assert.deepEqual(verifyPassed.split('\n'), ['verify run: passed.', `Green: ${'a'.repeat(64)}`]);

  const openCriteria = formatHumanAnswer(
    JSON.stringify({
      command: 'deliver',
      exit: 1,
      outcome: 'blocked',
      reason: 'criterion_missing',
      hint: 'Report the measured value in the test.',
      proof: {
        state: 'open',
        criteria: [
          { id: 'tax-total', state: 'proven' },
          { id: 'split-even', state: 'missing' },
        ],
      },
    }),
  );
  assert.deepEqual(openCriteria.split('\n'), [
    'deliver: blocked (criterion_missing).',
    'Criteria: split-even (missing)',
    'Next: Report the measured value in the test.',
  ]);
});

test('V1.503: programs, pipes, CI, agent clients, and plumbing verify ops receive exact JSON bytes; only interactive human TTYs get readable lines', async (t) => {
  const world = makeHost(t);
  const { host: humanHost } = interactiveHost(world.host);

  // Valid interactive human TTY cases.
  assert.equal(isHumanAnswerTarget(humanHost, 'deliver', []), true);
  assert.equal(isHumanAnswerTarget(humanHost, 'verify', ['run']), true);
  assert.equal(isHumanAnswerTarget(humanHost, 'verify', ['check']), true);
  assert.equal(isHumanAnswerTarget(humanHost, 'verify', ['plan']), true);

  // Refusals: every non-human / non-TTY / CI / client / plumbing / other-command boundary stays false.
  assert.equal(isHumanAnswerTarget({ ...humanHost, stdoutTty: false }, 'deliver', []), false);
  assert.equal(isHumanAnswerTarget({ ...humanHost, stdoutTty: undefined }, 'deliver', []), false);
  assert.equal(isHumanAnswerTarget({ ...humanHost, terminal: () => null }, 'deliver', []), false);
  assert.equal(
    isHumanAnswerTarget({ ...humanHost, environment: { CI: 'true' } }, 'deliver', []),
    false,
  );
  assert.equal(
    isHumanAnswerTarget({ ...humanHost, environment: { GITHUB_ACTIONS: 'true' } }, 'verify', [
      'run',
    ]),
    false,
  );
  assert.equal(
    isHumanAnswerTarget({ ...humanHost, environment: { CLAUDECODE: '1' } }, 'deliver', []),
    false,
  );
  assert.equal(
    isHumanAnswerTarget(
      { ...humanHost, environment: { CODEX_SANDBOX: 'seatbelt' } },
      'deliver',
      [],
    ),
    false,
  );
  assert.equal(
    isHumanAnswerTarget(
      {
        ...humanHost,
        environment: { ANTIGRAVITY_CONVERSATION_ID: '0e1d2c3b-4a59-4687-9a5b-000000000003' },
      },
      'verify',
      ['check'],
    ),
    false,
  );
  assert.equal(
    isHumanAnswerTarget(
      { ...humanHost, environment: { CODEX_THREAD_ID: '0e1d2c3b-4a59-4687-9a5b-000000000002' } },
      'deliver',
      [],
    ),
    false,
  );
  assert.equal(isHumanAnswerTarget(humanHost, 'verify', ['queue-run']), false);
  assert.equal(isHumanAnswerTarget(humanHost, 'verify', ['ci-shard']), false);
  assert.equal(isHumanAnswerTarget(humanHost, 'doctor', []), false);

  // Live CLI run: compare exact stdout bytes across pipe, CI, client, and interactive human terminal.
  const runOnce = async (argv: readonly string[], overrides: Partial<Host>) => {
    const w = makeHost(t);
    const { host, shown } = interactiveHost(w.host, overrides);
    const exit = await run(argv, host);
    return { exit, out: w.lines.at(-1)!, shown };
  };

  for (const argv of [
    ['deliver', '--bad-flag'],
    ['verify', 'run', '--bad-flag'],
  ] as const) {
    const baseline = await runOnce(argv, { stdoutTty: false, terminal: () => null });
    assert.equal(baseline.exit, EXIT.refused);
    assert.equal(JSON.parse(baseline.out).refusal, 'invalid_option');

    // Pipe (stdin+stderr TTY, stdout piped), CI in PTY, and agent client in PTY get exact same bytes.
    for (const [label, overrides] of [
      ['pipe', { stdoutTty: false }],
      ['CI', { environment: { CI: 'true' } }],
      ['client', { environment: { CLAUDECODE: '1' } }],
    ] as const) {
      const got = await runOnce(argv, overrides);
      assert.equal(got.exit, baseline.exit, label);
      assert.equal(got.out, baseline.out, `${label} must receive byte-for-byte identical JSON`);
    }

    // Interactive human terminal gets readable plain text (not JSON) with the same exit code.
    const human = await runOnce(argv, {});
    assert.equal(human.exit, baseline.exit);
    assert.throws(() => JSON.parse(human.out));
    assert.match(human.out, /unknown option|--bad-flag/iu);
  }
});

test('V1.503: interactive verify check prints readable lines once on stdout without duplicating them on stderr; piped verify check keeps exact JSON', async (t) => {
  const world = makeHost(t);
  const repo = join(world.root, 'demo');
  mkdirSync(join(repo, 'test'), { recursive: true });
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }) + '\n',
  );
  writeFileSync(
    join(repo, 'test/demo.test.mjs'),
    "import test from 'node:test';\ntest('ok', () => {});\n",
  );
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 7, operation: { mode: 'single-user' } }) + '\n',
  );
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['add', '--all']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init']);

  // Piped verify check (default test host): exact JSON on stdout.
  const pipeWorld = makeHost(t);
  const pipeExit = await run(['verify', 'check', '--repository', repo], pipeWorld.host);
  assert.equal(pipeExit, EXIT.passed);
  const pipeJson = JSON.parse(pipeWorld.lines.at(-1)!);
  assert.equal(pipeJson.command, 'verify');
  assert.equal(pipeJson.operation, 'check');
  assert.equal(pipeJson.outcome, 'passed');

  // Interactive human terminal: readable lines on stdout, no duplicate stderr terminal.show.
  const humanWorld = makeHost(t);
  const { host: humanHost, shown } = interactiveHost(humanWorld.host);
  const humanExit = await run(['verify', 'check', '--repository', repo], humanHost);
  assert.equal(humanExit, EXIT.passed);
  const humanOut = humanWorld.lines.at(-1)!;
  assert.throws(() => JSON.parse(humanOut));
  assert.match(humanOut, /1 test ran and passed/u);
  assert.match(humanOut, /passed\s+node/u);
  assert.deepEqual(shown, []);
});

test('V1.503: interactive red verify check shows failed test name, reason, report path, and human hint without JSON pointers', async (t) => {
  const world = makeHost(t);
  const repo = join(world.root, 'red-demo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  writeFileSync(
    join(repo, 'scripts/run-tax.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const dest = process.argv[2];',
      'writeFileSync(dest, \'<testsuite tests="1" failures="1"><testcase name="tax rounding"><failure message="expected 55, got 51">AssertionError: expected 55, got 51</failure></testcase></testsuite>\\n\');',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'node',
              tool: 'node',
              args: ['scripts/run-tax.mjs', '{reports}/junit.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/junit.xml' }],
            },
          ],
        },
      },
    }) + '\n',
  );
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['add', '--all']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init']);

  // Piped JSON baseline keeps exact machine fields.
  const pipeWorld = makeHost(t);
  const pipeExit = await run(['verify', 'check', '--repository', repo], pipeWorld.host);
  assert.equal(pipeExit, EXIT.domainBlocked);
  const pipeJson = JSON.parse(pipeWorld.lines.at(-1)!);
  assert.equal(pipeJson.commands[0].status, 'red');
  assert.ok(pipeJson.commands[0].failed.includes('tax rounding'));

  // Interactive human terminal surfaces test name, reason, hint (no JSON pointer), and report path.
  const humanWorld = makeHost(t);
  const { host: humanHost, shown } = interactiveHost(humanWorld.host);
  const humanExit = await run(['verify', 'check', '--repository', repo], humanHost);
  assert.equal(humanExit, EXIT.domainBlocked);
  const humanOut = humanWorld.lines.at(-1)!;
  assert.throws(() => JSON.parse(humanOut));
  assert.match(humanOut, /red\s+node/u);
  assert.match(humanOut, /Failed: tax rounding/u);
  assert.match(humanOut, /expected 55, got 51/u);
  assert.match(humanOut, /Next: Command "node" ran and reported failing tests/u);
  assert.doesNotMatch(humanOut, /in the JSON output/u);
  assert.match(humanOut, /^Report: .+report-node-1\.xml/mu);
  assert.deepEqual(shown, []);
});

test('V1.503: interactive verify plan shows planned groups, test inventory, and scaffold', async (t) => {
  const world = makeHost(t);
  const repo = join(world.root, 'plan-demo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'test'), { recursive: true });
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({ name: 'plan-demo', scripts: { test: 'node --test' } }) + '\n',
  );
  writeFileSync(join(repo, 'src/a.mjs'), 'export const a = 1;\n');
  writeFileSync(
    join(repo, 'test/a.test.mjs'),
    ["import test from 'node:test';", "test('one', () => {});", "test('two', () => {});", ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 7, operation: { mode: 'single-user' } }) + '\n',
  );
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  git(repo, ['add', '--all']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init']);
  const base = git(repo, ['rev-parse', 'HEAD']).trim();

  writeFileSync(join(repo, 'src/b.mjs'), 'export const b = 2;\n');
  git(repo, ['add', 'src/b.mjs']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'add b']);

  const humanWorld = makeHost(t);
  const { host: humanHost } = interactiveHost(humanWorld.host);
  const exit = await run(['verify', 'plan', '--repository', repo, '--base', base], humanHost);
  assert.equal(exit, EXIT.passed, humanWorld.lines.at(-1));
  const out = humanWorld.lines.at(-1)!;
  assert.throws(() => JSON.parse(out));
  assert.match(out, /^verify plan: planned\./u);
  assert.match(out, /^Plan: .+node \(1 step\)/mu);
  assert.match(out, /^Tests: \d+ cases? listed/mu);
  assert.match(out, /^Scaffold: [0-9a-f]{64}/mu);
});

test('V1.503: processHost.stdoutTty mirrors process.stdout.isTTY strictly', (t) => {
  const orig = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const set = (value: boolean | undefined) =>
    Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true, writable: true });
  t.after(() => {
    if (orig) Object.defineProperty(process.stdout, 'isTTY', orig);
    else delete (process.stdout as { isTTY?: unknown }).isTTY;
  });
  set(true);
  assert.equal(processHost().stdoutTty, true);
  set(false);
  assert.equal(processHost().stdoutTty, false);
  set(undefined);
  assert.equal(processHost().stdoutTty, false);
});
