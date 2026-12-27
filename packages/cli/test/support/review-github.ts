import assert from 'node:assert/strict';
import { judgePreliminary } from '@temrax/gate';
import { repositoryHead } from '@temrax/verify';
import { mergeCommit } from '@temrax/vcs-github';
import { storeContract } from '@temrax/verify';
import type { Host } from '../../src/host.ts';
import { pairViews } from '../../src/gate-views.ts';
import { placesOf } from '../../src/places.ts';
import { gitPath } from './world.ts';
import { NAME, PULL, type Platform } from './review-platform.ts';

// Shared helper for review-github*.test.ts (no test registrations).
export async function gateJudgement(p: Platform, host: Host) {
  const records = { repository: p.world.repository, git: gitPath() };
  const contract = await storeContract(
    { ...records, ref: 'refs/temrax/contracts' },
    { ...repositoryHead(), package: 'demo' },
    [],
  );
  const merged = await mergeCommit(records, p.tip, p.head);
  assert.ok('commit' in merged, 'the review fixture must merge without conflicts');
  const gate = await judgePreliminary({
    git: records,
    subject: {
      repository: NAME,
      pullRequest: PULL,
      base: p.tip,
      head: p.head,
      merge: merged.commit,
    },
    contract,
    green: null,
    verification: null,
    viewOf: pairViews(host, placesOf(p.world.home), records),
  });
  assert.equal(gate.status, 'judged');
  return gate.judgement;
}
