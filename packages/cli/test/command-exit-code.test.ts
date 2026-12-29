// Required checks without test cases (`format: "exit-code"`, V1.338 / L6):
// exit code 0 passes only for a command explicitly declared as `exit-code` with `reports: "stdout"`.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { identifyStep } from '@temrax/core/evidence';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { StackRequest } from '@temrax/schema/stack-protocol';
import { canonicalJson, localEvidenceStore } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { commandStack } from '../src/commands/adapter.ts';
import { reportReader } from '../src/commands/formats/index.ts';
import {
  indexPath,
  judgeCheck,
  judgeReports,
  readIndex,
  type ReportIndex,
} from '../src/commands/judge.ts';
import { reportedInGreenRun } from '../src/commands/values.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  commitAll,
  configuration,
  makeRepository,
  PASSED,
  runOnce,
  type Files,
} from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const AUDIT_OK = "process.stdout.write('found 0 vulnerabilities\\n');\n";
const AUDIT_RED = "process.stderr.write('1 high severity vulnerability\\n');\nprocess.exit(1);\n";
const AUDIT_STDOUT_RED =
  "process.stdout.write('license violation in dep-x\\n');\nprocess.exit(2);\n";
const AUDIT_SILENT_RED = 'process.exit(1);\n';
const EMPTY_JUNIT = "process.stdout.write('<testsuites/>\\n');\n";

const auditCommand = (change: Partial<TestCommandConfig> = {}): TestCommandConfig => ({
  name: 'audit',
  tool: 'node',
  args: ['scripts/audit.mjs'],
  format: 'exit-code',
  reports: 'stdout',
  ...change,
});

function initProject(t: TestContext, files: Files) {
  const { root, host: plain, lines } = makeHost(t);
  const host = {
    ...plain,
    terminal: () => ({
      show: () => undefined,
      ask: async () => assert.fail('setup never prompts'),
    }),
  };
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  return {
    folder,
    read: () => readFileSync(join(folder, 'temrax.config.json'), 'utf8'),
    async init(...options: string[]) {
      const execution = () => assert.fail('setup started a job');
      const exit = await run(['init', '--repository', folder, ...options], { ...host, execution });
      return { exit, answer: JSON.parse(lines.at(-1)!) as Record<string, any> };
    },
  };
}

function askEvidence(
  commands: readonly { readonly name: string; readonly format: string }[],
  reports: string,
  name: string,
  exit: number | null,
) {
  const stack = commandStack(commands, reports);
  const ask = (operation: string, input: unknown) =>
    stack.answer({
      protocol: 'temrax-stack',
      version: 1,
      operation,
      tree: 'a'.repeat(40),
      input,
    } as StackRequest) as { outcome: string; reason?: string; output?: any };
  const members = [`.temrax/commands/${name}`];
  const { step } = ask('steps', { groups: [{ group: name, members }] }).output.steps[0];
  return ask('evidence', { step: identifyStep(step), report: indexPath(name), exit });
}

test('case 1: exit-code check passes at exit 0 beside tests and as the sole or narrowed command', async (t) => {
  const files: Files = {
    'plan.json': JSON.stringify({ write: { 'target/a.xml': PASSED } }),
    'scripts/audit.mjs': AUDIT_OK,
  };
  const world = makeHost(t);
  const repository = makeRepository(world.root, {
    'temrax.config.json': JSON.stringify(
      configuration([command({ paths: ['src/'] }), auditCommand({ paths: ['policy/'] })]),
    ),
    ...files,
    'policy/rules.txt': 'v1\n',
  });
  const base = git(repository, ['rev-parse', 'HEAD']);
  commitAll(repository, { 'policy/rules.txt': 'v2\n' });

  const [beside, sole, narrowedExit] = await Promise.all([
    commandWorld(t, files, configuration([command(), auditCommand()])).verify(),
    commandWorld(t, { 'scripts/audit.mjs': AUDIT_OK }, configuration([auditCommand()])).verify(),
    run(
      ['verify', 'run', '--repository', repository, '--base', base, '--git', gitPath()],
      world.host,
    ),
  ]);

  assert.equal(beside.exit, EXIT.passed, JSON.stringify(beside.line));
  assert.equal(beside.line.outcome, 'passed');
  assert.match(beside.line.green, /^[0-9a-f]{64}$/u);
  const auditObligation = beside.line.obligations.find(
    (entry: { label: string }) => entry.label === 'audit',
  );
  assert.deepEqual(auditObligation.cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
  const auditAnswer = beside.line.commands.find(
    (entry: { name: string }) => entry.name === 'audit',
  );
  assert.deepEqual(auditAnswer, {
    name: 'audit',
    exit: 0,
    failed: [],
    flaky: [],
    problems: [],
    stillRunning: [],
  });

  assert.equal(sole.exit, EXIT.passed, JSON.stringify(sole.line));
  assert.equal(sole.line.outcome, 'passed');
  assert.match(sole.line.green, /^[0-9a-f]{64}$/u);

  const narrowedLine = JSON.parse(world.lines.at(-1)!) as Record<string, any>;
  assert.equal(narrowedExit, EXIT.passed, JSON.stringify(narrowedLine));
  assert.equal(narrowedLine.outcome, 'passed');
  assert.deepEqual(
    narrowedLine.skippedCommands.map((entry: { name: string }) => entry.name),
    ['tests'],
  );
  assert.deepEqual(
    narrowedLine.commands.map((entry: { name: string }) => entry.name),
    ['audit'],
  );
});

test('case 2: empty junit-xml stays blocked and test readers refuse expected "none"', async (t) => {
  const [emptyXml, plainAsJunit] = await Promise.all([
    commandWorld(
      t,
      { 'scripts/empty.mjs': EMPTY_JUNIT },
      configuration([
        {
          name: 'tests',
          tool: 'node',
          args: ['scripts/empty.mjs'],
          format: 'junit-xml',
          reports: 'stdout',
        },
      ]),
    ).verify(),
    commandWorld(
      t,
      { 'scripts/audit.mjs': AUDIT_OK },
      configuration([auditCommand({ format: 'junit-xml' })]),
    ).verify(),
  ]);

  assert.equal(emptyXml.exit, EXIT.domainBlocked);
  assert.equal(emptyXml.line.reason, 'no_results');
  assert.equal(emptyXml.line.green, null);
  assert.deepEqual(emptyXml.line.commands[0].problems, ['The reports name no test.']);

  assert.equal(plainAsJunit.exit, EXIT.domainBlocked);
  assert.equal(plainAsJunit.line.reason, 'no_results');
  assert.equal(plainAsJunit.line.green, null);

  // Test reader must explicitly refuse expected: "none" before iterating expected entries.
  const noneIndex: ReportIndex = {
    schemaVersion: 1,
    kind: 'command-reports',
    command: 'tests',
    refusal: null,
    problems: [],
    exit: 0,
    process: { runner: 1, parent: 2, command: 3, startedAt: 10, endedAt: 20 },
    expected: 'none',
    reports: [],
  };
  const judged = judgeReports(noneIndex, reportReader('junit-xml')!, () =>
    assert.fail('must not read copies for expected "none"'),
  );
  assert.equal(judged.passed, 0);
  assert.deepEqual(judged.failed, []);
  assert.ok(judged.problems.length > 0);
});

test('case 3: red exit-code check fails with check-specific problems, output, hint, and retry tracking', async (t) => {
  const retryMarker = join(makeHost(t).root, 'audit-retry-marker');
  const flakyAudit = `import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync(${JSON.stringify(retryMarker)})) {
  writeFileSync(${JSON.stringify(retryMarker)}, '1');
  process.stderr.write('transient network error\\n');
  process.exit(1);
}
process.exit(0);
`;
  const [red, stdoutRed, silent, retried] = await Promise.all([
    commandWorld(t, { 'scripts/audit.mjs': AUDIT_RED }, configuration([auditCommand()])).verify(),
    commandWorld(
      t,
      { 'scripts/audit.mjs': AUDIT_STDOUT_RED },
      configuration([auditCommand()]),
    ).verify(),
    commandWorld(
      t,
      { 'scripts/audit.mjs': AUDIT_SILENT_RED },
      configuration([auditCommand()]),
    ).verify(),
    commandWorld(t, { 'scripts/audit.mjs': flakyAudit }, configuration([auditCommand()])).verify(),
  ]);

  assert.equal(red.exit, EXIT.domainBlocked);
  assert.equal(red.line.outcome, 'failed');
  assert.equal(red.line.reason, 'red_evidence');
  assert.equal(red.line.green, null);
  assert.deepEqual(red.line.commands[0].failed, ['audit']);
  assert.equal(red.line.commands[0].exit, 1);
  assert.equal(red.line.commands[0].problems[0], 'The check ended with exit code 1.');
  assert.match(red.line.commands[0].problems[1] ?? '', /1 high severity vulnerability/u);
  assert.equal(typeof red.line.commands[0].output, 'string');
  assert.match(readFileSync(red.line.commands[0].output, 'utf8'), /1 high severity vulnerability/u);
  assert.doesNotMatch(red.line.hint, /before the tests ran|before writing any test report/u);
  assert.match(red.line.hint, /check failed/iu);

  // Stdout-only failure is also captured into output and problems[1].
  assert.equal(stdoutRed.exit, EXIT.domainBlocked);
  assert.equal(stdoutRed.line.reason, 'red_evidence');
  assert.equal(stdoutRed.line.commands[0].exit, 2);
  assert.equal(stdoutRed.line.commands[0].problems[0], 'The check ended with exit code 2.');
  assert.match(stdoutRed.line.commands[0].problems[1] ?? '', /license violation in dep-x/u);
  assert.equal(typeof stdoutRed.line.commands[0].output, 'string');
  assert.match(readFileSync(stdoutRed.line.commands[0].output, 'utf8'), /license violation/u);

  assert.equal(silent.exit, EXIT.domainBlocked);
  assert.equal(silent.line.reason, 'red_evidence');
  assert.deepEqual(silent.line.commands[0].failed, ['audit']);
  assert.deepEqual(silent.line.commands[0].problems, ['The check ended with exit code 1.']);
  assert.equal(silent.line.commands[0].output, undefined);
  assert.doesNotMatch(silent.line.hint, /files under "reports"|before the tests ran/u);
  assert.match(silent.line.hint, /check failed/iu);

  // Numeric exit 1 on attempt 1 followed by exit 0 on attempt 2 records the retried check name.
  assert.equal(retried.exit, EXIT.passed, JSON.stringify(retried.line));
  assert.equal(retried.line.outcome, 'passed');
  assert.deepEqual(retried.line.retried, [{ step: 'audit', failed: ['audit'] }]);
});

test('case 4: exit-code check that cannot start blocks with no_results and never turns green', async (t) => {
  const [refused, swapped] = await Promise.all([
    runOnce(t, auditCommand({ cwd: 'sec' }), { 'scripts/audit.mjs': AUDIT_OK }, (repository) => {
      if (process.platform !== 'win32')
        symlinkSync(join(repository, 'scripts'), join(repository, 'sec'));
      return { start: process.execPath, file: null };
    }),
    runOnce(t, auditCommand(), { 'scripts/audit.mjs': AUDIT_OK }, () => ({
      start: process.execPath,
      file: join(process.cwd(), 'not-the-planned-binary'),
    })),
  ]);
  // Runner returns 0 on refusal so verification blocks without retry, and adapter refuses tool_failed.
  assert.equal(refused.exit, 0);
  assert.equal(refused.evidence, 'tool_failed');
  const raw = readFileSync(join(refused.reports, ...indexPath('audit').split('/')));
  const index = readIndex(raw, 'audit');
  assert.ok(index !== null);
  assert.equal(index.exit, null);
  assert.match(index.refusal ?? '', /^The command did not start:/u);

  assert.equal(swapped.exit, 0);
  assert.equal(swapped.evidence, 'tool_failed');
});

test('case 5: signal kill refuses without retry; forged or mismatched index and supervisor interrupt never pass', async (t) => {
  // Direct index integrity checks in commandStack and judgeCheck for exit-code.
  const { reports } = await runOnce(t, auditCommand(), { 'scripts/audit.mjs': AUDIT_OK });
  const file = join(reports, ...indexPath('audit').split('/'));
  const valid = JSON.parse(readFileSync(file, 'utf8')) as ReportIndex;
  assert.equal(valid.expected, 'none');
  assert.equal(valid.reports.length, 0);
  assert.notEqual(valid.process.command, null);

  // Valid twin passes with matching exit 0.
  const ok = askEvidence([{ name: 'audit', format: 'exit-code' }], reports, 'audit', 0);
  assert.equal(ok.outcome, 'answered');
  assert.deepEqual(ok.output.cases, { total: 1, passed: 1, failed: 0, skipped: 0 });

  // Exit mismatch (adapter saw exit 1 while index claims exit 0) must be refused.
  const mismatch = askEvidence([{ name: 'audit', format: 'exit-code' }], reports, 'audit', 1);
  assert.equal(mismatch.outcome, 'refused');
  assert.equal(mismatch.reason, 'tool_failed');

  // Cross-platform signal-refused index: judgeCheck surfaces refusal and adapter refuses tool_failed.
  const signalRefused: ReportIndex = {
    ...valid,
    refusal: 'The check was stopped by signal SIGTERM.',
    exit: null,
  };
  delete (signalRefused as { values?: unknown }).values;
  assert.deepEqual(judgeCheck(signalRefused), {
    passed: 0,
    failed: [],
    skipped: 0,
    flaky: [],
    problems: ['The check was stopped by signal SIGTERM.'],
  });
  writeFileSync(file, JSON.stringify(signalRefused));
  const signalEvidence = askEvidence([{ name: 'audit', format: 'exit-code' }], reports, 'audit', 0);
  assert.equal(signalEvidence.outcome, 'refused');
  assert.equal(signalEvidence.reason, 'tool_failed');

  // Mutated indices: process.command null, non-empty reports, non-empty problems, wrong expected.
  for (const broken of [
    { ...valid, process: { ...valid.process, command: null } },
    { ...valid, reports: [{ path: 'x', size: 0, sha256: '0'.repeat(64) }] },
    { ...valid, problems: ['unreadable'] },
    { ...valid, expected: 'stdout' as const },
  ]) {
    writeFileSync(file, JSON.stringify(broken));
    const bad = askEvidence([{ name: 'audit', format: 'exit-code' }], reports, 'audit', 0);
    assert.equal(bad.outcome, 'refused', JSON.stringify(broken));
    assert.equal(bad.reason, 'tool_failed');
  }

  // Test command configured as junit-xml must refuse an exit-code index carrying expected: "none".
  writeFileSync(file, JSON.stringify(valid));
  const spoofedTest = askEvidence([{ name: 'audit', format: 'junit-xml' }], reports, 'audit', 0);
  assert.equal(spoofedTest.outcome, 'refused');
  assert.equal(spoofedTest.reason, 'tool_failed');

  // Child killed by signal on attempt 1 while attempt 2 would exit 0 must block no_results without retry.
  if (process.platform !== 'win32') {
    const marker = join(reports, 'attempt-1-marker');
    const signalScript = `import { existsSync, writeFileSync } from 'node:fs';
if (!existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, '1');
  process.kill(process.pid, 'SIGTERM');
}
process.exit(0);
`;
    const killed = await commandWorld(
      t,
      { 'scripts/audit.mjs': signalScript },
      configuration([auditCommand()]),
    ).verify();
    assert.equal(killed.exit, EXIT.domainBlocked);
    assert.equal(killed.line.outcome, 'blocked');
    assert.equal(killed.line.reason, 'no_results');
    assert.equal(killed.line.green, null);
    assert.equal(killed.line.commands[0].exit, null);
    assert.match(killed.line.commands[0].problems[0] ?? '', /signal/iu);
    assert.doesNotMatch(killed.line.commands[0].problems[0] ?? '', /did not finish/u);
  }

  // Supervisor interruption of a hanging exit-code check blocks as `interrupted` ("The command did not finish.").
  const witness = join(makeHost(t).root, 'check-started');
  const hanging = commandWorld(
    t,
    {
      'scripts/audit.mjs': `import { writeFileSync } from 'node:fs';
process.stdout.write('scanning dependencies...\\n', () => {
  writeFileSync(${JSON.stringify(witness)}, 'started');
});
setInterval(() => {}, 1000);
`,
    },
    configuration([auditCommand()]),
  );
  const before = process.listeners('SIGTERM');
  const running = hanging.verify();
  const ended = running.then(() => true);
  while (!existsSync(witness)) {
    if (await Promise.race([ended, delay(25, false)]))
      assert.fail('check ended before signalling start');
  }
  for (const listener of process.listeners('SIGTERM'))
    if (!before.includes(listener)) listener('SIGTERM');
  const interrupted = await running;
  assert.equal(interrupted.exit, EXIT.domainBlocked);
  assert.equal(interrupted.line.outcome, 'blocked');
  assert.equal(interrupted.line.reason, 'interrupted', JSON.stringify(interrupted.line));
  assert.equal(interrupted.line.green, null);
  assert.deepEqual(interrupted.line.commands[0].problems, ['The command did not finish.']);
  assert.equal(typeof interrupted.line.commands[0].output, 'string');
  assert.match(readFileSync(interrupted.line.commands[0].output, 'utf8'), /scanning dependencies/u);
});

test('case 6: missing program or cwd blocks at stage plan before any dispatch', async (t) => {
  const [missingTool, missingFolder] = await Promise.all([
    commandWorld(
      t,
      { 'scripts/audit.mjs': AUDIT_OK },
      configuration([auditCommand({ tool: 'no-such-scanner-v1338', args: [] })]),
    ).verify(),
    commandWorld(
      t,
      { 'scripts/audit.mjs': AUDIT_OK },
      configuration([auditCommand({ cwd: 'absent-security' })]),
    ).verify(),
  ]);

  assert.equal(missingTool.exit, EXIT.domainBlocked);
  assert.equal(missingTool.line.stage, 'plan');
  assert.equal(missingTool.line.reason, 'tool_missing');

  assert.equal(missingFolder.exit, EXIT.domainBlocked);
  assert.equal(missingFolder.line.stage, 'plan');
  assert.equal(missingFolder.line.reason, 'folder_missing');
});

test('case 7: format exit-code with file reports is refused in verify and init without deleting files', async (t) => {
  const badConfig = configuration([auditCommand({ reports: [{ files: 'target/*.xml' }] })]);
  const world = commandWorld(
    t,
    { 'scripts/audit.mjs': AUDIT_OK, 'target/keep.xml': PASSED },
    badConfig,
  );
  const res = await world.verify();
  assert.equal(res.exit, EXIT.domainBlocked);
  assert.equal(res.line.stage, 'plan');
  assert.equal(res.line.reason, 'commands_unsupported');
  assert.equal(res.line.detail.reason, 'exit_code_requires_stdout');
  assert.match(res.line.detail.hint, /stdout/u);
  // Existing tracked/untracked report target was never touched.
  assert.equal(existsSync(join(world.repository, 'target', 'keep.xml')), true);

  // `temrax init` refuses `--test-format exit-code` with file reports before writing any file.
  const repo = initProject(t, {
    'package.json': JSON.stringify({ name: 'toy', scripts: { test: 'node --test' } }),
    'scripts/audit.mjs': AUDIT_OK,
  });
  const badInit = await repo.init(
    '--test-command',
    'node scripts/audit.mjs',
    '--test-format',
    'exit-code',
    '--test-reports',
    'target/*.xml',
  );
  assert.equal(badInit.exit, EXIT.refused);
  assert.equal(badInit.answer.refusal, 'invalid_option');
  assert.match(badInit.answer.message, /stdout/u);
  assert.equal(existsSync(join(repo.folder, 'temrax.config.json')), false);

  // Re-init on an existing broken config with exit-code + file reports names stdout, not "Add a test command".
  writeFileSync(join(repo.folder, 'temrax.config.json'), JSON.stringify(badConfig, null, 2));
  const reinit = await repo.init();
  assert.equal(reinit.exit, EXIT.refused);
  assert.match(reinit.answer.message, /stdout/u);
  assert.doesNotMatch(reinit.answer.message, /Add a test command/u);
});

test('case 8: plain init never proposes exit-code; explicit flags write exit-code + stdout', async (t) => {
  const files: Files = {
    'package.json': JSON.stringify({
      name: 'toy',
      type: 'module',
      scripts: { test: 'node --test' },
    }),
    'test/sum.test.js':
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    'scripts/audit.mjs': AUDIT_OK,
  };
  const plain = initProject(t, files);
  const explicit = initProject(t, files);
  const [plainRes, expRes] = await Promise.all([
    plain.init(),
    explicit.init(
      '--test-command',
      'node --test --test-reporter=junit test/sum.test.js',
      '--test-reports',
      'stdout',
      '--test-format',
      'junit-xml',
      '--test-command',
      'node scripts/audit.mjs',
      '--test-reports',
      'stdout',
      '--test-format',
      'exit-code',
    ),
  ]);
  assert.equal(plainRes.exit, EXIT.passed);
  assert.equal(plainRes.answer.stack, 'node');
  assert.equal(JSON.parse(plain.read()).schemaVersion, 7);

  assert.equal(expRes.exit, EXIT.passed, JSON.stringify(expRes.answer));
  const written = JSON.parse(explicit.read());
  assert.equal(written.schemaVersion, 10);
  assert.equal(written.evidence.stack.adapter, 'command');
  assert.equal(written.evidence.stack.commands[0].format, 'junit-xml');
  assert.equal(written.evidence.stack.commands[1].format, 'exit-code');
  assert.equal(written.evidence.stack.commands[1].reports, 'stdout');
});

test('case 9: L1 seam records check values only for green configured exit-code checks and strips env', async (t) => {
  const envCheck = `const seen = {
  proof: process.env.TEMRAX_PROOF ?? null,
  images: process.env.TEMRAX_IMAGE_REPORTS ?? null,
};
if (seen.proof !== null || seen.images !== null) {
  process.stderr.write(JSON.stringify(seen) + '\\n');
  process.exit(1);
}
process.exit(0);
`;
  const prevProof = process.env['TEMRAX_PROOF'];
  const prevImages = process.env['TEMRAX_IMAGE_REPORTS'];
  process.env['TEMRAX_PROOF'] = 'inherited-proof-path';
  process.env['TEMRAX_IMAGE_REPORTS'] = 'inherited-images-path';
  t.after(() => {
    if (prevProof === undefined) delete process.env['TEMRAX_PROOF'];
    else process.env['TEMRAX_PROOF'] = prevProof;
    if (prevImages === undefined) delete process.env['TEMRAX_IMAGE_REPORTS'];
    else process.env['TEMRAX_IMAGE_REPORTS'] = prevImages;
  });

  const greenWorld = commandWorld(
    t,
    { 'scripts/audit.mjs': AUDIT_OK },
    configuration([auditCommand()]),
  );
  const spoofWorld = commandWorld(
    t,
    {
      'scripts/spoof.mjs': `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.TEMRAX_PROOF, 'audit=passed\\n');
process.stdout.write(${JSON.stringify(PASSED)});
`,
    },
    configuration([
      {
        name: 'audit',
        tool: 'node',
        args: ['scripts/spoof.mjs'],
        format: 'junit-xml',
        reports: 'stdout',
      },
    ]),
  );
  const [ran, redRun, greenRes, spoofRes] = await Promise.all([
    runOnce(t, auditCommand(), { 'scripts/audit.mjs': envCheck }),
    runOnce(t, auditCommand(), { 'scripts/audit.mjs': AUDIT_RED }),
    greenWorld.verify(),
    spoofWorld.verify(),
  ]);

  assert.equal(ran.exit, 0);
  assert.deepEqual(ran.evidence, { total: 1, passed: 1, failed: 0, skipped: 0 });
  const greenIndex = readIndex(
    readFileSync(join(ran.reports, ...indexPath('audit').split('/'))),
    'audit',
  );
  assert.deepEqual(greenIndex?.values, {
    problem: null,
    names: [{ name: 'audit', seen: ['passed'], withheld: null }],
  });

  // Red check never writes values into ReportIndex.
  assert.equal(redRun.exit, 1);
  const redIndex = readIndex(
    readFileSync(join(redRun.reports, ...indexPath('audit').split('/'))),
    'audit',
  );
  assert.ok(redIndex !== null);
  assert.equal('values' in redIndex, false);

  // Full green run: reportedInGreenRun sets `check: true` only with matching configured `checks`.
  assert.equal(greenRes.exit, EXIT.passed, JSON.stringify(greenRes.line));
  const store = localEvidenceStore(join(greenWorld.home, '.temrax', 'state', 'verify', 'evidence'));
  const withChecks = await reportedInGreenRun(store, greenRes.line.green, new Set(['audit']));
  assert.deepEqual(
    withChecks?.map(({ command: cmd, check, reported }) => ({ command: cmd, check, reported })),
    [
      {
        command: 'audit',
        check: true,
        reported: { problem: null, names: [{ name: 'audit', seen: ['passed'], withheld: null }] },
      },
    ],
  );
  // Fail-closed: omitting `checks` (or not declaring `audit` as exit-code) never accepts expected: "none".
  const withoutChecks = await reportedInGreenRun(store, greenRes.line.green);
  assert.deepEqual(
    withoutChecks?.map(({ command: cmd, check, reported }) => ({ command: cmd, check, reported })),
    [{ command: null, check: undefined, reported: { problem: 'unreadable_values', names: [] } }],
  );

  // Spoof attempt: a junit-xml command named `audit` writing `audit=passed` via TEMRAX_PROOF never gets `check: true`.
  assert.equal(spoofRes.exit, EXIT.passed, JSON.stringify(spoofRes.line));
  const spoofStore = localEvidenceStore(
    join(spoofWorld.home, '.temrax', 'state', 'verify', 'evidence'),
  );
  const spoofPlain = await reportedInGreenRun(spoofStore, spoofRes.line.green);
  assert.equal(spoofPlain?.[0]?.check, undefined);
  assert.equal(spoofPlain?.[0]?.command, 'audit');
  // Even if `checks` mistakenly named `audit`, a junit-xml index (`expected: "stdout"`) is rejected.
  const spoofMismatch = await reportedInGreenRun(
    spoofStore,
    spoofRes.line.green,
    new Set(['audit']),
  );
  assert.equal(spoofMismatch?.[0]?.check, undefined);
  assert.deepEqual(spoofMismatch?.[0]?.reported, { problem: 'unreadable_values', names: [] });

  // Forged expected: "none" store entries carrying extra names, wrong values, or missing values are rejected.
  const forgedStore = localEvidenceStore(join(makeHost(t).root, 'forged-store'));
  const put = (value: unknown) => forgedStore.put(Buffer.from(canonicalJson(value)));
  const storeGreen = async (indexObj: Record<string, unknown>) => {
    const report = await put(indexObj);
    const step = '1'.repeat(64);
    const runId = 'a'.repeat(32);
    const finishedAt = '2026-12-01T12:00:00Z';
    const record = await put({
      schemaVersion: 1,
      kind: 'step-record',
      run: runId,
      step,
      class: 'test',
      origin: 'fresh',
      attempt: 1,
      outcome: 'passed',
      receipt: {
        dispatch: '6'.repeat(64),
        endedAt: finishedAt,
        exit: 0,
        report,
        cases: { total: 1, passed: 1, skipped: 0, failed: 0 },
        outputs: null,
      },
      original: null,
    });
    return put({
      schemaVersion: 1,
      kind: 'green-record',
      binding: {
        head: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        base: 'c'.repeat(40),
        package: 'EXAMPLE.1',
        contract: '1'.repeat(64),
        profile: '2'.repeat(64),
        basePlan: '3'.repeat(64),
      },
      mode: 'required',
      scaffold: '4'.repeat(64),
      approval: '5'.repeat(64),
      run: runId,
      steps: [{ step, record }],
      finishedAt,
    });
  };
  const baseCheckIndex = {
    schemaVersion: 1,
    kind: 'command-reports',
    command: 'audit',
    refusal: null,
    problems: [],
    exit: 0,
    process: { runner: 1, parent: 1, command: 2, startedAt: 0, endedAt: 1 },
    expected: 'none',
    reports: [],
  };
  for (const bad of [
    baseCheckIndex,
    {
      ...baseCheckIndex,
      values: { problem: null, names: [{ name: 'balance-after', seen: ['2'], withheld: null }] },
    },
    {
      ...baseCheckIndex,
      values: { problem: null, names: [{ name: 'audit', seen: ['2'], withheld: null }] },
    },
    {
      ...baseCheckIndex,
      values: {
        problem: null,
        names: [
          { name: 'audit', seen: ['passed'], withheld: null },
          { name: 'other', seen: ['1'], withheld: null },
        ],
      },
    },
  ]) {
    const digest = await storeGreen(bad);
    const out = await reportedInGreenRun(forgedStore, digest, new Set(['audit']));
    assert.deepEqual(
      out?.map(({ command: cmd, check, reported }) => ({ command: cmd, check, reported })),
      [{ command: null, check: undefined, reported: { problem: 'unreadable_values', names: [] } }],
      JSON.stringify(bad),
    );
  }
  // Valid non-criterion command name (uppercase) writes empty names and is accepted as check: true.
  const nonCriterion = await storeGreen({
    ...baseCheckIndex,
    command: 'AuditCheck',
    values: { problem: null, names: [] },
  });
  const okNonCriterion = await reportedInGreenRun(
    forgedStore,
    nonCriterion,
    new Set(['AuditCheck']),
  );
  assert.deepEqual(
    okNonCriterion?.map(({ command: cmd, check, reported }) => ({ command: cmd, check, reported })),
    [{ command: 'AuditCheck', check: true, reported: { problem: null, names: [] } }],
  );
});
