// Claim 7 (REQ-OBS-001, REQ-ROUTER-001) on the real seam between router and observer. The router
// has no observer code path; the two meet only in the repository (files below the observation
// namespace, refs below its prefix, the Git objects behind them) and in the environment. So one
// repository and one commit pair are reviewed by `temrax route` (the real supervisor, an invented
// Claude CLI, no network) in each observer state, while the real observer writes into the
// namespace before the job and during each model call. Exit, `result.json` bytes, answer, summary
// line and the review request must be equal; the only field allowed to differ is derived from two
// runs without an observer. The four jobs are split over two files, each in a world of its own: an
// approving review and one that requests changes here, the other two jobs and the check that the
// comparison is not blind in claim-7-router-2.test.ts; the jobs are in support/claim-7-router.ts.
// The other parts of claim 7 are claim-7-verify-run.test.ts (and its groups -2 and -3),
// claim-7-verify-replay.test.ts and claim-7-default-predicate.test.ts (and -2); the observer states
// are in support/claim-7.ts.
import assert from 'node:assert/strict';
import { renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { INBOX_NAME, STREAM, git, namespaceSnapshot, prepare } from './support/claim-7.ts';
import {
  APPROVING,
  REQUESTING_CHANGES,
  jobsAreEqual,
  routerWorld,
} from './support/claim-7-router.ts';
import { makeWorld } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 7: router results are equal with an absent, a healthy and a broken observer, for an approving review and one that requests changes',
  helperOptions(),
  async (t) => {
    await jobsAreEqual(routerWorld(t), [APPROVING, REQUESTING_CHANGES]);
  },
);

test(
  'the namespace snapshot sees every change: an inbox file, refs, a folder turned link, packed ref name bytes',
  helperOptions(),
  (t) => {
    const world = makeWorld(t);
    const repository = world.repository;
    const outcomes = join(world.root, 'observer-outcomes.jsonl');
    prepare(repository, 'invalid-record', outcomes);
    const records = namespaceSnapshot(repository);
    assert.deepEqual(namespaceSnapshot(repository), records);
    rmSync(join(repository, ...STREAM, 'inbox', INBOX_NAME(1)));
    assert.notDeepEqual(namespaceSnapshot(repository), records);
    prepare(repository, 'journal-corrupt', outcomes);
    const corrupt = namespaceSnapshot(repository);
    const garbage = join(repository, '.git', 'refs', 'temrax', 'observation', 'garbage');
    writeFileSync(garbage, 'another text that is no object id\n');
    const changedRef = namespaceSnapshot(repository);
    assert.notDeepEqual(changedRef, corrupt);
    git(repository, 'update-ref', 'refs/temrax/observation/operational/journal', world.base);
    assert.notDeepEqual(namespaceSnapshot(repository), changedRef);
    // The namespace folder moved aside and replaced by a link to it: every path below it reads the
    // same through the link, but the folder itself is now a link.
    prepare(repository, 'invalid-record', outcomes);
    const folder = namespaceSnapshot(repository);
    const moved = join(world.root, 'moved-namespace');
    renameSync(join(repository, '.temrax'), moved);
    symlinkSync(moved, join(repository, '.temrax'), 'junction');
    assert.notDeepEqual(namespaceSnapshot(repository), folder);
    // A packed ref whose name ends in a byte that is not UTF-8, renamed to another such byte with
    // the same object: both names would decode to the same replacement character.
    prepare(repository, 'absent', outcomes);
    const packed = (last: number) =>
      Buffer.concat([
        Buffer.from(`${world.base} refs/temrax/observation/name`),
        Buffer.from([last, 10]),
      ]);
    writeFileSync(join(repository, '.git', 'packed-refs'), packed(0x80));
    const first = namespaceSnapshot(repository);
    writeFileSync(join(repository, '.git', 'packed-refs'), packed(0x81));
    assert.notDeepEqual(namespaceSnapshot(repository), first);
    rmSync(join(repository, '.git', 'packed-refs'));
  },
);
