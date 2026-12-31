// `temrax verify aggregate` on an invented project: only the assigned window starts, and the
// marker moves only by its own green run (REQ-VERIFY-014, REQ-VERIFY-015 single-user part). The
// refused start without a listing of the candidate is in verify-marker-listing.test.ts; the other
// marker tests are verify-marker.test.ts, verify-marker-running.test.ts and
// verify-marker-end.test.ts, the shared fixtures in support/verify-marker.ts. No network, no port;
// every name and value is invented.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { approve, marker, markerWorld } from './support/verify-marker.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('aggregate: only the assigned window starts; its green run moves the marker; the next window starts there', async (t) => {
  // Node cannot list these cases in advance or distinguish them in the report.
  const world = markerWorld(
    t,
    "import test from 'node:test';\ntest('same',()=>{});\ntest('same',()=>{});\n",
  );
  const approval = await approve(world);
  const aggregate = (assigned: string, base = world.base, digest = approval) =>
    run(
      [
        'verify',
        'aggregate',
        ...world.shared(base),
        '--approval',
        digest,
        '--assign-candidate',
        assigned,
        '--refresh-known-failing',
      ],
      world.host,
    );
  // The owner assigned another candidate: nothing starts, nothing runs, the marker is untouched.
  assert.equal(await aggregate(world.base), EXIT.domainBlocked);
  assert.deepEqual(
    [world.line().stage, world.line().reason, world.line().counts],
    ['aggregate', 'assignment_mismatch', undefined],
  );
  assert.equal(await marker(world), null);
  const journals = readdirSync(join(world.state, 'journal'));
  assert.ok(
    journals.every((folder) => readdirSync(join(world.state, 'journal', folder)).length === 0),
    'no run was journalled',
  );

  // The assigned window: one green run of base..HEAD moves the marker to HEAD.
  assert.equal(await aggregate(world.candidate), EXIT.passed);
  const ran = world.line();
  assert.deepEqual([ran.outcome, ran.mode, ran.counts.passed], ['passed', 'observing', 1]);
  assert.equal(ran.counts.cases, 2);
  assert.deepEqual(ran.detailUnavailable, [ran.obligations[0].step]);
  assert.deepEqual(ran.observations, []);
  assert.equal(ran.refresh.reason, 'inexact_evidence');
  assert.equal(ran.refresh.digest, undefined);
  assert.deepEqual(ran.aggregate, {
    since: world.base,
    candidate: world.candidate,
    merges: 1,
    end: { outcome: 'advanced', lastGreen: world.candidate },
  });
  const moved = await marker(world);
  assert.deepEqual([moved?.lastGreen, moved?.running], [world.candidate, null]);
  assert.equal(await run(['verify', 'aggregate-status', ...world.location()], world.host), 0);
  assert.deepEqual(
    [world.line().since, world.line().merges, world.line().revision],
    [world.candidate, [], 2],
  );
  // The window starts at the marker now: the old start is refused before anything runs.
  assert.equal(await aggregate(world.candidate), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'assignment_mismatch');
  assert.equal((await marker(world))?.revision, 2);
});
