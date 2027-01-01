// Claim 8 at the base commit's configuration read through `temrax verify` and `temrax doctor`: a
// configuration of an unknown version in the base blob stops both commands with the configuration
// code, beside its valid twin that plans and reports from the same blob. The reader's own version
// cases are in `schema/test/config-v4.test.ts`; this file shows them at the commands. Every name
// and value is invented; no network, no port.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { baseCure } from '../src/cures.ts';
import type { Check, DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath, makeWorld } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const OWNERS = join('jobs', 'owners', 'state.json');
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

// Versions the loader reads as an integer token it does not support, and tokens it refuses as no
// version at all.
const UNKNOWN: [string, unknown, string][] = [
  ['version 12', 12, 'unsupported_version'],
  ['version 1000', 1000, 'unsupported_version'],
  ['version 0', 0, 'invalid_document'],
  ['a fractional version', 1.5, 'invalid_document'],
  ['a string version', '4', 'invalid_document'],
  ['a null version', null, 'invalid_document'],
];

function versionIssue(version: unknown, code: string) {
  if (code !== 'invalid_document') return;
  const type =
    version === null ? 'null' : typeof version === 'string' ? 'string of length 1' : 'number';
  return {
    place: 'schemaVersion',
    message: `schemaVersion must be a positive integer (got ${type}).`,
  };
}

const doctor = (repository: string, ...extra: string[]) => [
  'doctor',
  '--git',
  gitPath(),
  '--verify-repository',
  repository,
  ...extra,
];

test('claim 8 at `temrax verify`: a base configuration of an unknown version stops the plan, nothing is written', async (t) => {
  const valid = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
  const line = (world: typeof valid) => JSON.parse(world.lines.at(-1)!);
  const plan = (world: typeof valid) =>
    run(
      [
        'verify',
        'plan',
        '--repository',
        world.repository,
        '--base',
        world.base,
        '--contract',
        world.file('contract.json', JSON.stringify(CONTRACT)),
        '--git',
        gitPath(),
      ],
      world.host,
    );
  for (const [name, version, code] of UNKNOWN) {
    const world = makeWorld(t, { config: { schemaVersion: version }, candidateFiles: PROJECT });
    assert.equal(await plan(world), EXIT.domainBlocked, name);
    const stopped = line(world);
    const issue = versionIssue(version, code);
    assert.deepEqual(
      [stopped.outcome, stopped.stage, stopped.reason, stopped.detail],
      [
        ...['blocked', 'plan', 'configuration_refused'],
        {
          hint: issue
            ? `Temrax cannot use the temrax.config.json of the base commit (invalid_document). Correct it on the default branch first. ${issue.message}`
            : baseCure('configuration_refused', { code }),
          code,
          ...issue,
        },
      ],
      name,
    );
    assert.equal(stopped.plan, undefined, `${name}: nothing is planned`);
    const state = join(world.home, '.temrax', 'state', 'verify');
    // The command made its state folders and put nothing in them: no run, record or result. Only
    // the record of the owners exists, and nobody owns a checkout any more.
    assert.deepEqual(
      existsSync(state) ? world.listing(state) : [],
      existsSync(state) ? ['evidence', 'jobs', dirname(OWNERS), OWNERS, 'journal', 'results'] : [],
      name,
    );
    if (existsSync(state))
      assert.deepEqual(JSON.parse(readFileSync(join(state, OWNERS), 'utf8')).owners, []);
  }
  // The valid twins plan from the base blob: the current version and an older one.
  assert.equal(await plan(valid), EXIT.passed);
  assert.equal(line(valid).outcome, 'planned');
  const older = makeWorld(t, { config: { schemaVersion: 3 }, candidateFiles: PROJECT });
  assert.equal(await plan(older), EXIT.passed);
  assert.equal(line(older).outcome, 'planned');
});

test('claim 8 at `temrax doctor`: a base configuration of an unknown version blocks, no adapter runs', async (t) => {
  const checks = (world: ReturnType<typeof makeWorld>): Check[] =>
    (JSON.parse(world.lines.at(-1)!) as DoctorReport).checks.filter((entry) =>
      entry.id.startsWith('verify.'),
    );
  for (const [name, version, code] of UNKNOWN) {
    const world = makeWorld(t, { config: { schemaVersion: version }, candidateFiles: PROJECT });
    assert.equal(
      await run(doctor(world.repository, '--verify-base', world.base), world.host),
      EXIT.domainBlocked,
      name,
    );
    const [configuration, ...rest] = checks(world);
    assert.deepEqual(
      [configuration!.id, configuration!.status, configuration!.reason, configuration!.detail],
      [
        'verify.configuration',
        'blocked',
        'configuration_refused',
        { code, ...versionIssue(version, code) },
      ],
      name,
    );
    // The adapter and the runners were not started, and say why.
    assert.deepEqual(
      rest.map((entry) => [entry.id, entry.status, entry.reason]),
      [
        ['verify.adapter', 'not_run', 'configuration_refused'],
        ['verify.runners', 'not_run', 'configuration_refused'],
        ['verify.reuse', 'not_run', 'no_grant'],
      ],
      name,
    );
  }
  // The valid twin reads the same blob and reports its version.
  const valid = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: PROJECT });
  assert.equal(
    await run(doctor(valid.repository, '--verify-base', valid.base), valid.host),
    EXIT.passed,
  );
  const [configuration] = checks(valid);
  assert.deepEqual(
    [configuration!.status, configuration!.detail.commit, configuration!.detail.version],
    ['passed', valid.base, 4],
  );
});
