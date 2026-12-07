// `temrax verify` around a green record and the marker store, end to end on an invented project:
// each option allow-list with its case pairs, the recheck without execution (REQ-VERIFY-009), and
// a running marker that blocks a second aggregate start until the operator's release, shown by the
// marker's status (REQ-VERIFY-014). The assigned window is in verify-marker-window.test.ts, the
// marker's end after a failure or at its last revision in verify-marker-end.test.ts, the shared
// fixtures in support/verify-marker.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gitMarkerStore, startAggregate } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import {
  APPROVE,
  MARKER_REF,
  approve,
  failing,
  greenRun,
  marker,
  markerWorld,
} from './support/verify-marker.ts';
import { gitPath } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'each marker operation takes its own options; each invalid line has a valid twin',
  helperOptions(),
  async (t) => {
    const world = markerWorld(t);
    const green = 'a'.repeat(64);
    const recheckLine = ['verify', 'recheck', ...world.location(), '--green', green];
    const releaseLine = [
      'verify',
      'aggregate-release',
      ...world.location(),
      '--run',
      'b'.repeat(32),
    ];
    const aggregateLine = [
      'verify',
      'aggregate',
      ...world.shared(),
      '--approval',
      'c'.repeat(64),
      '--assign-candidate',
      world.candidate,
    ];
    const without = (line: readonly string[], name: string) => {
      const copy = [...line];
      copy.splice(copy.indexOf(name), 2);
      return copy;
    };
    const swap = (line: readonly string[], name: string, value: string) => {
      const copy = [...line];
      copy[copy.indexOf(name) + 1] = value;
      return copy;
    };
    const refused: [readonly string[], string][] = [
      [without(recheckLine, '--green'), 'missing_option'],
      [swap(recheckLine, '--green', green.slice(1)), 'invalid_option'],
      [swap(recheckLine, '--green', green.toUpperCase()), 'invalid_option'],
      [swap(recheckLine, '--base', 'HEAD'), 'invalid_option'],
      [without(recheckLine, '--base'), 'missing_option'],
      [without(recheckLine, '--repository'), 'missing_option'],
      // A recheck takes no approval, contract or tool: it runs nothing.
      [[...recheckLine, '--approval', 'c'.repeat(64)], 'invalid_option'],
      [[...recheckLine, '--contract', world.root], 'invalid_option'],
      [[...recheckLine, '--node', process.execPath], 'invalid_option'],
      [[...recheckLine, '--green', green], 'invalid_option'],
      [['verify', 'aggregate-status', ...world.location(), '--green', green], 'invalid_option'],
      [['verify', 'aggregate-status', ...world.location(), 'positional'], 'invalid_option'],
      [without(releaseLine, '--run'), 'missing_option'],
      [swap(releaseLine, '--run', 'b'.repeat(31)), 'invalid_option'],
      [swap(releaseLine, '--run', 'B'.repeat(32)), 'invalid_option'],
      [without(aggregateLine, '--assign-candidate'), 'missing_option'],
      [without(aggregateLine, '--approval'), 'missing_option'],
      [swap(aggregateLine, '--assign-candidate', world.candidate.slice(0, 12)), 'invalid_option'],
      [swap(aggregateLine, '--assign-candidate', 'HEAD'), 'invalid_option'],
      // `run` takes no assignment; `aggregate` no approver.
      [
        [
          'verify',
          'run',
          ...world.shared(),
          '--approval',
          'c'.repeat(64),
          '--assign-candidate',
          world.candidate,
        ],
        'invalid_option',
      ],
      [[...aggregateLine, ...APPROVE], 'invalid_option'],
    ];
    for (const [line, code] of refused) {
      assert.equal(await run(line, world.host), EXIT.refused, line.join(' '));
      assert.equal(world.line().refusal, code, line.join(' '));
    }
    assert.equal(existsSync(world.state), false, 'nothing is written before the line is accepted');
    // The valid twins are read: a recheck of a digest no store holds is stale, the status of a store
    // without a marker is empty, a release of a run that is not running frees nothing.
    assert.equal(await run(recheckLine, world.host), EXIT.domainBlocked);
    assert.deepEqual([world.line().outcome, world.line().reason], ['stale', 'green_missing']);
    assert.equal(await run(['verify', 'aggregate-status', ...world.location()], world.host), 0);
    assert.deepEqual(
      [world.line().since, world.line().merges, world.line().recommended, world.line().running],
      [null, null, false, null],
    );
    assert.equal(await run(releaseLine, world.host), EXIT.domainBlocked);
    assert.equal(world.line().outcome, 'not_running');
  },
);

test(
  'recheck: the green record holds for its own head and nothing runs; a moved base with test impact is stale',
  helperOptions(),
  async (t) => {
    const world = markerWorld(t);
    const green = await greenRun(world);
    const before = world.activity();
    const recheck = (base: string) =>
      run(['verify', 'recheck', ...world.location(base), '--green', green], world.host);

    assert.equal(await recheck(world.base), EXIT.passed);
    assert.deepEqual(
      [world.line().outcome, world.line().head, world.line().moved],
      ['holds', world.candidate, []],
    );
    // Zero steps started: no journal run, no listing and no step job beside the green run's.
    const withoutAdapter = (entries: string[]) =>
      entries.filter((entry) => !entry.startsWith('adapter'));
    assert.deepEqual(withoutAdapter(world.activity()), withoutAdapter(before));

    // The base moves by a document; the merge of the green head onto it has a test impact at tier 1.
    world.git(['checkout', '--quiet', '--detach', world.base]);
    writeFileSync(join(world.repository, 'notes.md'), 'invented notes\n');
    world.git(['add', 'notes.md']);
    world.git(['commit', '--quiet', '--message', 'invented move']);
    const moved = world.git(['rev-parse', 'HEAD']);
    world.git(['checkout', '--quiet', '--detach', world.candidate]);
    world.git(['merge', '--quiet', '--no-ff', '--message', 'invented merge', moved]);
    const merge = world.git(['rev-parse', 'HEAD']);
    assert.equal(await recheck(moved), EXIT.domainBlocked);
    assert.deepEqual([world.line().outcome, world.line().reason], ['stale', 'test_impact']);
    assert.deepEqual(withoutAdapter(world.activity()), withoutAdapter(before));
    // The same merge against the old base is no merge of the head onto it.
    assert.equal(await recheck(world.base), EXIT.domainBlocked);
    assert.equal(world.line().reason, 'head_not_merged');

    // A commit on top of the green head was never verified; an unclean checkout is not its tree.
    world.git(['checkout', '--quiet', '--detach', world.candidate]);
    world.git(['commit', '--quiet', '--allow-empty', '--message', 'invented empty']);
    assert.equal(await recheck(world.base), EXIT.domainBlocked);
    assert.equal(world.line().reason, 'head_not_merged');
    world.git(['checkout', '--quiet', '--detach', world.candidate]);
    writeFileSync(join(world.repository, 'stray.txt'), 'invented\n');
    assert.equal(await recheck(world.base), EXIT.domainBlocked);
    assert.equal(world.line().reason, 'dirty_tree');
    assert.notEqual(merge, world.candidate);
  },
);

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
