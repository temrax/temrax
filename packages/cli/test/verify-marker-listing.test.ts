// `temrax verify aggregate` on an invented Python project: a refused start runs no listing of the
// candidate, and the accepted twin does and frees its own marker (REQ-VERIFY-014). The other
// marker tests are verify-marker.test.ts, verify-marker-running.test.ts,
// verify-marker-window.test.ts and verify-marker-end.test.ts, the shared fixtures in
// support/verify-marker.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gitMarkerStore, readMarker, startAggregate } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { CONTRACT, MARKER_REF } from './support/verify-marker.ts';
import { gitPath, makeWorld } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'aggregate: a refused start runs no listing of the candidate; the accepted twin does, and frees its marker',
  helperOptions(),
  async (t) => {
    // A Python project: its runner lists its cases, and a listing imports the project's tests. The
    // given Python is the Node executable, so a listing that runs ends with an error; every listing
    // the CLI starts is counted.
    const world = makeWorld(t, {
      config: { schemaVersion: 4, evidence: { stack: { adapter: 'python' } } },
      candidateFiles: {
        'test_example.py': 'def test_example():\n    pass\n',
        '.gitignore': '.temrax/\n',
      },
    });
    const contract = world.file('contract.json', JSON.stringify(CONTRACT));
    const listings: string[][] = [];
    const host = {
      ...world.host,
      execution: (slot: string) => {
        const inner = world.host.execution(slot);
        return slot.endsWith('listing')
          ? (command: Parameters<typeof inner>[0]) => {
              listings.push([...command.args]);
              return inner(command);
            }
          : inner;
      },
    };
    const line = (assigned: string) => [
      'verify',
      'aggregate',
      '--repository',
      world.repository,
      '--base',
      world.base,
      '--contract',
      contract,
      '--git',
      gitPath(),
      '--python',
      process.execPath,
      '--approval',
      'e'.repeat(64),
      '--assign-candidate',
      assigned,
    ];
    const last = () => JSON.parse(world.lines.at(-1)!);
    // Another candidate assigned: refused, no listing ran.
    assert.equal(await run(line(world.base), host), EXIT.domainBlocked);
    assert.deepEqual([last().stage, last().reason], ['aggregate', 'assignment_mismatch']);
    assert.equal(listings.length, 0);
    // Another run holds the marker: refused, no listing ran.
    const markers = gitMarkerStore({
      repository: world.repository,
      git: gitPath(),
      ref: MARKER_REF,
    });
    const other = 'a7'.repeat(16);
    const held = await startAggregate({
      repository: { repository: world.repository, git: gitPath() },
      markers,
      candidate: world.candidate,
      assignment: { candidate: world.candidate, since: world.base },
      run: other,
      holder: { pid: 4242, created: '1' + '0'.repeat(17) },
      host: 'e'.repeat(64),
    });
    assert.equal(held.outcome, 'started');
    assert.equal(await run(line(world.candidate), host), EXIT.domainBlocked);
    assert.deepEqual([last().stage, last().reason], ['aggregate', 'aggregate_running']);
    assert.equal(listings.length, 0);
    // The twin: released, assigned, started; the listing runs inside the window, fails, and the run
    // blocks without an inventory; its own marker is freed and the last green commit stays.
    assert.equal(
      await run(
        [
          'verify',
          'aggregate-release',
          '--repository',
          world.repository,
          '--base',
          world.base,
          '--git',
          gitPath(),
          '--run',
          other,
        ],
        host,
      ),
      EXIT.passed,
    );
    assert.equal(await run(line(world.candidate), host), EXIT.domainBlocked);
    assert.ok(listings.length > 0, 'the accepted start ran the listing');
    assert.deepEqual(
      [last().outcome, last().aggregate.end],
      ['blocked', { outcome: 'kept', reason: 'not_green' }],
    );
    const stored = (await readMarker(markers)).marker;
    assert.deepEqual([stored?.running, stored?.lastGreen], [null, null]);
  },
);
