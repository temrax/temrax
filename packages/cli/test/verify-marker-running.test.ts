// `temrax verify aggregate` on an invented project: a running marker blocks a second aggregate
// start until the operator's release, shown by the marker's status, and a red run of the window
// keeps the last green commit (REQ-VERIFY-014). The other marker tests are verify-marker.test.ts,
// verify-marker-window.test.ts, verify-marker-listing.test.ts and verify-marker-end.test.ts, the
// shared fixtures in support/verify-marker.ts. No network, no port; every name and value is
// invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gitMarkerStore, startAggregate } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { MARKER_REF, approve, failing, marker, markerWorld } from './support/verify-marker.ts';
import { gitPath } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'aggregate: a running marker blocks a second start until the operator releases it; a red run keeps the marker',
  helperOptions(),
  async (t) => {
    const world = markerWorld(t, failing);
    const approval = await approve(world);
    const line = [
      'verify',
      'aggregate',
      ...world.shared(),
      '--approval',
      approval,
      '--assign-candidate',
      world.candidate,
    ];
    // Another clone's run holds the marker.
    const markers = gitMarkerStore({
      repository: world.repository,
      git: gitPath(),
      ref: MARKER_REF,
    });
    const other = 'd4'.repeat(16);
    const started = await startAggregate({
      repository: { repository: world.repository, git: gitPath() },
      markers,
      candidate: world.candidate,
      assignment: { candidate: world.candidate, since: world.base },
      run: other,
      holder: { pid: 4242, created: '1' + '0'.repeat(17) },
      host: 'e'.repeat(64),
    });
    assert.equal(started.outcome, 'started');
    assert.equal(await run(line, world.host), EXIT.domainBlocked);
    assert.deepEqual([world.line().stage, world.line().reason], ['aggregate', 'aggregate_running']);
    assert.equal(world.line().counts, undefined, 'nothing ran');
    // Status names the running run; only the operator's release by that run frees it.
    assert.equal(await run(['verify', 'aggregate-status', ...world.location()], world.host), 0);
    assert.equal(world.line().running.run, other);
    const release = (id: string) =>
      run(['verify', 'aggregate-release', ...world.location(), '--run', id], world.host);
    assert.equal(await release('f5'.repeat(16)), EXIT.domainBlocked);
    assert.equal(world.line().outcome, 'not_running');
    assert.equal(await release(other), EXIT.passed);
    assert.equal(world.line().outcome, 'released');
    assert.deepEqual(
      [(await marker(world))?.running, (await marker(world))?.lastGreen],
      [null, null],
    );

    // A red run of the window ends its own marker and keeps the last green commit.
    assert.equal(await run(line, world.host), EXIT.domainBlocked);
    const ran = world.line();
    assert.deepEqual([ran.outcome, ran.blocks], ['failed', false]);
    assert.deepEqual(ran.aggregate.end, { outcome: 'kept', reason: 'not_green' });
    const kept = await marker(world);
    assert.deepEqual([kept?.lastGreen, kept?.running], [null, null]);
  },
);
