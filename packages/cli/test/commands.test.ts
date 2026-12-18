// The command table, the refusals before any job and the exit codes of a result.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { Result } from '@temrax/schema';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { resultExit } from '../src/route.ts';
import { gitPath, makeWorld } from './support/world.ts';

function lastLine(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

test('no command prints the usage and exits 0', async (t) => {
  const world = makeWorld(t);
  assert.equal(await run([], world.host), EXIT.passed);
  assert.match(world.lines[0]!, /^temrax <command>/u);
});

test('the command table lists no placeholder and refuses unknown commands', async (t) => {
  const world = makeWorld(t);
  await run(['--help'], world.host);
  assert.doesNotMatch(world.lines[0]!, /\brender\b/);
  for (const command of ['render', 'deploy']) {
    assert.equal(await run([command], world.host), EXIT.refused);
    assert.equal(lastLine(world.lines).refusal, 'unknown_command');
  }
});

test('options are an allow-list: positional, unknown and repeated options are refused', async (t) => {
  const world = makeWorld(t);
  for (const argv of [
    ['route', 'extra'],
    ['route', '--shell', 'value'],
    ['route', '--role=reviewer'],
    ['route', '--role', 'a', '--role', 'b'],
    ['doctor', '--claude'],
  ]) {
    assert.equal(await run(argv, world.host), EXIT.refused);
    assert.equal(lastLine(world.lines).refusal, 'invalid_option');
  }
});

test('a refusal never repeats a positional value', async (t) => {
  const world = makeWorld(t);
  await run(['route', 'TEMRAX_EXAMPLE_SECRET_VALUE'], world.host);
  assert.ok(!world.lines.join('\n').includes('TEMRAX_EXAMPLE_SECRET_VALUE'));
});

test('route accepts no qa operation', async (t) => {
  const world = makeWorld(t);
  const args = [
    'route',
    '--operation',
    'qa',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    world.file('prompt.txt', 'Check the notes.'),
    '--result',
    join(world.root, 'result.json'),
    '--git',
    gitPath(),
  ];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(lastLine(world.lines).refusal, 'invalid_option');
});

test('an existing result file is never overwritten', async (t) => {
  const world = makeWorld(t);
  const result = join(world.root, 'result.json');
  writeFileSync(result, '{}');
  const args = [
    'route',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    world.file('prompt.txt', 'Review.'),
    '--result',
    result,
    '--git',
    gitPath(),
  ];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(lastLine(world.lines).refusal, 'output_exists');
});

test('a configuration the loader refuses stops before any job, naming only the code', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 10 } });
  const args = [
    'route',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    world.file('prompt.txt', 'Review.'),
    '--result',
    join(world.root, 'result.json'),
    '--git',
    gitPath(),
  ];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(lastLine(world.lines).refusal, 'config_refused');
});

const envelope = { schemaVersion: 1, job: 'invented-job', route: 'api-first' } as const;
const binding = null;

test('exit codes: a blocked domain result never reports success', () => {
  const finished = (verdictLine: 'VERDICT: APPROVE' | 'VERDICT: REQUEST_CHANGES') =>
    ({
      ...envelope,
      operation: 'review',
      status: 'finished',
      verdictLine,
      findings: { blocker: 0, major: 0, minor: 0 },
    }) as unknown as Result;
  const report = (reportState: 'finished' | 'owner_needed' | 'blocked') =>
    ({ ...envelope, operation: 'role', status: 'finished', reportState }) as unknown as Result;
  const blocked = {
    ...envelope,
    operation: 'review',
    status: 'blocked',
    cause: 'probe_failed',
    binding,
    attempts: [],
  } as unknown as Result;
  assert.equal(resultExit(finished('VERDICT: APPROVE')), EXIT.passed);
  assert.equal(resultExit(finished('VERDICT: REQUEST_CHANGES')), EXIT.domainBlocked);
  assert.equal(resultExit(report('finished')), EXIT.passed);
  assert.equal(resultExit(report('owner_needed')), EXIT.domainBlocked);
  assert.equal(resultExit(report('blocked')), EXIT.domainBlocked);
  assert.equal(resultExit(blocked), EXIT.jobBlocked);
});
