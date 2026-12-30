// `temrax host mark-personal` and `unmark`, the state `doctor` reports, and the adapters a job may
// register on a host with and without the personal-host mark (REQ-SEC-006). No client starts here;
// every file lies below the test's own folder.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';
import {
  coversSubscription,
  inspectPersonalHost,
  personalHostLocation,
  readPersonalHost,
} from '@temrax/router';
import type { PersonalHostAllowance } from '@temrax/router';
import { markText, writeMark } from '../../router/test/support/personal-host.ts';
import { run } from '../src/cli.ts';
import { personalHostCheck } from '../src/doctor.ts';
import { personalHostPlace } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { jobAdapters } from '../src/providers.ts';
import { makeWorld } from './support/world.ts';
import type { World } from './support/world.ts';

const lastLine = (world: World) => JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
const withEnvironment = (world: World, variables: Record<string, string>) => ({
  ...world.host,
  environment: { ...world.host.environment, ...variables },
});

test('mark-personal writes a record the router reads as a mark for exactly the named providers', async (t) => {
  const world = makeWorld(t, { personal: null });
  const place = personalHostPlace(world.host);
  assert.equal(readPersonalHost(place), null);
  const exit = await run(
    ['host', 'mark-personal', '--subscription', 'openai,anthropic'],
    world.host,
  );
  assert.equal(exit, EXIT.passed);
  const line = lastLine(world);
  assert.equal(line.state, 'marked');
  assert.equal(line.file, personalHostLocation(place)!.file);
  assert.deepEqual(line.subscription, ['openai', 'anthropic']);
  const allowance = readPersonalHost(place);
  assert.equal(coversSubscription(allowance, 'openai'), true);
  assert.equal(coversSubscription(allowance, 'anthropic'), true);
  assert.equal(coversSubscription(allowance, 'google'), false);
  // The record holds no key: its five fields only.
  const record = JSON.parse(readFileSync(line.file as string, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), [
    'host',
    'kind',
    'markedAt',
    'schemaVersion',
    'subscription',
  ]);
  // Marking again replaces the record.
  assert.equal(await run(['host', 'mark-personal', '--subscription', 'google'], world.host), 0);
  assert.equal(coversSubscription(readPersonalHost(place), 'openai'), false);
  assert.equal(coversSubscription(readPersonalHost(place), 'google'), true);
});

const CI_MARKERS: readonly Record<string, string>[] = [
  { CI: 'true' },
  { GITHUB_ACTIONS: 'true' },
  { TF_BUILD: '' },
];

for (const marker of CI_MARKERS)
  test(`mark-personal is refused in a CI run (${Object.keys(marker)[0]}) and writes nothing`, async (t) => {
    const world = makeWorld(t, { personal: null });
    const host = withEnvironment(world, marker);
    const exit = await run(['host', 'mark-personal', '--subscription', 'openai'], host);
    assert.equal(exit, EXIT.refused);
    assert.equal(lastLine(world).refusal, 'host_in_ci');
    assert.equal(existsSync(personalHostLocation(personalHostPlace(world.host))!.file), false);
    // Twin: CI switched off.
    const off = withEnvironment(world, { CI: 'false' });
    assert.equal(await run(['host', 'mark-personal', '--subscription', 'openai'], off), 0);
  });

test('mark-personal accepts whitespace-separated provider ids identically to comma-separated ids', async (t) => {
  const comma = makeWorld(t, { personal: null });
  const space = makeWorld(t, { personal: null });
  assert.equal(
    await run(['host', 'mark-personal', '--subscription', 'openai,anthropic'], comma.host),
    0,
  );
  assert.equal(
    await run(['host', 'mark-personal', '--subscription', 'openai anthropic'], space.host),
    0,
  );
  const readComma = inspectPersonalHost(personalHostPlace(comma.host));
  const readSpace = inspectPersonalHost(personalHostPlace(space.host));
  assert.equal(readComma.state, 'marked');
  assert.equal(readSpace.state, 'marked');
  assert.deepEqual(readSpace.record.subscription, readComma.record.subscription);
});

test('mark-personal refuses provider ids outside the form, repeated ids and a missing list', async (t) => {
  const world = makeWorld(t, { personal: null });
  for (const value of [
    'OpenAI',
    'openai,openai',
    'openai openai',
    '',
    '   ',
    'openai,',
    'openai,,anthropic',
    'open_ai',
  ])
    assert.equal(
      await run(['host', 'mark-personal', '--subscription', value], world.host),
      EXIT.refused,
      value,
    );
  assert.equal(await run(['host', 'mark-personal'], world.host), EXIT.refused);
  assert.equal(lastLine(world).refusal, 'missing_option');
  assert.equal(existsSync(personalHostLocation(personalHostPlace(world.host))!.file), false);
  assert.equal(await run(['host', 'mark-personal', '--subscription', 'openai'], world.host), 0);
});

test('unmark removes the mark; a host without one stays unmarked', async (t) => {
  const world = makeWorld(t);
  const place = personalHostPlace(world.host);
  assert.equal(inspectPersonalHost(place).state, 'marked');
  assert.equal(await run(['host', 'unmark'], world.host), EXIT.passed);
  assert.equal(lastLine(world).removed, true);
  assert.equal(inspectPersonalHost(place).state, 'missing');
  assert.equal(await run(['host', 'unmark'], world.host), EXIT.passed);
  assert.equal(lastLine(world).removed, false);
  assert.equal(await run(['host', 'forget'], world.host), EXIT.refused);
  assert.equal(lastLine(world).refusal, 'unknown_command');
});

test('doctor names the state of the mark: marked, unmarked, CI, and a record it refuses', async (t) => {
  const marked = makeWorld(t);
  const place = personalHostPlace(marked.host);
  const steps: string[] = [];
  const check = personalHostCheck(inspectPersonalHost(place), steps);
  assert.equal(check.status, 'passed');
  assert.equal(check.detail.state, 'marked');
  assert.deepEqual(check.detail.subscription, ['openai', 'anthropic']);
  const ci = personalHostCheck(inspectPersonalHost({ ...place, environment: { CI: '1' } }), steps);
  assert.equal(ci.detail.state, 'ci');
  const unmarked = makeWorld(t, { personal: null });
  const none = personalHostCheck(inspectPersonalHost(personalHostPlace(unmarked.host)), steps);
  assert.deepEqual([none.status, none.detail.state], ['passed', 'unmarked']);
  assert.deepEqual(steps, []);
  writeMark(personalHostPlace(unmarked.host), markText().replace('"personal-host"', '"other"'));
  const refused = personalHostCheck(inspectPersonalHost(personalHostPlace(unmarked.host)), steps);
  assert.deepEqual(
    [refused.status, refused.reason, refused.detail.reason],
    ['blocked', 'mark_refused', 'kind'],
  );
  assert.match(steps[0]!, /temrax host unmark/u);
});

// ---- The adapters a job registers ----

const PROFILES = [
  { id: 'openai-review', provider: 'openai', family: 'gpt', model: 'gpt-example', effort: 'high' },
  {
    id: 'claude-review',
    provider: 'anthropic',
    family: 'claude',
    model: 'claude-example',
    effort: 'high',
  },
];

function adaptersOf(world: World, personalHost: PersonalHostAllowance | null): string[] {
  const places = placesOf(world.home);
  const executable = (name: string) =>
    process.platform === 'win32' ? `C:\\tools\\${name}.exe` : `/opt/tools/${name}`;
  return jobAdapters({
    profiles: PROFILES,
    settings: {
      claude: executable('claude'),
      codex: executable('codex'),
      launcher: 'native',
      codexHome: places.root,
    },
    nativeJobDirectory: places.nativeJobDirectory,
    environment: {},
    transport: () => {
      throw new Error('no network in tests');
    },
    maxBudgetUsd: 1,
    codexConfinement: { kind: 'strict' },
    personalHost,
  }).adapters.map((adapter) => `${adapter.id}/${adapter.billing}`);
}

test('a job registers a subscription adapter only for a provider the allowance covers', async (t) => {
  const unmarked = makeWorld(t, { personal: null });
  assert.deepEqual(adaptersOf(unmarked, readPersonalHost(personalHostPlace(unmarked.host))), [
    'openai-agents-api/api',
    'claude-cli/api',
  ]);
  const openai = makeWorld(t, { personal: ['openai'] });
  assert.deepEqual(adaptersOf(openai, readPersonalHost(personalHostPlace(openai.host))), [
    'openai-agents-api/api',
    'codex-cli/subscription',
    'claude-cli/api',
  ]);
  const both = makeWorld(t);
  assert.deepEqual(adaptersOf(both, readPersonalHost(personalHostPlace(both.host))), [
    'openai-agents-api/api',
    'codex-cli/subscription',
    'claude-cli/api',
    'claude-cli/subscription',
  ]);
  // The same marked host in a CI run registers none.
  const ci = { ...personalHostPlace(both.host), environment: { GITLAB_CI: 'true' } };
  assert.deepEqual(adaptersOf(both, readPersonalHost(ci)), [
    'openai-agents-api/api',
    'claude-cli/api',
  ]);
});

test('mark-personal and unmark refuse a folder that is a link, and leave its target untouched', async (t) => {
  const elsewhere = makeWorld(t);
  const target = personalHostLocation(personalHostPlace(elsewhere.host))!;
  const before = readFileSync(target.file, 'utf8');
  const world = makeWorld(t, { personal: null });
  const location = personalHostLocation(personalHostPlace(world.host))!;
  const host = location.folders.at(-1)!;
  mkdirSync(dirname(host), { recursive: true, mode: 0o700 });
  symlinkSync(dirname(target.file), host, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(
    await run(['host', 'mark-personal', '--subscription', 'google'], world.host),
    EXIT.refused,
  );
  assert.equal(lastLine(world).refusal, 'mark_place_refused');
  assert.equal(await run(['host', 'unmark'], world.host), EXIT.refused);
  assert.equal(lastLine(world).refusal, 'mark_place_refused');
  assert.equal(readFileSync(target.file, 'utf8'), before);
  // Twin: the same host with a real folder there marks and unmarks.
  rmSync(host, { recursive: true });
  assert.equal(await run(['host', 'mark-personal', '--subscription', 'google'], world.host), 0);
  assert.equal(await run(['host', 'unmark'], world.host), EXIT.passed);
  assert.equal(lastLine(world).removed, true);
  assert.equal(readFileSync(target.file, 'utf8'), before);
});
