// Claim 8 at the step environment (`temrax verify` and `temrax doctor`): on Windows two spellings of
// one environment name with different values stop every command that builds the step environment
// (`environment_ambiguous`) before a state folder is made or a step starts, beside the twins that
// are accepted (one spelling, or two spellings with one value). The fixed lists of names and the
// valid environments are shown in `verify-run.test.ts` and `doctor-verify.test.ts`.
//
// A Windows environment block with two spellings of one name exists only on Windows, so the command
// cases run there and skip elsewhere with that reason. The nearest public entry that runs on every
// platform is `stepEnvironment` with the platform given: it decides the ambiguity for both. Every
// name and value is invented; no network, no port.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import type { DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { stepEnvironment } from '../src/verify-plan.ts';
import { gitPath, makeWorld } from './support/world.ts';

const SKIP_OFF_WINDOWS =
  process.platform === 'win32' ? false : 'two spellings of one name exist only on Windows';
const passing = "import test from 'node:test';\ntest('adds', () => {});\n";
const PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
  '.gitignore': '.temrax/\n',
};
const CONTRACT = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
};

test('claim 8 at the step environment (the function every command asks, every platform)', () => {
  const windows = (environment: Record<string, string | undefined>) =>
    stepEnvironment('win32', environment);
  // Two spellings of one name with different values are ambiguous, in either order and for any
  // name of the list.
  assert.equal(windows({ PATH: 'one', Path: 'two' }), null);
  assert.equal(windows({ Path: 'two', PATH: 'one' }), null);
  assert.equal(windows({ systemroot: 'one', SystemRoot: 'two' }), null);
  assert.equal(windows({ TEMP: 'one', temp: 'two', Temp: 'one' }), null);
  // The twins: one spelling, two spellings with one value (taken under the listed spelling), an
  // undefined value that is no value, and names outside the list that never reach a step.
  assert.deepEqual(windows({ Path: 'one' }), { PATH: 'one' });
  assert.deepEqual(windows({ PATH: 'one', Path: 'one' }), { PATH: 'one' });
  assert.deepEqual(windows({ PATH: 'one', Path: undefined }), { PATH: 'one' });
  assert.deepEqual(windows({ appdata: 'roaming-example' }), { APPDATA: 'roaming-example' });
  assert.deepEqual(windows({ APPDATA: 'one', appdata: 'one' }), { APPDATA: 'one' });
  assert.equal(windows({ APPDATA: 'one', appdata: 'two' }), null);
  assert.deepEqual(windows({ PATH: 'one', EXAMPLE_NAME: 'x', example_name: 'y' }), {
    PATH: 'one',
  });
  // On another platform names compare exactly: the second spelling is a different, unlisted name.
  assert.deepEqual(stepEnvironment('linux', { PATH: 'one', Path: 'two' }), { PATH: 'one' });
  assert.deepEqual(stepEnvironment('linux', { Path: 'two' }), {});
  assert.deepEqual(stepEnvironment('linux', { APPDATA: 'one' }), {});
});

test(
  'claim 8 at the commands: two spellings of one name with different values stop plan, recheck and doctor',
  { skip: SKIP_OFF_WINDOWS },
  async (t) => {
    const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
    const contract = world.file('contract.json', JSON.stringify(CONTRACT));
    const state = join(world.home, '.temrax', 'state');
    const shared = ['--repository', world.repository, '--base', world.base, '--git', gitPath()];
    const lines: string[][] = [
      ['verify', 'plan', ...shared, '--contract', contract],
      ['verify', 'recheck', ...shared, '--green', 'a'.repeat(64)],
      [
        ...['verify', 'queue-run', '--repository', world.repository, '--git', gitPath()],
        ...['--plan', world.home, '--out', world.home, '--attempt', '1'],
      ],
    ];
    const doctor = ['doctor', '--git', gitPath(), '--verify-repository', world.repository];
    const own = world.host.environment.PATH!;
    const spell = (change: Record<string, string>) => ({
      ...world.host,
      environment: { ...world.host.environment, ...change },
    });

    // Two spellings of PATH with different values: refused before any state folder is made.
    const ambiguous = spell({ Path: `${own};C:\\invented-other` });
    for (const line of lines) {
      assert.equal(await run(line, ambiguous), EXIT.refused, line.join(' '));
      assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'environment_ambiguous');
      assert.equal(existsSync(state), false, `${line[1]}: nothing is written`);
    }
    // The doctor reports the verify checks as not run, with the reason, and starts no adapter.
    await run(doctor, ambiguous);
    const report = JSON.parse(world.lines.at(-1)!) as DoctorReport;
    const verifyChecks = report.checks.filter((entry) => entry.id.startsWith('verify.'));
    assert.deepEqual(
      verifyChecks.map((entry) => [entry.id, entry.status, entry.reason]),
      [
        ['verify.configuration', 'passed', null],
        ['verify.adapter', 'not_run', 'environment_ambiguous'],
        ['verify.runners', 'not_run', 'environment_ambiguous'],
        ['verify.reuse', 'not_run', 'no_grant'],
      ],
    );

    // The twins: the same two spellings with one value, and a single other spelling.
    for (const twin of [spell({ Path: own }), spell({ Path: own, PATH: undefined as never })]) {
      assert.equal(await run(lines[0]!, twin), EXIT.passed);
      assert.equal(JSON.parse(world.lines.at(-1)!).outcome, 'planned');
    }
    await run(doctor, spell({ Path: own }));
    const twinReport = JSON.parse(world.lines.at(-1)!) as DoctorReport;
    assert.equal(
      twinReport.checks.find((entry) => entry.id === 'verify.adapter')!.status,
      'passed',
    );
  },
);
