// The verdict record (REQ-REVIEW-005): written bound to everything the review saw, refused with a
// structured reason and nothing written when a check fails, and read back per pull request; each
// case with its twin.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { GovernanceStoreRefusal } from '@temrax/core/governance-store';
import { resultText } from '@temrax/router';
import type { Switch } from '@temrax/router';
import { governanceRecordDigest, type Verdict } from '@temrax/schema/governance';
import { assignReview, readVerdicts, writeVerdict } from '../src/index.ts';
import type { VerdictInput, VerdictWrite } from '../src/index.ts';
import {
  assignedOver,
  blockedJob,
  finishedJob,
  memoryStore,
  requestOver,
  reviewConfig,
  verdictInput,
} from './support/verdict-world.ts';
import { configOf, diff, inputOf, profiles, view, withheldView } from './support/world.ts';

const config = reviewConfig();
const written = (answer: VerdictWrite) => {
  assert.equal(answer.status, 'written', JSON.stringify(answer));
  return answer as Extract<VerdictWrite, { status: 'written' }>;
};
const refusedAs = (answer: VerdictWrite | Awaited<ReturnType<typeof readVerdicts>>) => {
  assert.equal(answer.status, 'refused', JSON.stringify(answer));
  return (answer as { reason: { code: string; detail: Record<string, unknown> } }).reason;
};
const withRound = (input: VerdictInput, round: number): VerdictInput => ({ ...input, round });

test('team verdicts retain the whole acting login and refuse a malformed suffix', async () => {
  const team = reviewConfig({ sections: teamProject });
  const input = verdictInput();
  const store = memoryStore();
  const write = (login: string) =>
    writeVerdict(store, { ...input, vcs: { currentAccount: async () => login } }, team);
  assert.equal(refusedAs(await write('builder[Bot]')).code, 'account_unavailable');
  assert.deepEqual(await store.list(), []);
  const { record, digest } = written(await write('builder[bot]'));
  assert.equal(record.schemaVersion, 4);
  assert.deepEqual(record.team, { account: 'builder[bot]' });
  assert.deepEqual(await store.list(), [{ record, digest }]);
  const vcs = { currentAccount: async () => 'builder[bot]' };
  assert.deepEqual(
    await writeVerdict(memoryStore(), { ...input, vcs }, config),
    written(await writeVerdict(memoryStore(), input, config)),
  );
});

test('a finished review is written bound to everything the review saw', async () => {
  const store = memoryStore();
  const input = verdictInput({ view: withheldView });
  const answer = written(await writeVerdict(store, input, config));
  const { record } = answer;
  const { assigned, request, job } = input;
  assert.deepEqual(record.binding, {
    repository: 'toy-org/toy-repo',
    pullRequest: 7,
    base: withheldView.base,
    head: withheldView.candidate,
    view: { sha256: withheldView.sha256, paths: ['kept.ts'] },
    diff,
    request: request.requestSha256,
    attachments: request.attachments,
    omissions: [
      { item: 'base:.env', reason: 'excluded' },
      { item: 'candidate:.env.local', reason: 'excluded' },
    ],
    authors: [{ kind: 'author', family: 'claude', model: 'claude-opus-5-5' }],
    assignment: { role: 'review', round: 1 },
  });
  assert.equal(request.attachments.length, 2);
  assert.deepEqual(record.profile, {
    requested: 'sol',
    used: profiles.sol,
    switches: [],
  });
  assert.deepEqual(record.job, {
    id: 'review-job.1',
    result: createHash('sha256').update(resultText(job.result), 'utf8').digest('hex'),
  });
  assert.equal(record.readProfile, 'strict');
  assert.equal(record.schemaVersion, 4);
  assert.equal(record.team, null);
  assert.equal(record.familyMode, assigned.familyMode);
  assert.equal(record.verdictLine, 'VERDICT: APPROVE');
  assert.deepEqual(record.findings, { blocker: 0, major: 0, minor: 1 });
  assert.equal(answer.digest, governanceRecordDigest(record));
  assert.equal(answer.repeated, false);
  assert.deepEqual(await store.list(), [{ digest: answer.digest, record }]);
});

test('a fallback to an ineligible profile writes nothing; an eligible fallback is written with its chain', async () => {
  const toOpus: Switch = {
    kind: 'model',
    reason: 'unavailable',
    from: { profile: 'sol', billing: 'api' },
    to: { profile: 'opus', billing: 'api' },
  };
  const store = memoryStore();
  const ineligible = verdictInput({ job: { switches: [toOpus] } });
  assert.deepEqual(refusedAs(await writeVerdict(store, ineligible, config)), {
    code: 'fallback_ineligible',
    detail: { profile: 'opus' },
  });
  assert.equal(store.moves, 0);

  const chain: Switch[] = [
    {
      kind: 'billing',
      reason: 'credit_exhausted',
      from: { profile: 'sol', billing: 'api' },
      to: { profile: 'sol', billing: 'subscription' },
    },
    {
      kind: 'model',
      reason: 'unavailable',
      from: { profile: 'sol', billing: 'subscription' },
      to: { profile: 'astra', billing: 'subscription' },
    },
  ];
  const eligible = written(
    await writeVerdict(store, verdictInput({ job: { switches: chain } }), config),
  );
  assert.deepEqual(eligible.record.profile, {
    requested: 'sol',
    used: profiles.astra,
    switches: chain,
  });
  // The other two refusals of the used profile pass through as well.
  assert.equal(
    refusedAs(
      await writeVerdict(
        store,
        verdictInput({ chain: { requested: 'opus', switches: [] }, round: 2 }),
        config,
      ),
    ).code,
    'requested_ineligible',
  );
  assert.equal(
    refusedAs(
      await writeVerdict(
        store,
        verdictInput({ chain: { requested: 'astra', switches: chain }, round: 2 }),
        config,
      ),
    ).code,
    'switch_chain_invalid',
  );
  assert.equal(store.moves, 1);
});

test('a governance ref that collides with a configured ref refuses the write; the default namespace writes', async () => {
  const store = memoryStore();
  const colliding = reviewConfig({ sections: { observation: { namespace: 'decisions' } } });
  assert.deepEqual(refusedAs(await writeVerdict(store, verdictInput(), colliding)), {
    code: 'ref_collision',
    detail: { kinds: ['gate-decision'] },
  });
  const inside = reviewConfig({
    sections: { evidence: { git: { approvalRef: 'refs/temrax/verdicts/approvals' } } },
  });
  assert.deepEqual(refusedAs(await writeVerdict(store, verdictInput(), inside)), {
    code: 'ref_collision',
    detail: { kinds: ['verdict'] },
  });
  const contracts = reviewConfig({
    sections: { evidence: { git: { contractRef: 'refs/temrax/results' } } },
  });
  assert.deepEqual(refusedAs(await writeVerdict(store, verdictInput(), contracts)), {
    code: 'ref_collision',
    detail: { kinds: ['role-result'] },
  });
  assert.equal(store.moves, 0);
  written(await writeVerdict(store, verdictInput(), config));
});

test('a compact verdict retains its stored name and conflicts with an earlier format in the same round', async () => {
  const first = written(await writeVerdict(memoryStore(), verdictInput(), config));
  assert.ok('contentKey' in first.record);
  const record: Verdict = {
    ...first.record,
    schemaVersion: 5,
    verdictLine: 'VERDICT: REQUEST_CHANGES',
  };
  const digest = governanceRecordDigest(record);
  const row = { digest, record };
  const subject = first.record.binding;
  assert.deepEqual(await readVerdicts({ ...memoryStore(), list: async () => [row] }, subject), {
    status: 'read',
    verdicts: [row],
  });
  const prior = { digest: first.digest, record: first.record };
  const records = [row, prior].sort((a, b) => a.digest.localeCompare(b.digest));
  assert.deepEqual(
    refusedAs(await readVerdicts({ ...memoryStore(), list: async () => records }, subject)),
    {
      code: 'round_conflict',
      detail: { role: 'review', round: 1, digests: [digest, first.digest].sort() },
    },
  );
  const store = memoryStore();
  assert.deepEqual(
    refusedAs(
      await writeVerdict(
        {
          ...store,
          async add(_, admit) {
            admit?.([row]);
            return assert.fail('a different verdict cannot enter the same round');
          },
        },
        verdictInput(),
        config,
      ),
    ),
    { code: 'round_taken', detail: { digest } },
  );
});

test('a second, different verdict in a taken round is refused; the same verdict again is idempotent', async () => {
  const store = memoryStore();
  const first = written(await writeVerdict(store, verdictInput(), config));
  const again = written(await writeVerdict(store, verdictInput(), config));
  assert.equal(again.digest, first.digest);
  assert.equal(again.repeated, true);
  assert.equal(store.moves, 1);

  const other = verdictInput({
    job: { id: 'review-job.2', verdictLine: 'VERDICT: REQUEST_CHANGES' },
  });
  assert.deepEqual(refusedAs(await writeVerdict(store, other, config)), {
    code: 'round_taken',
    detail: { digest: first.digest },
  });
  assert.equal(store.moves, 1);
  // The next round, another role or another pull request is free.
  written(await writeVerdict(store, withRound(other, 2), config));
  written(await writeVerdict(store, { ...other, pullRequest: 8 }, config));
  assert.equal(store.moves, 3);
  // Another role in the same round of the same pull request is free as well.
  const roles = reviewConfig({
    assignments: { review: ['sol', 'astra', 'opus'], audit: ['astra'] },
    policies: { review: 'other-family', audit: 'other-family' },
  });
  const audit = assignReview(inputOf({ role: 'audit' }), roles);
  assert.equal(audit.status, 'assigned');
  written(
    await writeVerdict(
      store,
      verdictInput({ assigned: audit as never, chain: { requested: 'astra', switches: [] } }),
      roles,
    ),
  );
  assert.equal(store.moves, 4);
});

test('a verdict stored beside a second one in its round is refused in either digest order', async () => {
  const input = verdictInput();
  const probe = memoryStore();
  const own = written(await writeVerdict(probe, input, config));
  // The package version is part of the verdict. No fixed batch need straddle its digest.
  let before: Verdict | undefined;
  let after: Verdict | undefined;
  for (let minor = 10; !before || !after; minor += 1) {
    const sibling = { ...own.record, findings: { blocker: 0, major: 0, minor } };
    const digest = governanceRecordDigest(sibling);
    if (digest < own.digest) before = sibling;
    if (digest > own.digest) after = sibling;
  }
  for (const second of [before, after]) {
    const store = memoryStore();
    store.plant(own.record);
    const planted = store.plant(second);
    assert.deepEqual(refusedAs(await writeVerdict(store, input, config)), {
      code: 'round_taken',
      detail: { digest: planted },
    });
    assert.equal(store.moves, 0);
  }
});

test('a job that did not finish writes nothing, so its round stays free for a rerun', async () => {
  const store = memoryStore();
  const input = verdictInput();
  assert.deepEqual(
    refusedAs(await writeVerdict(store, { ...input, job: blockedJob(input.request) }, config)),
    {
      code: 'job_not_finished',
      detail: { status: 'blocked', operation: 'review', cause: 'key_missing' },
    },
  );
  // A finished job of another operation holds no verdict.
  const report = {
    ...input.job,
    result: { ...input.job.result, operation: 'role', reportState: 'finished' },
  } as never;
  assert.deepEqual(refusedAs(await writeVerdict(store, { ...input, job: report }, config)), {
    code: 'job_not_finished',
    detail: { status: 'finished', operation: 'role', cause: null },
  });
  assert.equal(store.moves, 0);
  written(await writeVerdict(store, input, config));
});

test('a request binding, assignment and result that disagree are refused with the field', async () => {
  const store = memoryStore();
  const input = verdictInput();
  const { request } = input;
  const other = 'f'.repeat(64);
  const resultWith = (binding: Record<string, unknown>) => {
    const job = finishedJob(request);
    const result = job.result as unknown as { binding: Record<string, unknown> };
    return { ...job, result: { ...result, binding: { ...result.binding, ...binding } } } as never;
  };
  const cases: readonly (readonly [string, VerdictInput])[] = [
    ['base', { ...input, request: { ...request, base: 'c'.repeat(40) } }],
    ['candidate', { ...input, request: { ...request, candidate: 'c'.repeat(40) } }],
    ['view', { ...input, request: { ...request, viewSha256: other } }],
    ['request', { ...input, job: resultWith({ requestSha256: other }) }],
    ['diff', { ...input, job: resultWith({ diffSha256: other }) }],
    ['attachments', { ...input, job: resultWith({ attachments: [other] }) }],
    [
      'omissions',
      {
        ...input,
        job: resultWith({
          omissions: [{ item: 'base:.env', reason: 'excluded', requiredForOperation: false }],
        }),
      },
    ],
  ];
  for (const [field, mismatched] of cases)
    assert.deepEqual(
      refusedAs(await writeVerdict(store, mismatched, config)),
      { code: 'binding_mismatch', detail: { field } },
      field,
    );
  assert.equal(store.moves, 0);
  written(await writeVerdict(store, input, config));
});

test('an older configuration, a record the reader refuses and a store refusal write nothing', async () => {
  const store = memoryStore();
  assert.equal(
    refusedAs(await writeVerdict(store, verdictInput(), configOf({ version: 4 }))).code,
    'review_unconfigured',
  );
  assert.deepEqual(refusedAs(await writeVerdict(store, verdictInput({ round: 0 }), config)), {
    code: 'invalid_record',
    detail: { refusal: 'invalid_document' },
  });
  assert.deepEqual(refusedAs(await writeVerdict(store, verdictInput({ round: 1.5 }), config)), {
    code: 'invalid_record',
    detail: { refusal: 'invalid_document' },
  });
  assert.equal(
    refusedAs(await writeVerdict(store, verdictInput({ repository: 'not a repository' }), config))
      .code,
    'invalid_record',
  );
  assert.equal(store.moves, 0);
  store.refuse(new GovernanceStoreRefusal('record_unreadable', 'a'.repeat(64), 'invalid_json'));
  assert.deepEqual(refusedAs(await writeVerdict(store, verdictInput(), config)), {
    code: 'store_refused',
    detail: { reason: 'record_unreadable', digest: 'a'.repeat(64), refusal: 'invalid_json' },
  });
  assert.equal(store.moves, 0);
});

test('the reader lists the verdicts of one pull request by role and round', async () => {
  const store = memoryStore();
  const roundTwo = written(await writeVerdict(store, verdictInput({ round: 2 }), config));
  const roundOne = written(await writeVerdict(store, verdictInput(), config));
  written(await writeVerdict(store, verdictInput({ pullRequest: 8 }), config));
  written(await writeVerdict(store, verdictInput({ repository: 'toy-org/other' }), config));
  const read = await readVerdicts(store, { repository: 'toy-org/toy-repo', pullRequest: 7 });
  assert.deepEqual(read, {
    status: 'read',
    verdicts: [
      { digest: roundOne.digest, record: roundOne.record },
      { digest: roundTwo.digest, record: roundTwo.record },
    ],
  });
  assert.deepEqual(await readVerdicts(store, { repository: 'toy-org/toy-repo', pullRequest: 9 }), {
    status: 'read',
    verdicts: [],
  });
});

test('a record the store did not write refuses the whole read with its digest; never skipped', async () => {
  const store = memoryStore();
  const first = written(await writeVerdict(store, verdictInput(), config));
  // Two verdicts in one round: the writer never stores that.
  const second: Verdict = { ...first.record, verdictLine: 'VERDICT: REQUEST_CHANGES' };
  const planted = store.plant(second);
  assert.deepEqual(
    refusedAs(await readVerdicts(store, { repository: 'toy-org/toy-repo', pullRequest: 7 })),
    {
      code: 'round_conflict',
      detail: { role: 'review', round: 1, digests: [first.digest, planted].sort() },
    },
  );
  // An entry the store cannot read refuses every read, also of another pull request.
  const bad = memoryStore();
  written(await writeVerdict(bad, verdictInput(), config));
  bad.refuse(new GovernanceStoreRefusal('record_unreadable', 'b'.repeat(64), null));
  assert.deepEqual(
    refusedAs(await readVerdicts(bad, { repository: 'toy-org/toy-repo', pullRequest: 8 })),
    {
      code: 'store_refused',
      detail: { reason: 'record_unreadable', digest: 'b'.repeat(64), refusal: null },
    },
  );
});

test('the verdict of a review over another view of the same request is refused, not written', async () => {
  // The twin of the standard write: an assignment over another pair than the request's.
  const store = memoryStore();
  const assigned = assignedOver(withheldView);
  const request = requestOver(view, assignedOver(view));
  const answer = await writeVerdict(store, verdictInput({ assigned, request }), config);
  assert.deepEqual(refusedAs(answer), { code: 'binding_mismatch', detail: { field: 'base' } });
  assert.equal(store.moves, 0);
});

test('a base configuration of version 6 writes a verdict as version 5 does; version 4 is unconfigured', async () => {
  const six = written(
    await writeVerdict(memoryStore(), verdictInput(), reviewConfig({ version: 6 })),
  );
  const five = written(await writeVerdict(memoryStore(), verdictInput(), reviewConfig()));
  assert.deepEqual(six.record, five.record);
  assert.equal(
    refusedAs(await writeVerdict(memoryStore(), verdictInput(), reviewConfig({ version: 4 }))).code,
    'review_unconfigured',
  );
});
