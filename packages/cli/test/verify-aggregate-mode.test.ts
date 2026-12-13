// REQ-VERIFY-015. The same candidate and local assignment face two different bases.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { startAggregate } from '@temrax/verify';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { toyRepository } from '../../verify/test/support/world.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { CONTRACT, MARKER_REF } from './support/verify-marker.ts';
import { makeHost } from './support/world.ts';

test('only a single-user base allows a local aggregate start, even with a single-user candidate', async (t) => {
  const { root, host, lines } = makeHost(t);
  const config = (mode: string) => ({
    'temrax.config.json': JSON.stringify({ schemaVersion: 5, ...teamProject, operation: { mode } }),
  });
  const toy = toyRepository(t, config('team'));
  const team = toy.run('rev-parse', 'HEAD');
  const single = toy.commit(config('single-user'));
  const candidate = toy.commit({ 'example.ts': 'export const value = 1;\n' });
  const contract = join(root, 'contract.json');
  writeFileSync(contract, JSON.stringify(CONTRACT));

  const exit = await run(
    [
      'verify',
      'aggregate',
      '--repository',
      toy.repository,
      '--git',
      toy.git,
      '--base',
      team,
      '--contract',
      contract,
      '--approval',
      'a'.repeat(64),
      '--assign-candidate',
      candidate,
    ],
    { ...host, execution: () => assert.fail('even the planning adapter must stay idle') },
  );
  assert.equal(exit, EXIT.domainBlocked);
  const reply = JSON.parse(lines.at(-1)!);
  assert.deepEqual(
    [reply.outcome, reply.stage, reply.reason],
    ['blocked', 'aggregate', 'team_aggregate_server_only'],
  );
  assert.equal(existsSync(join(host.home, '.temrax', 'state', 'verify')), false);
  assert.equal(toy.run('for-each-ref', MARKER_REF), '');

  // Independent of CLI output, observe the first read and write of an empty marker store.
  const calls: string[] = [];
  const start = (since: string | null) =>
    startAggregate({
      repository: toy,
      candidate,
      assignment: since === null ? null : { since, candidate },
      run: 'b'.repeat(32),
      host: 'c'.repeat(64),
      holder: { pid: 4242, created: '1' + '0'.repeat(17) },
      markers: {
        kind: 'memory',
        async read() {
          calls.push('read');
          return null;
        },
        async compareAndSet(expected, next) {
          assert.equal(expected, null);
          calls.push(JSON.parse(next).running.candidate);
          return true;
        },
      },
    });
  assert.deepEqual(await start(null), { outcome: 'refused', reason: 'unassigned' });
  assert.deepEqual(await start(team), { outcome: 'refused', reason: 'team_aggregate_server_only' });
  assert.deepEqual(calls, []);
  assert.equal((await start(single)).outcome, 'started');
  assert.deepEqual(calls, ['read', candidate]);
});
