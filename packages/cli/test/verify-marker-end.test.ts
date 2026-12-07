// `temrax verify aggregate` at the end of its marker on an invented project: a failure anywhere
// after the start frees the command's own marker, and a marker whose revision leaves no room for
// start and finish starts nothing beside its twin that does. The other marker tests are
// verify-marker.test.ts, verify-marker-running.test.ts, verify-marker-window.test.ts and
// verify-marker-listing.test.ts, the shared fixtures in support/verify-marker.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson, gitMarkerStore, readMarker } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import {
  CONTRACT,
  MARKER_REF,
  approve,
  marker,
  markerWorld,
  type MarkerWorld,
} from './support/verify-marker.ts';
import { gitPath, makeWorld } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'aggregate: a failure anywhere after the start ends the command with its own marker freed',
  helperOptions(),
  async (t) => {
    // The listing's execution fails as a host failure would (no result at all): the command ends
    // with a failure, and the marker it started is not left running.
    const world = makeWorld(t, {
      config: { schemaVersion: 4, evidence: { stack: { adapter: 'python' } } },
      candidateFiles: {
        'test_example.py': 'def test_example():\n    pass\n',
        '.gitignore': '.temrax/\n',
      },
    });
    const contract = world.file('contract.json', JSON.stringify(CONTRACT));
    const host = {
      ...world.host,
      execution: (slot: string) =>
        slot.endsWith('listing')
          ? async () => {
              throw new Error('invented host failure');
            }
          : world.host.execution(slot),
    };
    const line = [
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
      world.candidate,
    ];
    assert.equal(await run(line, host), EXIT.failed);
    const markers = gitMarkerStore({
      repository: world.repository,
      git: gitPath(),
      ref: MARKER_REF,
    });
    const stored = (await readMarker(markers)).marker;
    // Started (revision 1) and freed (revision 2); the last green commit stays.
    assert.deepEqual([stored?.revision, stored?.running, stored?.lastGreen], [2, null, null]);
  },
);

test(
  'aggregate: a marker whose revision leaves no room for start and finish starts nothing; its twin starts and finishes',
  helperOptions(),
  async (t) => {
    const seeded = async (world: MarkerWorld, revision: number) => {
      const markers = gitMarkerStore({
        repository: world.repository,
        git: gitPath(),
        ref: MARKER_REF,
      });
      const text = canonicalJson({
        schemaVersion: 1,
        kind: 'marker',
        revision,
        lastGreen: null,
        running: null,
        updatedAt: '2030-01-01T00:00:00.000Z',
      });
      assert.equal(await markers.compareAndSet(null, text), true);
    };
    const aggregate = async (world: MarkerWorld) => {
      const approval = await approve(world);
      return run(
        [
          'verify',
          'aggregate',
          ...world.shared(),
          '--approval',
          approval,
          '--assign-candidate',
          world.candidate,
        ],
        world.host,
      );
    };
    // Start would write the last safe revision, its finish one past it: nothing starts or runs.
    const full = markerWorld(t);
    await seeded(full, Number.MAX_SAFE_INTEGER - 1);
    assert.equal(await aggregate(full), EXIT.domainBlocked);
    assert.deepEqual(
      [full.line().stage, full.line().reason, full.line().counts],
      ['aggregate', 'marker_exhausted', undefined],
    );
    const kept = await marker(full);
    assert.deepEqual([kept?.revision, kept?.running], [Number.MAX_SAFE_INTEGER - 1, null]);
    // One revision lower, start and finish fit: the green run moves the marker to the last safe one.
    const room = markerWorld(t);
    await seeded(room, Number.MAX_SAFE_INTEGER - 2);
    assert.equal(await aggregate(room), EXIT.passed);
    assert.deepEqual(room.line().aggregate.end, { outcome: 'advanced', lastGreen: room.candidate });
    const moved = await marker(room);
    assert.deepEqual(
      [moved?.revision, moved?.running, moved?.lastGreen],
      [Number.MAX_SAFE_INTEGER, null, room.candidate],
    );
  },
);
