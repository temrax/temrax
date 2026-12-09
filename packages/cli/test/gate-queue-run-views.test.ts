// `temrax gate queue-run` with verdicts: the run builds the router's view of each record's pair in
// its own repository through the supervised Git job, as the local gate does. This test starts that
// job, so it runs in CI and not on a host that forbids helper starts. A verdict bound to the view of
// its pair counts; its twin, bound to a head the run's repository cannot read, has unknown validity.
// Repositories, records and entries are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { releasedPaths } from '@temrax/review';
import { routerLimits } from '@temrax/router';
import {
  canonicalGovernanceText,
  parseGovernanceRecord,
  type Verdict,
} from '@temrax/schema/governance';
import { baseConfiguration, gitGovernanceStore } from '@temrax/verify';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { readJobView } from '../src/job-run.ts';
import { run } from '../src/cli.ts';
import { verdict } from '../../gate/test/support/world.ts';
import type { VerdictOptions } from '../../gate/test/support/world.ts';
import { NAME, PULL, queueWorld } from './support/queue-run-world.ts';
import { gitPath } from './support/world.ts';

test('a verdict bound to the view the run builds counts; one on a head the run cannot read is unknown', async (t) => {
  const q = await queueWorld(t);
  const records = { repository: q.remote, git: gitPath() };
  const { config } = await baseConfiguration(records, q.base);
  const read = await readJobView(
    q.world.host,
    placesOf(q.world.home),
    { repository: q.remote, base: q.base, candidate: q.head, git: gitPath() },
    config,
    Date.now() + routerLimits(config.router).limits.jobTimeoutMs,
  );
  assert.ok(!('cause' in read), JSON.stringify(read));
  if ('cause' in read) return;
  const view = { sha256: read.view.sha256, paths: releasedPaths(read.view) };
  const bound = (fields: VerdictOptions): Verdict => {
    const record = verdict({ repository: NAME, pullRequest: PULL, base: q.base, ...fields });
    return parseGovernanceRecord(
      canonicalGovernanceText({ ...record, binding: { ...record.binding, view } }),
      'verdict',
    );
  };
  const verdicts = gitGovernanceStore(records, 'verdict');
  await verdicts.add(bound({ head: q.head }));
  await verdicts.add(bound({ head: q.head, role: 'second-review', used: 'astra' }));

  const { host } = q.hostWith(() => q.current());
  assert.equal(await run(q.args(), host), EXIT.domainBlocked);
  const line = q.last();
  assert.deepEqual(line.reasons, []);
  assert.deepEqual(
    line.decision.reasons.map((reason: any) => [reason.code, reason.role]),
    [['verify_missing', null]],
  );

  // Round 2 of the first review on a head nobody holds: its view cannot be built.
  await verdicts.add(bound({ head: 'e'.repeat(40), round: 2, job: 'job-2' }));
  const again = q.hostWith(() => q.current());
  assert.equal(await run(q.args({ '--out': `${q.out}-2` }), again.host), EXIT.domainBlocked);
  assert.ok(
    q
      .last()
      .decision.reasons.some(
        (reason: any) => reason.code === 'validity_unknown' && reason.role === 'review',
      ),
    JSON.stringify(q.last().decision.reasons),
  );
});
