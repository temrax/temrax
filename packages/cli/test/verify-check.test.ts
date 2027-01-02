// `temrax verify check` (V1.296): runs configured test commands once on the checkout as it stands
// without proving a delivery or writing any reusable delivery evidence. Refusals and valid twins
// run real Git repositories, real commands, and real supervisor slots in private temp folders.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { verifyExecutionSettings } from '@temrax/core/execution';
import { openSlots, slotJobRoot, SlotRefusal, type Hold, type Slots } from '@temrax/slots';
import { run } from '../src/cli.ts';
import { nestedRepositoryOf, runCommand } from '../src/commands/run-command.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { gitExecutable } from '../src/settings.ts';
import { VERIFY_CHECK_OPTIONS, verifyCheck } from '../src/verify-check.ts';
import { verifyPlaces } from '../src/verify-plan.ts';
import { git } from './support/gate-world.ts';
import { makeHost } from './support/world.ts';

function setupRepo(t: TestContext, files: Readonly<Record<string, string>>) {
  const { host, root, home, lines, output } = makeHost(t);
  const repository = join(root, 'project');
  mkdirSync(repository, { recursive: true });
  git(repository, ['init', '-b', 'main']);
  git(repository, ['config', 'user.email', 'test@example.com']);
  git(repository, ['config', 'user.name', 'Test User']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repository, ...rel.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  git(repository, ['add', '.']);
  git(repository, ['commit', '-m', 'Initial commit']);
  const head = git(repository, ['rev-parse', 'HEAD']).trim();
  const verify = verifyPlaces(placesOf(home).state);
  const lastJson = () => JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  return { host, root, home, repository, head, lines, output, verify, lastJson };
}

function assertNoDeliveryEvidence(repository: string, verify: ReturnType<typeof verifyPlaces>) {
  for (const folder of [verify.evidence, verify.results, verify.journal]) {
    if (existsSync(folder)) assert.deepEqual(readdirSync(folder), [], `${folder} must stay empty`);
  }
  assert.equal(
    git(repository, ['for-each-ref', 'refs/temrax']).trim(),
    '',
    'verify check must write no refs/temrax/* records',
  );
}

async function inDir<T>(dir: string, action: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await action();
  } finally {
    process.chdir(previous);
  }
}

function findPytestPython(): string | null {
  const candidates: string[] = [];
  const envPy = process.env['TEMRAX_PYTHON'] ?? '';
  if (envPy && existsSync(envPy)) candidates.push(envPy);
  candidates.push(process.platform === 'win32' ? 'python' : 'python3', 'python');
  for (const cmd of candidates) {
    try {
      const resolved = execFileSync(
        cmd,
        [
          '-c',
          'import os, pytest, sys; print(sys.executable if sys.prefix != sys.base_prefix else os.path.realpath(sys.executable))',
        ],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      ).trim();
      if (resolved && existsSync(resolved)) return resolved;
    } catch {
      // Try next interpreter.
    }
  }
  return null;
}

test('verify check passes on uncommitted init setup (built-in node) and writes zero delivery evidence', async (t) => {
  const { host, repository, head, lines, output, verify, lastJson } = setupRepo(t, {
    'package.json': JSON.stringify({
      name: 'check-node-demo',
      type: 'module',
      scripts: { test: 'node --test' },
    }),
    'test/math.test.js': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('adds', () => assert.equal(1 + 1, 2));",
      "test('subtracts', () => assert.equal(5 - 2, 3));",
    ].join('\n'),
  });

  const shown: string[] = [];
  const initHost = {
    ...host,
    terminal: () => ({
      show: (text: string) => shown.push(text),
      ask: async () => '',
      secret: async () => '',
    }),
  };
  assert.equal(await run(['init', '--repository', repository], initHost), EXIT.passed);
  assert.match(shown.join('\n'), /verify check/u);

  assert.equal(await run(['verify', 'check', '--repository', repository], host), EXIT.passed);
  const answer = lastJson();
  assert.equal(answer.command, 'verify');
  assert.equal(answer.operation, 'check');
  assert.equal(answer.outcome, 'passed');
  assert.equal(answer.provesDelivery, false);
  assert.equal(answer.stack, 'node');
  assert.equal(answer.configSource, 'working-tree');
  const counts = answer.counts as {
    commands: number;
    passed: number;
    red: number;
    notRun: number;
    cases: { passed: number; failed: number; skipped: number };
  };
  assert.equal(counts.commands, 1);
  assert.equal(counts.passed, 1);
  assert.equal(counts.cases.passed, 2);
  assert.equal(counts.cases.failed, 0);
  const message = String(answer.message ?? '');
  assert.match(message, /2 tests/u);
  assert.match(message, /not a delivery/iu);
  assert.match(message, /temrax verify run/u);
  assert.doesNotMatch(message, /setup is complete/iu);
  assertNoDeliveryEvidence(repository, verify);

  // `temrax verify check --help` / `-h` print dedicated help without starting progress or touching state.
  for (const flag of ['--help', '-h'] as const) {
    const stderrBefore = output.stderr;
    assert.equal(await run(['verify', 'check', flag], host), EXIT.passed);
    assert.match(lines.at(-1) ?? '', /temrax verify check \[options\]/u);
    assert.match(lines.at(-1) ?? '', /--command <name>/u);
    assert.equal(output.stderr, stderrBefore);
  }

  git(repository, ['add', '.']);
  git(repository, ['commit', '-m', 'Add setup']);
  const committed = git(repository, ['rev-parse', 'HEAD']).trim();
  assert.notEqual(committed, head);
  assert.equal(
    await run(['verify', 'run', '--repository', repository, '--base', committed], initHost),
    EXIT.domainBlocked,
  );
  const stopped = lastJson();
  assert.equal(stopped.reason, 'no_change');
  const hint = String((stopped.detail as { hint?: string })?.hint ?? '');
  assert.match(hint, /^Run "temrax verify check" /u);
  assert.match(hint, /branch of its own/u);
  assert.equal(shown.at(-1), hint);

  await inDir(join(repository, 'test'), async () => {
    assert.equal(await run(['verify', 'check'], host), EXIT.passed);
    assert.equal(lastJson().outcome, 'passed');
    assert.equal(lastJson().provesDelivery, false);
  });
  assertNoDeliveryEvidence(repository, verify);
  assert.match(output.stderr, /Checking the setup\./u);
});

for (const exit of [1, 0]) {
  test(`verify check keeps Mocha hook reports out of counts with exit ${exit}`, async (t) => {
    const xml =
      '<testsuite tests="0" failures="0" errors="1" skipped="-1">' +
      '<testcase name="before all"><failure>setup broke</failure></testcase></testsuite>';
    const { host, repository, verify, lastJson } = setupRepo(t, {
      'hook.mjs': `import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[2], ${JSON.stringify(xml)}); process.exitCode = ${exit};`,
      'temrax.config.json': JSON.stringify({
        schemaVersion: 10,
        operation: { mode: 'single-user' },
        evidence: {
          verify: { effectLevel: 'required' },
          stack: {
            adapter: 'command',
            commands: [
              {
                name: 'mocha',
                tool: 'node',
                args: ['hook.mjs', '{reports}/hook.xml'],
                format: 'junit-xml',
                reports: [{ files: '{reports}/hook.xml' }],
              },
            ],
          },
        },
      }),
    });
    const shown: string[] = [];
    const terminal = () => ({
      show: (text: string) => shown.push(text),
      ask: async () => '',
      secret: async () => '',
    });
    const result = await run(['verify', 'check', '--repository', repository], {
      ...host,
      terminal,
    });
    const answer = lastJson();
    assert.equal(result, EXIT.domainBlocked);
    assert.equal(answer.outcome, 'not_run');
    assert.deepEqual(answer.counts, {
      commands: 1,
      passed: 0,
      red: 0,
      notRun: 1,
      cases: { passed: 0, failed: 0, skipped: 0 },
    });
    const [cmd] = answer.commands as Record<string, unknown>[];
    assert.equal(cmd!.status, 'not_run');
    assert.equal(cmd!.exit, exit);
    assert.equal(cmd!.reason, exit ? 'command_failed' : 'no_tests');
    assert.match(String(cmd!.problems), /unreadable: the total "skipped"/u);
    assert.equal(cmd!.failed, undefined);
    assert.equal(cmd!.cases, undefined);
    assert.deepEqual(
      cmd!.reasons,
      exit ? [{ name: 'before all', reason: 'setup broke' }] : undefined,
    );
    assert.equal(shown.join('\n').includes('setup broke'), exit === 1);
    assertNoDeliveryEvidence(repository, verify);
  });
}

test('verify check evaluates all configured commands (passed, red, not_run) and supports --command', async (t) => {
  const { host, repository, verify, lastJson } = setupRepo(t, {
    'tests/pass.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('ok one', () => assert.equal(2 * 2, 4));",
      "test('ok two', () => assert.equal(3 * 3, 9));",
    ].join('\n'),
    'tests/red.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "test('still green', () => assert.equal(1, 1));",
      "test('already broken', () => assert.equal(1, 2));",
    ].join('\n'),
    'scripts/empty-junit.mjs': [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.argv[2], '<testsuites></testsuites>', 'utf8');",
    ].join('\n'),
    'scripts/missing-pytest.mjs': [
      'process.stderr.write("ModuleNotFoundError: No module named \'pytest\'\\n");',
      'process.exit(1);',
    ].join('\n'),
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'pass-suite',
              tool: 'node',
              args: [
                '--test-reporter=junit',
                '--test-reporter-destination={reports}/pass.xml',
                '--test',
                'tests/pass.test.mjs',
              ],
              format: 'junit-xml',
              reports: [{ files: '{reports}/pass.xml' }],
            },
            {
              name: 'red-suite',
              tool: 'node',
              args: [
                '--test-reporter=junit',
                '--test-reporter-destination={reports}/red.xml',
                '--test',
                'tests/red.test.mjs',
              ],
              format: 'junit-xml',
              reports: [{ files: '{reports}/red.xml' }],
            },
            {
              name: 'missing-tool',
              tool: 'temrax-nonexistent-tool-v1296',
              args: ['--out={reports}/missing.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/missing.xml' }],
            },
            {
              name: 'empty-report',
              tool: 'node',
              args: ['scripts/empty-junit.mjs', '{reports}/empty.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/empty.xml' }],
            },
            {
              name: 'missing-pytest',
              tool: 'node',
              args: ['scripts/missing-pytest.mjs', '{reports}/pytest.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/pytest.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });

  assert.equal(
    await run(['verify', 'check', '--repository', repository], host),
    EXIT.domainBlocked,
  );
  const answer = lastJson();
  assert.equal(answer.provesDelivery, false);
  assert.equal(answer.outcome, 'not_run');
  const cmds = answer.commands as {
    name: string;
    status: string;
    reason?: string;
    cases?: { passed: number; failed: number; skipped: number };
    failed?: string[];
    problems?: string[];
    output?: string;
    hint?: string;
  }[];
  assert.equal(cmds.length, 5);
  const byName = new Map(cmds.map((entry) => [entry.name, entry]));
  assert.equal(byName.get('pass-suite')?.status, 'passed');
  assert.equal(byName.get('pass-suite')?.cases?.passed, 2);
  const red = byName.get('red-suite')!;
  assert.equal(red.status, 'red');
  assert.equal(red.cases?.failed, 1);
  assert.ok(red.failed?.some((name) => name.includes('already broken')));
  assert.match(red.hint ?? '', /ran and reported failing tests.*command itself works/iu);
  assert.match(red.hint ?? '', /"reasons" in the JSON output/u);
  assert.equal(byName.get('missing-tool')?.reason, 'tool_missing');
  assert.match(byName.get('missing-tool')?.hint ?? '', /in temrax\.config\.json/u);
  assert.equal(byName.get('empty-report')?.reason, 'no_tests');
  const mixedSummary = String(answer.message ?? '');
  assert.match(
    mixedSummary,
    /3 of 5 configured commands did not run; 1 passed, 1 reported failing tests\./u,
  );
  assert.match(mixedSummary, /See the reason and hint for each command\./u);
  assert.doesNotMatch(mixedSummary, /hint below/iu);
  const noPytest = byName.get('missing-pytest')!;
  assert.equal(noPytest.status, 'not_run');
  assert.match(noPytest.hint ?? '', /pytest/iu);
  assert.ok(noPytest.output && existsSync(noPytest.output));
  assertNoDeliveryEvidence(repository, verify);

  assert.equal(
    await run(['verify', 'check', '--repository', repository, '--command', 'pass-suite'], host),
    EXIT.passed,
  );
  assert.equal(lastJson().outcome, 'passed');
  assert.equal(
    await run(['verify', 'check', '--repository', repository, '--command', 'unknown-cmd'], host),
    EXIT.refused,
  );
  assert.equal(lastJson().refusal, 'invalid_option');
});

test('verify check refuses missing config, symlinked config, unsafe Git config, and outside checkouts', async (t) => {
  const { host, root, repository, verify, lastJson } = setupRepo(t, { 'README.md': '# demo\n' });

  await inDir(root, async () => {
    assert.equal(await run(['verify', 'check'], host), EXIT.refused);
    assert.equal(lastJson().refusal, 'checkout_refused');
  });

  assert.equal(await run(['verify', 'check', '--repository', repository], host), EXIT.refused);
  assert.equal(lastJson().refusal, 'source_unavailable');

  const outside = join(root, 'outside.json');
  writeFileSync(outside, JSON.stringify({ schemaVersion: 10 }), 'utf8');
  let linked = false;
  try {
    symlinkSync(outside, join(repository, 'temrax.config.json'));
    linked = true;
  } catch {
    // Windows without Developer Mode may forbid file symlinks.
  }
  if (linked) {
    assert.equal(await run(['verify', 'check', '--repository', repository], host), EXIT.refused);
    assert.equal(lastJson().refusal, 'configuration_refused');
    unlinkSync(join(repository, 'temrax.config.json'));
  }

  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'ok',
              tool: 'node',
              args: ['-e', 'process.exit(0)', '{reports}/a.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/a.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'utf8',
  );
  git(repository, ['config', 'core.pager', 'evil-pager']);
  assert.equal(await run(['verify', 'check', '--repository', repository], host), EXIT.refused);
  assert.equal(lastJson().refusal, 'unsafe_git_configuration');
  assertNoDeliveryEvidence(repository, verify);
});

test('verify check preserves staged XML & Gradle binary files, surfaces mixed red+missing, and rejects nonzero pass', async (t) => {
  const { host, repository, verify, lastJson } = setupRepo(t, {
    'scripts/mixed-red.mjs': [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('out', { recursive: true });",
      'writeFileSync(\'out/a.xml\', \'<testsuite name="s"><testcase name="bad"><failure message="boom"/></testcase></testsuite>\', \'utf8\');',
      'process.exit(1);',
    ].join('\n'),
    'scripts/nonzero-pass.mjs': [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(process.argv[2], \'<testsuite name="s"><testcase name="ok"/></testsuite>\', \'utf8\');',
      "process.stderr.write('teardown crashed\\n');",
      'process.exit(1);',
    ].join('\n'),
    'scripts/gradle-ok.mjs': [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      'mkdirSync(process.argv[2], { recursive: true });',
      "writeFileSync(process.argv[2] + '/TEST-ok.xml', '<testsuite name=\"g\"><testcase name=\"ok\"/></testsuite>', 'utf8');",
    ].join('\n'),
  });

  // Newly staged XML AND newly staged Gradle binary results file (with post-stage edits) absent from HEAD.
  const stagedXml = join(repository, 'staged-out', 'kept.xml');
  const stagedXmlBytes = '<testsuite name="staged"><testcase name="keep"/></testsuite>\n';
  mkdirSync(join(stagedXml, '..'), { recursive: true });
  writeFileSync(stagedXml, stagedXmlBytes, 'utf8');
  git(repository, ['add', 'staged-out/kept.xml']);

  // Nested cwd duplicate (backend/out/result.xml beside unrelated root out/result.xml) + spaced filename.
  const rootUnrelated = join(repository, 'out', 'result.xml');
  const rootUnrelatedBytes = '<testsuite name="root-fixture"><testcase name="keep"/></testsuite>\n';
  mkdirSync(join(rootUnrelated, '..'), { recursive: true });
  writeFileSync(rootUnrelated, rootUnrelatedBytes, 'utf8');
  const nestedDuplicate = join(repository, 'backend', 'out', 'result.xml');
  const nestedDuplicateBytes =
    '<testsuite name="backend-fixture"><testcase name="keep"/></testsuite>\n';
  mkdirSync(join(nestedDuplicate, '..'), { recursive: true });
  writeFileSync(nestedDuplicate, nestedDuplicateBytes, 'utf8');
  const nestedSpaced = join(repository, 'backend-spaced', 'out', 'my report.xml');
  const nestedSpacedBytes =
    '<testsuite name="spaced-fixture"><testcase name="keep"/></testsuite>\n';
  mkdirSync(join(nestedSpaced, '..'), { recursive: true });
  writeFileSync(nestedSpaced, nestedSpacedBytes, 'utf8');
  git(repository, [
    'add',
    'out/result.xml',
    'backend/out/result.xml',
    'backend-spaced/out/my report.xml',
  ]);

  const stagedGradleBin = join(
    repository,
    'mod-staged',
    'build',
    'test-results',
    'test',
    'binary',
    'results.bin',
  );
  mkdirSync(join(stagedGradleBin, '..'), { recursive: true });
  writeFileSync(stagedGradleBin, 'staged-v1', 'utf8');
  git(repository, ['add', 'mod-staged/build/test-results/test/binary/results.bin']);
  const editedGradleBytes = 'staged-v1-plus-local-working-tree-edit';
  writeFileSync(stagedGradleBin, editedGradleBytes, 'utf8');

  // Untracked Gradle binary file in sibling module (valid twin: cleaned and passes).
  const untrackedGradleBin = join(
    repository,
    'mod-clean',
    'build',
    'test-results',
    'test',
    'binary',
    'old.bin',
  );
  mkdirSync(join(untrackedGradleBin, '..'), { recursive: true });
  writeFileSync(untrackedGradleBin, 'stale-untracked', 'utf8');
  writeFileSync(join(repository, 'mod-clean', 'README.md'), 'clean\n', 'utf8');
  git(repository, ['add', 'mod-clean/README.md']);

  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'staged-xml',
              tool: 'node',
              args: ['-e', 'process.exit(0)'],
              format: 'junit-xml',
              reports: [{ files: 'staged-out/*.xml' }],
            },
            {
              name: 'nested-duplicate',
              cwd: 'backend',
              tool: 'node',
              args: ['-e', 'process.exit(0)'],
              format: 'junit-xml',
              reports: [{ files: 'out/*.xml' }],
            },
            {
              name: 'nested-spaced',
              cwd: 'backend-spaced',
              tool: 'node',
              args: ['-e', 'process.exit(0)'],
              format: 'junit-xml',
              reports: [{ files: 'out/*.xml' }],
            },
            {
              name: 'staged-gradle',
              tool: 'node',
              args: ['scripts/gradle-ok.mjs', 'mod-staged/build/test-results/test'],
              format: 'junit-xml',
              reports: [{ files: 'mod-staged/build/test-results/**/*.xml' }],
            },
            {
              name: 'clean-gradle-twin',
              tool: 'node',
              args: ['scripts/gradle-ok.mjs', 'mod-clean/build/test-results/test'],
              format: 'junit-xml',
              reports: [{ files: 'mod-clean/build/test-results/**/*.xml' }],
            },
            {
              name: 'mixed-red',
              tool: 'node',
              args: ['scripts/mixed-red.mjs'],
              format: 'junit-xml',
              reports: [{ files: 'out/a.xml' }, { files: 'out/missing.xml' }],
            },
            {
              name: 'nonzero-pass',
              tool: 'node',
              args: ['scripts/nonzero-pass.mjs', '{reports}/nz.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/nz.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'utf8',
  );

  assert.equal(
    await run(['verify', 'check', '--repository', repository], host),
    EXIT.domainBlocked,
  );
  const cmds = lastJson().commands as {
    name: string;
    status: string;
    reason?: string;
    exit?: number | null;
    failed?: string[];
    problems?: string[];
    hint?: string;
  }[];
  const byName = new Map(cmds.map((e) => [e.name, e]));

  assert.equal(byName.get('staged-xml')?.reason, 'report_tracked');
  assert.equal(readFileSync(stagedXml, 'utf8'), stagedXmlBytes);

  assert.equal(byName.get('staged-gradle')?.status, 'not_run');
  assert.equal(byName.get('staged-gradle')?.reason, 'report_tracked');
  assert.match(
    byName.get('staged-gradle')?.hint ?? '',
    /"mod-staged\/build\/test-results\/test\/binary\/results\.bin"/u,
  );
  assert.match(byName.get('staged-gradle')?.hint ?? '', /temrax\.config\.json/u);
  assert.match(byName.get('staged-gradle')?.hint ?? '', /\{reports\}/u);
  assert.doesNotMatch(byName.get('staged-gradle')?.hint ?? '', /git rm/iu);
  assert.equal(readFileSync(stagedGradleBin, 'utf8'), editedGradleBytes);

  const nestedDup = byName.get('nested-duplicate');
  assert.equal(nestedDup?.status, 'not_run');
  assert.equal(nestedDup?.reason, 'report_tracked');
  assert.match(nestedDup?.hint ?? '', /"backend\/out\/result\.xml"/u);
  assert.doesNotMatch(nestedDup?.hint ?? '', /"out\/result\.xml"/u);
  assert.doesNotMatch(nestedDup?.hint ?? '', /git rm/iu);
  assert.equal(readFileSync(nestedDuplicate, 'utf8'), nestedDuplicateBytes);
  assert.equal(readFileSync(rootUnrelated, 'utf8'), rootUnrelatedBytes);

  const nestedSp = byName.get('nested-spaced');
  assert.equal(nestedSp?.status, 'not_run');
  assert.equal(nestedSp?.reason, 'report_tracked');
  assert.match(nestedSp?.hint ?? '', /"backend-spaced\/out\/my report\.xml"/u);
  assert.doesNotMatch(nestedSp?.hint ?? '', /git rm/iu);
  assert.equal(readFileSync(nestedSpaced, 'utf8'), nestedSpacedBytes);

  assert.equal(byName.get('clean-gradle-twin')?.status, 'passed');

  const mixed = byName.get('mixed-red')!;
  assert.equal(mixed.status, 'red');
  assert.ok(mixed.failed?.some((f) => f.includes('bad')));
  assert.ok(mixed.problems?.some((p) => /out\/missing\.xml/u.test(p)));
  assert.match(mixed.hint ?? '', /ran and reported failing tests.*command itself works/iu);
  assert.match(mixed.hint ?? '', /"reasons" in the JSON output/u);

  const nz = byName.get('nonzero-pass')!;
  assert.equal(nz.status, 'not_run');
  assert.equal(nz.exit, 1);
  assertNoDeliveryEvidence(repository, verify);
});

test('verify check leaves unconfirmed hold locked without release() and blocks second command & final release refusal', async (t) => {
  const { host, root, repository, verify, lastJson } = setupRepo(t, {
    'scripts/pass.mjs': [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(process.argv[2], \'<testsuite name="s"><testcase name="ok"/></testsuite>\', \'utf8\');',
    ].join('\n'),
    'scripts/mark-second.mjs': [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.argv[2], 'ran', 'utf8');",
      'writeFileSync(process.argv[3], \'<testsuite name="s"><testcase name="ok"/></testsuite>\', \'utf8\');',
    ].join('\n'),
  });
  const secondMarker = join(root, 'second-started.txt');
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'first',
              tool: 'node',
              args: ['scripts/pass.mjs', '{reports}/a.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/a.xml' }],
            },
            {
              name: 'second',
              tool: 'node',
              args: ['scripts/mark-second.mjs', secondMarker, '{reports}/b.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/b.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'utf8',
  );

  // 1. Actual unconfirmed outcome with release() refusing run_active (exact slots.ts:898-901):
  // release() must NOT be called on the unconfirmed hold, outcome stays end_unconfirmed, second never starts.
  let releaseCalls = 0;
  let runCalls = 0;
  const unconfirmedSlots: Slots = {
    async reap() {
      return { released: [], kept: [] };
    },
    async status() {
      return { revision: 0, holds: [], waiting: [], reaped: [] };
    },
    async cancel() {
      return { outcome: 'refused', reason: 'not_held' };
    },
    async operatorRelease() {
      return { outcome: 'refused', reason: 'not_held' };
    },
    async acquire(): Promise<Hold> {
      return {
        acquisition: 'acq-unconfirmed',
        entry: 'load',
        slots: [0],
        deadline: Date.now() + 60_000,
        environment: {},
        async run(command) {
          runCalls += 1;
          if (runCalls === 1) return { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
          // Any unexpected second command executes for real so secondMarker catches continuation bugs.
          execFileSync(command.executable, [...command.args], {
            cwd: command.cwd,
            env: { ...command.env },
            windowsHide: true,
          });
          return { outcome: 'ended', exitCode: 0, output: 'complete', cancel: null };
        },
        async cancelRequested() {
          return false;
        },
        async release() {
          releaseCalls += 1;
          throw new SlotRefusal('run_active');
        },
      };
    },
  };
  const opts = parseOptions(['--repository', repository], VERIFY_CHECK_OPTIONS);
  assert.equal(await verifyCheck(host, opts, { slots: unconfirmedSlots }), EXIT.domainBlocked);
  const ans1 = lastJson();
  assert.equal(ans1.outcome, 'not_run');
  assert.equal(ans1.provesDelivery, false);
  assert.match(
    String(ans1.message ?? ''),
    /could not confirm that the test process exited.*temrax doctor/iu,
  );
  const cmds1 = ans1.commands as { name: string; status: string; reason?: string; hint?: string }[];
  assert.equal(cmds1.length, 1);
  assert.equal(cmds1[0]?.name, 'first');
  assert.equal(cmds1[0]?.reason, 'end_unconfirmed');
  assert.match(cmds1[0]?.hint ?? '', /temrax doctor/u);
  assert.equal(runCalls, 1);
  assert.equal(releaseCalls, 0, 'unconfirmed hold must stay locked without calling release()');
  assert.equal(
    existsSync(secondMarker),
    false,
    'second command must never start after unconfirmed end',
  );

  // 2. Final release() refusal after a passing command must block (never report passed exit 0).
  const releaseRefusedSlots: Slots = {
    async reap() {
      return { released: [], kept: [] };
    },
    async status() {
      return { revision: 0, holds: [], waiting: [], reaped: [] };
    },
    async cancel() {
      return { outcome: 'refused', reason: 'not_held' };
    },
    async operatorRelease() {
      return { outcome: 'refused', reason: 'not_held' };
    },
    async acquire(): Promise<Hold> {
      return {
        acquisition: 'acq-refused-release',
        entry: 'load',
        slots: [0],
        deadline: Date.now() + 60_000,
        environment: {},
        async run(command) {
          execFileSync(command.executable, [...command.args], {
            cwd: command.cwd,
            env: { ...command.env },
            windowsHide: true,
          });
          return { outcome: 'ended', exitCode: 0, output: 'complete', cancel: null };
        },
        async cancelRequested() {
          return false;
        },
        async release() {
          throw new SlotRefusal('end_unconfirmed');
        },
      };
    },
  };
  const oneOpt = parseOptions(
    ['--repository', repository, '--command', 'first'],
    VERIFY_CHECK_OPTIONS,
  );
  assert.equal(await verifyCheck(host, oneOpt, { slots: releaseRefusedSlots }), EXIT.domainBlocked);
  const ans2 = lastJson();
  assert.equal(ans2.outcome, 'not_run');
  assert.equal(ans2.releaseRefused, true);
  assert.match(
    String(ans2.message ?? ''),
    /could not confirm release of the test slot.*temrax doctor/iu,
  );
  assert.equal(ans2.provesDelivery, false);
  assertNoDeliveryEvidence(repository, verify);
});

test('verify check keeps SIGINT decisive before loop, mid-command, and between commands', async (t) => {
  const { host, root, repository, verify, lastJson } = setupRepo(t, {
    'scripts/pass-fast.mjs': [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(process.argv[2], \'<testsuite name="s"><testcase name="ok"/></testsuite>\', \'utf8\');',
    ].join('\n'),
    'scripts/wait-then-pass.mjs': [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.argv[2], 'started', 'utf8');",
      'setInterval(() => {}, 1000);',
    ].join('\n'),
    'scripts/never-run.mjs': [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.argv[2], 'ran', 'utf8');",
    ].join('\n'),
  });
  const started1 = join(root, 'started-1.txt');
  const started2 = join(root, 'started-2.txt');
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'first-slow',
              tool: 'node',
              args: ['scripts/wait-then-pass.mjs', started1, '{reports}/a.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/a.xml' }],
            },
            {
              name: 'second-never',
              tool: 'node',
              args: ['scripts/never-run.mjs', started2, '{reports}/b.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/b.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'utf8',
  );

  // 1. Pre-loop SIGINT (while preparing targets before first iteration) must NEVER report passed exit 0.
  const origOn = process.on.bind(process);
  let firedPreLoop = false;
  process.on = function (event: string, listener: (...args: unknown[]) => void) {
    const res = origOn(event as NodeJS.Signals, listener);
    if (event === 'SIGINT' && !firedPreLoop) {
      firedPreLoop = true;
      queueMicrotask(() => process.emit('SIGINT', 'SIGINT'));
    }
    return res;
  } as typeof process.on;
  try {
    assert.equal(
      await run(['verify', 'check', '--repository', repository], host),
      EXIT.domainBlocked,
    );
  } finally {
    process.on = origOn;
  }
  const pre = lastJson();
  assert.equal(pre.outcome, 'not_run');
  assert.equal(pre.interrupted, true);
  assert.equal(existsSync(started1), false);
  assert.equal(existsSync(started2), false);

  // 2. Mid-command SIGINT stops remaining commands immediately.
  const timer = setInterval(() => {
    if (existsSync(started1)) {
      clearInterval(timer);
      process.emit('SIGINT', 'SIGINT');
    }
  }, 50);
  timer.unref();
  try {
    assert.equal(
      await run(['verify', 'check', '--repository', repository], host),
      EXIT.domainBlocked,
    );
  } finally {
    clearInterval(timer);
  }
  const mid = lastJson();
  assert.equal(mid.outcome, 'not_run');
  assert.equal(mid.interrupted, true);
  assert.equal((mid.commands as unknown[]).length, 1);
  assert.equal(existsSync(started2), false);

  // 3. SIGINT right after command 1 passes (between commands) must NOT report a passed prefix.
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'first-pass',
              tool: 'node',
              args: ['scripts/pass-fast.mjs', '{reports}/a.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/a.xml' }],
            },
            {
              name: 'second-never',
              tool: 'node',
              args: ['scripts/never-run.mjs', started2, '{reports}/b.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/b.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'utf8',
  );
  const betweenSlots: Slots = {
    async reap() {
      return { released: [], kept: [] };
    },
    async status() {
      return { revision: 0, holds: [], waiting: [], reaped: [] };
    },
    async cancel() {
      return { outcome: 'ended' };
    },
    async operatorRelease() {
      return { outcome: 'refused', reason: 'not_held' };
    },
    async acquire(): Promise<Hold> {
      return {
        acquisition: 'acq-between',
        entry: 'load',
        slots: [0],
        deadline: Date.now() + 60_000,
        environment: {},
        async run(command) {
          execFileSync(command.executable, [...command.args], {
            cwd: command.cwd,
            env: { ...command.env },
            windowsHide: true,
          });
          // Emit SIGINT right after command 1 finishes cleanly, before command 2 starts.
          queueMicrotask(() => process.emit('SIGINT', 'SIGINT'));
          return { outcome: 'ended', exitCode: 0, output: 'complete', cancel: null };
        },
        async cancelRequested() {
          return false;
        },
        async release() {},
      };
    },
  };
  const opts = parseOptions(['--repository', repository], VERIFY_CHECK_OPTIONS);
  assert.equal(await verifyCheck(host, opts, { slots: betweenSlots }), EXIT.domainBlocked);
  const between = lastJson();
  assert.equal(between.outcome, 'not_run');
  assert.equal(between.interrupted, true);
  assert.equal(existsSync(started2), false);
  assertNoDeliveryEvidence(repository, verify);
});

test('verify check handles built-in python adapter (missing tool refusal and passing pytest twin)', async (t) => {
  const { host, repository, lines, verify, lastJson } = setupRepo(t, {
    'pyproject.toml': '[project]\nname = "py-demo"\nversion = "0.1.0"\n',
    'tests/test_sample.py': 'def test_ok():\n    assert 1 + 1 == 2\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: { adapter: 'python' },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });
  const emptyPathHost = {
    ...host,
    environment: { ...host.environment, PATH: '', Path: '' },
  };
  assert.equal(
    await run(['verify', 'check', '--repository', repository], emptyPathHost),
    EXIT.domainBlocked,
  );
  const missing = lastJson();
  assert.equal(missing.provesDelivery, false);
  assert.equal(missing.stack, 'python');
  assert.equal(missing.outcome, 'not_run');
  assertNoDeliveryEvidence(repository, verify);

  const pythonExe = findPytestPython();
  if (pythonExe !== null) {
    assert.equal(
      await run(['verify', 'check', '--repository', repository, '--python', pythonExe], host),
      EXIT.passed,
      lines.at(-1),
    );
    const passed = lastJson();
    assert.equal(passed.outcome, 'passed');
    assert.equal(passed.provesDelivery, false);
    assert.equal(passed.stack, 'python');
    assert.equal((passed.counts as { cases: { passed: number } }).cases.passed, 1);
    assertNoDeliveryEvidence(repository, verify);
  }
});

test('verify check surfaces failing reasons on built-in node, fatal crashes, and working-tree .gitignore venvs', async (t) => {
  // 1. Built-in node red run must expose failing test name, error reason, saved output, and terminal detail.
  {
    const { host, repository, verify, lastJson } = setupRepo(t, {
      'package.json': JSON.stringify({
        name: 'node-red-demo',
        type: 'module',
        scripts: { test: 'node --test' },
      }),
      'test/server.test.js': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('ok case', () => assert.equal(1, 1));",
        "test('needs local server', () => { console.error('server port 8931 refused'); throw new Error('connect ECONNREFUSED 127.0.0.1:8931'); });",
      ].join('\n'),
    });
    const shown: string[] = [];
    const ttyHost = {
      ...host,
      terminal: () => ({
        show: (text: string) => shown.push(text),
        ask: async () => '',
        secret: async () => '',
      }),
    };
    assert.equal(await run(['init', '--repository', repository], host), EXIT.passed);
    assert.equal(
      await run(['verify', 'check', '--repository', repository], ttyHost),
      EXIT.domainBlocked,
    );
    const ans = lastJson();
    assert.equal(ans.outcome, 'red');
    assert.equal(ans.provesDelivery, false);
    const cmd = (
      ans.commands as {
        status: string;
        failed?: string[];
        reasons?: { name: string; reason: string }[];
        output?: string;
        hint?: string;
      }[]
    )[0]!;
    assert.equal(cmd.status, 'red');
    assert.ok(cmd.failed?.some((f) => f.includes('needs local server')));
    assert.ok(cmd.reasons?.some((r) => /ECONNREFUSED 127\.0\.0\.1:8931/u.test(r.reason)));
    assert.match(cmd.hint ?? '', /"reasons"/u);
    assert.match(shown.join('\n'), /ECONNREFUSED 127\.0\.0\.1:8931/u);
    assertNoDeliveryEvidence(repository, verify);
  }

  // 2. Crashed command (Fatal Python error buried above 25 framework frames) and missing-module collection error.
  {
    const { host, repository, verify, lastJson } = setupRepo(t, {
      'scripts/segfault-sim.mjs': [
        'const frames = Array.from({ length: 25 }, (_, i) =>',
        '  `  File "/repo/.venv/lib/python3.12/site-packages/_pytest/runner.py", line ${100 + i} in call`);',
        'process.stderr.write([',
        '  "tests/test_binds.py ......................Fatal Python error: Segmentation fault",',
        '  "",',
        '  "Current thread 0x1 (most recent call first):",',
        '  "  File \\"/repo/hyprmod/binds/dialog.py\\", line 332 in __init__",',
        '  "  File \\"/repo/tests/test_binds.py\\", line 799 in test_new_bind_defaults_to_key_mode",',
        '  ...frames,',
        '  "Extension modules: gi._gi, cairo._cairo, gi._gi_cairo (total: 3)",',
        '].join("\\n") + "\\n");',
        'process.exit(139);',
      ].join('\n'),
      'scripts/proto-missing.mjs': [
        'process.stdout.write([',
        '  "ERROR collecting tests/test_client.py",',
        '  "tests/test_client.py:3: in <module>",',
        '  "    from google.antigravity.proto import service_pb2",',
        '  "E   ModuleNotFoundError: No module named \'google.antigravity.proto\'",',
        '].join("\\n") + "\\n");',
        'process.exit(2);',
      ].join('\n'),
      'scripts/aborted-text.mjs': [
        'process.stderr.write("Request Aborted by client timeout\\n");',
        'process.exit(1);',
      ].join('\n'),
      'temrax.config.json': JSON.stringify({
        schemaVersion: 10,
        evidence: {
          verify: { effectLevel: 'required' },
          stack: {
            adapter: 'command',
            commands: [
              {
                name: 'gtk-crash',
                tool: 'node',
                args: ['scripts/segfault-sim.mjs', '{reports}/a.xml'],
                format: 'junit-xml',
                reports: [{ files: '{reports}/a.xml' }],
              },
              {
                name: 'proto-missing',
                tool: 'node',
                args: ['scripts/proto-missing.mjs', '{reports}/b.xml'],
                format: 'junit-xml',
                reports: [{ files: '{reports}/b.xml' }],
              },
              {
                name: 'ordinary-aborted',
                tool: 'node',
                args: ['scripts/aborted-text.mjs', '{reports}/c.xml'],
                format: 'junit-xml',
                reports: [{ files: '{reports}/c.xml' }],
              },
            ],
          },
        },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      }),
    });
    assert.equal(
      await run(['verify', 'check', '--repository', repository], host),
      EXIT.domainBlocked,
    );
    const cmds = lastJson().commands as {
      name: string;
      status: string;
      output?: string;
      hint?: string;
    }[];
    const byName = new Map(cmds.map((c) => [c.name, c]));
    const crash = byName.get('gtk-crash');
    const crashHint = crash?.hint ?? '';
    assert.ok(crash?.output && existsSync(crash.output));
    assert.match(crashHint, /crashed \(exit 139/u);
    assert.match(crashHint, /Fatal Python error: Segmentation fault/u);
    assert.match(crashHint, /hyprmod\/binds\/dialog\.py/u);
    assert.match(crashHint, /gi\._gi/u);
    assert.match(crashHint, /Full output: "/u);
    assert.doesNotMatch(crashHint, /build stopped before the tests ran/iu);
    const proto = byName.get('proto-missing');
    assert.ok(proto?.output && existsSync(proto.output));
    assert.match(
      proto?.hint ?? '',
      /ModuleNotFoundError: No module named 'google\.antigravity\.proto'/u,
    );
    const aborted = byName.get('ordinary-aborted');
    assert.equal(aborted?.status, 'not_run');
    assert.doesNotMatch(aborted?.hint ?? '', /crashed \(exit/u);
    assertNoDeliveryEvidence(repository, verify);
  }

  // 3. Built-in python with local .venv right after `temrax init` edited .gitignore (uncommitted .gitignore).
  const pythonExe = findPytestPython();
  if (pythonExe !== null) {
    const { host, repository, lines, verify, lastJson } = setupRepo(t, {
      '.gitignore': '.venv/\n',
      'pyproject.toml': '[project]\nname = "py-init-demo"\nversion = "0.1.0"\n',
      'tests/test_ok.py': 'def test_add():\n    assert 2 + 2 == 4\n',
    });
    execFileSync(
      pythonExe,
      [
        '-I',
        '-c',
        [
          'import pathlib, site, sys, sysconfig, venv',
          'venv.create(sys.argv[1], symlinks=False, with_pip=False)',
          'folder = next(pathlib.Path(p) for p in site.getsitepackages([sys.argv[1]]) if p.endswith("site-packages"))',
          '(folder / "suite.pth").write_text(sysconfig.get_path("purelib") + "\\n", encoding="utf-8")',
        ].join('\n'),
        join(repository, '.venv'),
      ],
      { windowsHide: true },
    );
    assert.equal(await run(['init', '--repository', repository], host), EXIT.passed);
    // `.gitignore` now has uncommitted edits from `init`; `verify check` must still resolve `.venv`.
    const cleanEnv = { ...host.environment };
    delete cleanEnv['TEMRAX_PYTHON'];
    delete cleanEnv['VIRTUAL_ENV'];
    const venvHost = { ...host, environment: cleanEnv };
    assert.equal(
      await run(['verify', 'check', '--repository', repository], venvHost),
      EXIT.passed,
      lines.at(-1),
    );
    assert.equal(lastJson().outcome, 'passed');
    assert.equal(lastJson().provesDelivery, false);
    assertNoDeliveryEvidence(repository, verify);
  }
});

test(
  'verify check stops on real Linux keeper death (end_unconfirmed) and never starts second command',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { host, root, home, repository, verify, lastJson } = setupRepo(t, {
      'scripts/orphan.mjs': [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });",
        "writeFileSync(process.argv[2], `${process.pid}\\n${child.pid}`, 'utf8');",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'scripts/mark-second.mjs': [
        "import { writeFileSync } from 'node:fs';",
        "writeFileSync(process.argv[2], 'second-actually-ran', 'utf8');",
        'writeFileSync(process.argv[3], \'<testsuite name="s"><testcase name="ok"/></testsuite>\', \'utf8\');',
      ].join('\n'),
    });
    const leafFile = join(root, 'leaf.pid');
    const secondMarker = join(root, 'second-started.txt');
    const cfgText = JSON.stringify({
      schemaVersion: 10,
      execution: { slots: { load: 2 } },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'first-orphan',
              tool: 'node',
              args: ['scripts/orphan.mjs', leafFile, '{reports}/a.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/a.xml' }],
            },
            {
              name: 'second-marker',
              tool: 'node',
              args: ['scripts/mark-second.mjs', secondMarker, '{reports}/b.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/b.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    });
    writeFileSync(join(repository, 'temrax.config.json'), cfgText, 'utf8');

    const execSettings = verifyExecutionSettings(resolveConfig({ project: cfgText }));
    const stateRoot = placesOf(home).state;
    const jobRoot = slotJobRoot(stateRoot, execSettings.slots.stateDir);
    let killedKeeper = false;
    const killer = setInterval(() => {
      if (killedKeeper || !existsSync(leafFile) || !existsSync(jobRoot)) return;
      for (const acq of readdirSync(jobRoot)) {
        const keeperFile = join(jobRoot, acq, 'generation-1', 'keeper');
        if (!existsSync(keeperFile)) continue;
        const pid = Number(readFileSync(keeperFile, 'utf8').split('\n')[1]);
        if (Number.isInteger(pid) && pid > 0) {
          killedKeeper = true;
          clearInterval(killer);
          process.kill(pid, 'SIGKILL');
          return;
        }
      }
    }, 30);
    killer.unref();

    let exit: number;
    try {
      exit = await run(['verify', 'check', '--repository', repository], host);
    } finally {
      clearInterval(killer);
      if (existsSync(leafFile)) {
        for (const rawPid of readFileSync(leafFile, 'utf8').split(/\r?\n/u)) {
          const pid = Number(rawPid.trim());
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited.
            }
          }
        }
      }
    }

    assert.equal(killedKeeper, true, 'must have killed real POSIX keeper');
    assert.equal(exit, EXIT.domainBlocked);
    const ans = lastJson();
    assert.equal(ans.outcome, 'not_run');
    assert.equal(ans.provesDelivery, false);
    const cmds = ans.commands as { name: string; status: string; reason?: string }[];
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0]?.name, 'first-orphan');
    assert.equal(cmds[0]?.reason, 'end_unconfirmed');
    assert.equal(existsSync(secondMarker), false, 'second command must never start');
    const status = await openSlots({ stateRoot, settings: execSettings }).status();
    assert.equal(status.holds.length, 1);
    assert.equal(status.holds[0]?.running, true);
    assertNoDeliveryEvidence(repository, verify);
  },
);

test('verify check rechecks HEAD + index after acquire, on reused holds, and inside run-command deletion', async (t) => {
  // 1. Acquire-time staged file + post-stage edit: zero dispatches, working copy preserved byte-for-byte.
  {
    const { host, home, repository, verify, lastJson } = setupRepo(t, {
      'scripts/write-gen.mjs': [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('out', { recursive: true });",
        "writeFileSync('out/generated.xml', '<testsuite name=\"s\"><testcase name=\"ok\"/></testsuite>', 'utf8');",
      ].join('\n'),
    });
    const cfgText = JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'check-out',
              tool: 'node',
              args: ['scripts/write-gen.mjs'],
              format: 'junit-xml',
              reports: [{ files: 'out/*.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    });
    writeFileSync(join(repository, 'temrax.config.json'), cfgText, 'utf8');
    const execCfg = verifyExecutionSettings(resolveConfig({ project: cfgText }));
    const realSlots = openSlots({ stateRoot: placesOf(home).state, settings: execCfg });
    const keptPath = join(repository, 'out', 'kept.xml');
    const postStageBytes =
      '<testsuite name="kept"><testcase name="edited-after-stage"/></testsuite>\n';
    let dispatches = 0;
    const stagingSlots: Slots = {
      ...realSlots,
      async acquire(request, options) {
        const hold = await realSlots.acquire(request, options);
        mkdirSync(join(keptPath, '..'), { recursive: true });
        writeFileSync(
          keptPath,
          '<testsuite name="kept"><testcase name="staged-v1"/></testsuite>\n',
          'utf8',
        );
        git(repository, ['add', 'out/kept.xml']);
        writeFileSync(keptPath, postStageBytes, 'utf8');
        return {
          ...hold,
          async run(command, runOptions) {
            dispatches += 1;
            return hold.run(command, runOptions);
          },
        };
      },
    };
    const opts = parseOptions(['--repository', repository], VERIFY_CHECK_OPTIONS);
    assert.equal(await verifyCheck(host, opts, { slots: stagingSlots }), EXIT.domainBlocked);
    const ans = lastJson();
    assert.equal(ans.outcome, 'not_run');
    assert.equal(ans.provesDelivery, false);
    const cmd = (
      ans.commands as { name: string; status: string; reason?: string; hint?: string }[]
    )[0]!;
    assert.equal(cmd.name, 'check-out');
    assert.equal(cmd.status, 'not_run');
    assert.equal(cmd.reason, 'report_tracked');
    assert.match(cmd.hint ?? '', /"out\/kept\.xml"/u);
    assert.equal(dispatches, 0, 'must never dispatch command when file was staged during acquire');
    assert.equal(readFileSync(keptPath, 'utf8'), postStageBytes);
    assert.equal(existsSync(join(repository, 'out', 'generated.xml')), false);

    // Direct deletion-time guard inside run-command (`protectIndex: true`): staged file absent from HEAD survives.
    const directReport = join(placesOf(home).state, 'direct-guard', 'index.json');
    mkdirSync(join(directReport, '..'), { recursive: true });
    const directExit = await runCommand(
      {
        name: 'check-out',
        cwd: '.',
        start: host.node,
        file: null,
        args: ['scripts/write-gen.mjs'],
        format: 'junit-xml',
        reports: [{ files: 'out/*.xml' }],
        git: gitExecutable(host, opts),
        protectIndex: true,
      },
      directReport,
      repository,
    );
    assert.equal(directExit, 0);
    const index = JSON.parse(readFileSync(directReport, 'utf8')) as { refusal: string | null };
    assert.match(index.refusal ?? '', /Git tracks the file "out\/kept\.xml"/u);
    assert.equal(readFileSync(keptPath, 'utf8'), postStageBytes);
    assert.equal(existsSync(join(repository, 'out', 'generated.xml')), false);
    assertNoDeliveryEvidence(repository, verify);
  }

  // 2. Untracked acquire-time twin: cleaned and passes with one dispatch.
  {
    const { host, home, repository, verify, lastJson } = setupRepo(t, {
      'scripts/write-gen.mjs': [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('out', { recursive: true });",
        "writeFileSync('out/generated.xml', '<testsuite name=\"s\"><testcase name=\"ok\"/></testsuite>', 'utf8');",
      ].join('\n'),
    });
    const cfgText = JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'check-out',
              tool: 'node',
              args: ['scripts/write-gen.mjs'],
              format: 'junit-xml',
              reports: [{ files: 'out/*.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    });
    writeFileSync(join(repository, 'temrax.config.json'), cfgText, 'utf8');
    const execCfg = verifyExecutionSettings(resolveConfig({ project: cfgText }));
    const realSlots = openSlots({ stateRoot: placesOf(home).state, settings: execCfg });
    const stalePath = join(repository, 'out', 'stale.xml');
    let dispatches = 0;
    const untrackedSlots: Slots = {
      ...realSlots,
      async acquire(request, options) {
        const hold = await realSlots.acquire(request, options);
        mkdirSync(join(stalePath, '..'), { recursive: true });
        writeFileSync(
          stalePath,
          '<testsuite name="old"><testcase name="stale"/></testsuite>\n',
          'utf8',
        );
        return {
          ...hold,
          async run(command, runOptions) {
            dispatches += 1;
            return hold.run(command, runOptions);
          },
        };
      },
    };
    const opts = parseOptions(['--repository', repository], VERIFY_CHECK_OPTIONS);
    assert.equal(await verifyCheck(host, opts, { slots: untrackedSlots }), EXIT.passed);
    assert.equal(lastJson().outcome, 'passed');
    assert.equal(dispatches, 1);
    assert.equal(existsSync(stalePath), false);
    assert.equal(existsSync(join(repository, 'out', 'generated.xml')), true);
    assertNoDeliveryEvidence(repository, verify);
  }

  // 3. Reused hold across commands: command 1 stages a file matching command 2's pattern; command 2 has 0 dispatches.
  {
    const { host, home, repository, verify, lastJson } = setupRepo(t, {
      'scripts/cmd1.mjs': [
        "import { execFileSync } from 'node:child_process';",
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('out1', { recursive: true });",
        "mkdirSync('out2', { recursive: true });",
        "writeFileSync('out1/a.xml', '<testsuite name=\"s1\"><testcase name=\"ok\"/></testsuite>', 'utf8');",
        "writeFileSync('out2/kept2.xml', 'staged-during-cmd1', 'utf8');",
        "execFileSync(process.argv[2], ['add', 'out2/kept2.xml'], { windowsHide: true });",
        "writeFileSync('out2/kept2.xml', 'edited-during-cmd1', 'utf8');",
      ].join('\n'),
      'scripts/cmd2.mjs': [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('out2', { recursive: true });",
        "writeFileSync('out2/gen2.xml', '<testsuite name=\"s2\"><testcase name=\"ok\"/></testsuite>', 'utf8');",
      ].join('\n'),
    });
    const opts = parseOptions(['--repository', repository], VERIFY_CHECK_OPTIONS);
    const gitBin = gitExecutable(host, opts);
    const cfgText = JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'first',
              tool: 'node',
              args: ['scripts/cmd1.mjs', gitBin],
              format: 'junit-xml',
              reports: [{ files: 'out1/*.xml' }],
            },
            {
              name: 'second',
              tool: 'node',
              args: ['scripts/cmd2.mjs'],
              format: 'junit-xml',
              reports: [{ files: 'out2/*.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    });
    writeFileSync(join(repository, 'temrax.config.json'), cfgText, 'utf8');
    const execCfg = verifyExecutionSettings(resolveConfig({ project: cfgText }));
    const realSlots = openSlots({ stateRoot: placesOf(home).state, settings: execCfg });
    let dispatches = 0;
    const countingSlots: Slots = {
      ...realSlots,
      async acquire(request, options) {
        const hold = await realSlots.acquire(request, options);
        return {
          ...hold,
          async run(command, runOptions) {
            dispatches += 1;
            return hold.run(command, runOptions);
          },
        };
      },
    };
    assert.equal(await verifyCheck(host, opts, { slots: countingSlots }), EXIT.domainBlocked);
    const cmds = lastJson().commands as { name: string; status: string; reason?: string }[];
    const byName = new Map(cmds.map((c) => [c.name, c]));
    assert.equal(byName.get('first')?.status, 'passed');
    assert.equal(byName.get('second')?.status, 'not_run');
    assert.equal(byName.get('second')?.reason, 'report_tracked');
    assert.equal(
      dispatches,
      1,
      'reused hold must recheck index and skip dispatching second command',
    );
    assert.equal(readFileSync(join(repository, 'out2', 'kept2.xml'), 'utf8'), 'edited-during-cmd1');
    assert.equal(existsSync(join(repository, 'out2', 'gen2.xml')), false);
    assertNoDeliveryEvidence(repository, verify);
  }

  // 4. Nested repositories (staged submodule, untracked nested clone, nested worktree, index gitlink without `.git`): cleanup inside any of them refuses and leaves child files byte-for-byte intact; cleanup beside them still passes.
  {
    const { host, root, home, repository, verify, lastJson } = setupRepo(t, {
      'scripts/write-out.mjs': [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('out', { recursive: true });",
        "writeFileSync('out/generated.xml', '<testsuite name=\"s\"><testcase name=\"ok\"/></testsuite>', 'utf8');",
      ].join('\n'),
    });
    const headCommit = git(repository, ['rev-parse', 'HEAD']).trim();

    // (a) Staged submodule (`160000` in index, absent from HEAD) with uncommitted child edit.
    const vendorDir = join(repository, 'vendor');
    const stagedChild = join(vendorDir, 'reports', 'junit.xml');
    mkdirSync(join(stagedChild, '..'), { recursive: true });
    git(vendorDir, ['init']);
    writeFileSync(
      stagedChild,
      '<testsuite name="vendor"><testcase name="committed"/></testsuite>\n',
      'utf8',
    );
    git(vendorDir, ['add', 'reports/junit.xml']);
    git(vendorDir, ['commit', '-m', 'init vendor']);
    git(repository, ['add', 'vendor']);
    const stagedBytes =
      '<testsuite name="vendor"><testcase name="uncommitted-child-edit"/></testsuite>\n';
    writeFileSync(stagedChild, stagedBytes, 'utf8');

    // (b) Untracked nested clone (`.git` directory, not in HEAD or index).
    const cloneDir = join(repository, 'nested-clone');
    const cloneChild = join(cloneDir, 'reports', 'junit.xml');
    mkdirSync(join(cloneChild, '..'), { recursive: true });
    git(cloneDir, ['init']);
    const cloneBytes = '<testsuite name="clone"><testcase name="local-edit"/></testsuite>\n';
    writeFileSync(cloneChild, cloneBytes, 'utf8');

    // (c) Nested worktree (`.git` file pointing to an external repository, not in HEAD or index).
    const outerRepo = join(root, 'outer-worktree-origin');
    mkdirSync(outerRepo, { recursive: true });
    git(outerRepo, ['init']);
    writeFileSync(join(outerRepo, 'README.md'), 'outer\n', 'utf8');
    git(outerRepo, ['add', 'README.md']);
    git(outerRepo, ['commit', '-m', 'init outer']);
    const wtDir = join(repository, 'nested-wt');
    git(outerRepo, ['worktree', 'add', '-b', 'nested-branch', wtDir]);
    const wtChild = join(wtDir, 'reports', 'junit.xml');
    mkdirSync(join(wtChild, '..'), { recursive: true });
    const wtBytes = '<testsuite name="wt"><testcase name="wt-edit"/></testsuite>\n';
    writeFileSync(wtChild, wtBytes, 'utf8');

    // (d) Gitlink in index (`160000`) whose `.git` entry is missing on disk.
    const noGitDir = join(repository, 'vendor-nogit');
    const noGitChild = join(noGitDir, 'reports', 'junit.xml');
    mkdirSync(join(noGitChild, '..'), { recursive: true });
    const noGitBytes = '<testsuite name="nogit"><testcase name="orphan-gitlink"/></testsuite>\n';
    writeFileSync(noGitChild, noGitBytes, 'utf8');
    git(repository, ['update-index', '--add', '--cacheinfo', `160000,${headCommit},vendor-nogit`]);

    const cases = [
      {
        name: 'staged-submodule',
        folder: 'vendor',
        pattern: 'vendor/reports/*.xml',
        file: stagedChild,
        bytes: stagedBytes,
      },
      {
        name: 'untracked-clone',
        folder: 'nested-clone',
        pattern: 'nested-clone/reports/*.xml',
        file: cloneChild,
        bytes: cloneBytes,
      },
      {
        name: 'nested-worktree',
        folder: 'nested-wt',
        pattern: 'nested-wt/reports/*.xml',
        file: wtChild,
        bytes: wtBytes,
      },
      {
        name: 'gitlink-without-dotgit',
        folder: 'vendor-nogit',
        pattern: 'vendor-nogit/reports/*.xml',
        file: noGitChild,
        bytes: noGitBytes,
      },
    ] as const;

    const opts = parseOptions(['--repository', repository], VERIFY_CHECK_OPTIONS);
    const gitBin = gitExecutable(host, opts);

    for (const c of cases) {
      const cfgText = JSON.stringify({
        schemaVersion: 10,
        evidence: {
          verify: { effectLevel: 'required' },
          stack: {
            adapter: 'command',
            commands: [
              {
                name: c.name,
                tool: 'node',
                args: ['scripts/write-out.mjs'],
                format: 'junit-xml',
                reports: [{ files: c.pattern }],
              },
            ],
          },
        },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      });
      writeFileSync(join(repository, 'temrax.config.json'), cfgText, 'utf8');
      const execCfg = verifyExecutionSettings(resolveConfig({ project: cfgText }));
      const realSlots = openSlots({ stateRoot: placesOf(home).state, settings: execCfg });
      let dispatches = 0;
      const countingSlots: Slots = {
        ...realSlots,
        async acquire(request, options) {
          const hold = await realSlots.acquire(request, options);
          return {
            ...hold,
            async run(command, runOptions) {
              dispatches += 1;
              return hold.run(command, runOptions);
            },
          };
        },
      };
      assert.equal(
        await verifyCheck(host, opts, { slots: countingSlots }),
        EXIT.domainBlocked,
        c.name,
      );
      const ans = lastJson();
      assert.equal(ans.outcome, 'not_run', c.name);
      assert.equal(ans.provesDelivery, false, c.name);
      const cmd = (
        ans.commands as { name: string; status: string; reason?: string; hint?: string }[]
      )[0]!;
      assert.equal(cmd.name, c.name);
      assert.equal(cmd.status, 'not_run', c.name);
      assert.equal(cmd.reason, 'report_tracked', c.name);
      assert.match(cmd.hint ?? '', new RegExp(`another repository "${c.folder}"`, 'u'), c.name);
      assert.equal(dispatches, 0, `${c.name}: must never dispatch`);
      assert.equal(readFileSync(c.file, 'utf8'), c.bytes, `${c.name}: child file must survive`);

      // Direct deletion-time guard inside run-command (`protectIndex: true`).
      const directReport = join(placesOf(home).state, `direct-nested-${c.name}`, 'index.json');
      mkdirSync(join(directReport, '..'), { recursive: true });
      const directExit = await runCommand(
        {
          name: c.name,
          cwd: '.',
          start: host.node,
          file: null,
          args: ['scripts/write-out.mjs'],
          format: 'junit-xml',
          reports: [{ files: c.pattern }],
          git: gitBin,
          protectIndex: true,
        },
        directReport,
        repository,
      );
      assert.equal(directExit, 0, c.name);
      const directIndex = JSON.parse(readFileSync(directReport, 'utf8')) as {
        refusal: string | null;
      };
      assert.match(
        directIndex.refusal ?? '',
        new RegExp(`belongs to another repository "${c.folder}"`, 'u'),
        c.name,
      );
      assert.equal(readFileSync(c.file, 'utf8'), c.bytes, `${c.name}: direct guard must preserve`);
    }

    // Valid counterpart: with all four nested repositories present, cleanup of an ordinary old report beside them still runs and passes.
    const staleOutside = join(repository, 'out', 'stale.xml');
    mkdirSync(join(staleOutside, '..'), { recursive: true });
    writeFileSync(staleOutside, '<testsuite name="old"><testcase name="stale"/></testsuite>\n');
    const outsideCfg = JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'outside-cleanup',
              tool: 'node',
              args: ['scripts/write-out.mjs'],
              format: 'junit-xml',
              reports: [{ files: 'out/*.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    });
    writeFileSync(join(repository, 'temrax.config.json'), outsideCfg, 'utf8');
    const execCfg = verifyExecutionSettings(resolveConfig({ project: outsideCfg }));
    const realSlots = openSlots({ stateRoot: placesOf(home).state, settings: execCfg });
    let dispatches = 0;
    const countingSlots: Slots = {
      ...realSlots,
      async acquire(request, options) {
        const hold = await realSlots.acquire(request, options);
        return {
          ...hold,
          async run(command, runOptions) {
            dispatches += 1;
            return hold.run(command, runOptions);
          },
        };
      },
    };
    assert.equal(await verifyCheck(host, opts, { slots: countingSlots }), EXIT.passed);
    assert.equal(lastJson().outcome, 'passed');
    assert.equal(dispatches, 1);
    assert.equal(existsSync(staleOutside), false);
    for (const c of cases) assert.equal(readFileSync(c.file, 'utf8'), c.bytes, c.name);
    // Unreadable folder along the path refuses and each folder is probed at most once.
    const cache = new Map<string, 'clean' | 'repo' | 'unreadable'>();
    let probes = 0;
    const probe = (file: string) => {
      probes += 1;
      const err = new Error('denied') as NodeJS.ErrnoException;
      err.code = file.includes('locked') ? 'EACCES' : 'ENOENT';
      throw err;
    };
    assert.equal(nestedRepositoryOf(repository, 'a/b/one.xml', [], cache, probe), null);
    assert.equal(probes, 2);
    assert.equal(nestedRepositoryOf(repository, 'a/b/two.xml', [], cache, probe), null);
    assert.equal(probes, 2, 'cached folders must not be probed again');
    assert.deepEqual(nestedRepositoryOf(repository, 'locked/sub/a.xml', [], cache, probe), {
      kind: 'unreadable',
      path: 'locked',
    });
    assertNoDeliveryEvidence(repository, verify);
  }
});

test('V1.362: verify check adapts build-stop local prerequisite and branch-repair hint without telling the user to commit or push', async (t) => {
  const { host, repository, lastJson } = setupRepo(t, {
    'scripts/fail-build.mjs': 'console.error("Wrong SDK version"); process.exit(1);\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'build-stop',
              tool: 'node',
              args: ['scripts/fail-build.mjs'],
              format: 'junit-xml',
              reports: [{ files: 'out/*.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });

  assert.equal(
    await run(['verify', 'check', '--repository', repository], host),
    EXIT.domainBlocked,
  );
  const cmd = (lastJson().commands as { hint?: string }[])[0]!;
  assert.match(
    cmd.hint ?? '',
    /If this computer lacks what the project asks for, install it and run "temrax verify check" again \(no commit needed\)\. Otherwise fix the cause or update temrax\.config\.json, then run "temrax verify check" again\./u,
  );
  assert.doesNotMatch(cmd.hint ?? '', /commit, push/u);
});
