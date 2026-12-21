// The role result (REQ-REVIEW-013): a finished QA or role job written as a bound record with its
// domain state and read profile, through the verdict writer's checks and round rule; each case with
// its twin. A technically finished job with a blocked domain state is written and stays blocked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { GovernanceStore, StoredGovernanceRecord } from '@temrax/core/governance-store';
import type { JobResult, ViewBinding } from '@temrax/router';
import type { Result } from '@temrax/schema';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  parseGovernanceRecord,
} from '@temrax/schema/governance';
import type { RoleResult } from '@temrax/schema/governance';
import {
  readRoleResults,
  recordReasons,
  verdictValidity,
  writeRoleResult,
  writeVerdict,
} from '../src/index.ts';
import type { RoleResultInput, RoleResultWrite } from '../src/index.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { finishedJob, reviewConfig, verdictInput } from './support/verdict-world.ts';

const config = reviewConfig();
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A store of role results in memory with the contract of the Git store. */
function resultStore() {
  const records = new Map<string, RoleResult>();
  const store: GovernanceStore<'role-result'> & { plant(record: RoleResult): void } = {
    kind: 'role-result',
    async list(): Promise<StoredGovernanceRecord<'role-result'>[]> {
      return [...records.keys()].sort().map((digest) => ({ digest, record: records.get(digest)! }));
    },
    async add(record, admit) {
      const text = canonicalGovernanceText(record);
      const read = parseGovernanceRecord(text, 'role-result');
      admit?.(await store.list());
      const digest = sha256(text);
      const repeated = records.has(digest);
      records.set(digest, read);
      return { digest, repeated };
    },
    plant(record) {
      records.set(governanceRecordDigest(record), record);
    },
  };
  return store;
}

// A finished QA or role job over the request of the verdict tests, with its report state.
function roleJob(
  request: ViewBinding,
  operation: 'qa' | 'role',
  reportState: 'finished' | 'owner_needed' | 'blocked',
  id = 'role-job.1',
): JobResult {
  const review = finishedJob(request, { id }).result as Extract<Result, { status: 'finished' }>;
  const {
    verdictLine: _line,
    findings: _findings,
    ...rest
  } = review as unknown as Record<string, unknown>;
  const result = { ...rest, operation, reportState } as Result;
  return { result, text: reportState, workspace: null, probeExceptions: [], switches: [] };
}

function roleInput(
  fields: {
    operation?: 'qa' | 'role';
    state?: 'finished' | 'owner_needed' | 'blocked';
    round?: number;
    readProfile?: 'strict' | 'non-strict';
    id?: string;
    pullRequest?: number;
  } = {},
): RoleResultInput {
  const base = verdictInput({
    round: fields.round ?? 1,
    readProfile: fields.readProfile ?? 'strict',
    pullRequest: fields.pullRequest ?? 7,
  });
  const operation = fields.operation ?? 'role';
  return {
    ...base,
    job: roleJob(base.request, operation, fields.state ?? 'finished', fields.id),
    operation,
  };
}

const written = (answer: RoleResultWrite) => {
  assert.equal(answer.status, 'written', JSON.stringify(answer));
  return answer as Extract<RoleResultWrite, { status: 'written' }>;
};

test('a role attestation needs the acting account only in team mode', async () => {
  const input = roleInput();
  const team = reviewConfig({ sections: teamProject });
  const store = resultStore();
  const unkeyed = { ...input, operation: 'role', content: undefined } as unknown as RoleResultInput;
  const unbound = await writeRoleResult(store, unkeyed, config);
  assert.equal(unbound.status, 'refused');
  const missing = await writeRoleResult(store, input, team);
  assert.equal(missing.status, 'refused');
  assert.deepEqual(await store.list(), []);
  const acting = (login: string) => ({ ...input, vcs: { currentAccount: async () => login } });
  const malformed = await writeRoleResult(store, acting('builder[Bot]'), team);
  assert.equal(malformed.status, 'refused');
  assert.deepEqual(await store.list(), []);
  for (const account of ['example-writer', 'builder[bot]']) {
    const results = resultStore();
    const { record, digest } = written(await writeRoleResult(results, acting(account), team));
    assert.equal(record.schemaVersion, 4);
    assert.deepEqual(record.team, { account });
    assert.deepEqual(await results.list(), [{ record, digest }]);
  }
  const single = written(await writeRoleResult(resultStore(), input, config));
  assert.equal(single.record.schemaVersion, 4);
  assert.equal(single.record.team, null);
  assert.deepEqual(await writeRoleResult(resultStore(), acting('builder[bot]'), config), single);
});

test('a finished role job is written as a bound role result that its versioned reader accepts', async () => {
  for (const operation of ['role', 'qa'] as const)
    for (const state of ['finished', 'owner_needed', 'blocked'] as const) {
      const store = resultStore();
      const answer = written(await writeRoleResult(store, roleInput({ operation, state }), config));
      const { record } = answer;
      assert.equal(record.kind, 'role-result');
      assert.equal(record.schemaVersion, operation === 'role' ? 4 : 1);
      assert.equal(record.operation, operation);
      assert.equal(record.state, state);
      assert.equal(record.readProfile, 'strict');
      assert.deepEqual(record.binding.assignment, { role: 'review', round: 1 });
      assert.equal(record.binding.pullRequest, 7);
      assert.equal(record.profile.used.id, 'sol');
      assert.deepEqual(
        parseGovernanceRecord(canonicalGovernanceText(record), 'role-result'),
        record,
      );
      assert.equal(answer.digest, governanceRecordDigest(record));
      assert.equal(answer.repeated, false);
      // A technically finished job whose domain state blocks is written, and blocks.
      const reasons = recordReasons(record, {
        fixLevels: ['blocker', 'major'],
        acceptNonStrict: false,
      });
      assert.deepEqual(
        reasons,
        state === 'finished' ? [] : [state === 'blocked' ? 'state_blocked' : 'state_owner_needed'],
      );
    }
});

test('a non-strict role job is written naming its read profile; whether it counts is the allowance', async () => {
  const store = resultStore();
  const { record } = written(
    await writeRoleResult(store, roleInput({ readProfile: 'non-strict' }), config),
  );
  assert.equal(record.readProfile, 'non-strict');
  const settings = { fixLevels: ['blocker', 'major'] as const };
  assert.deepEqual(recordReasons(record, { ...settings, acceptNonStrict: false }), [
    'non_strict_unaccepted',
  ]);
  assert.deepEqual(recordReasons(record, { ...settings, acceptNonStrict: true }), []);
});

test('a job of another operation or a blocked job writes no role result; the writers do not cross', async () => {
  const store = resultStore();
  const base = verdictInput();
  // A finished review job is no role result, and a role job is no verdict.
  const review = await writeRoleResult(store, { ...base, operation: 'role' }, config);
  assert.equal(review.status === 'refused' && review.reason.code, 'job_not_finished');
  const qaAsRole = await writeRoleResult(
    store,
    { ...roleInput({ operation: 'qa' }), operation: 'role', content: base.content },
    config,
  );
  assert.equal(qaAsRole.status === 'refused' && qaAsRole.reason.code, 'job_not_finished');
  const asVerdict = await writeVerdict(
    { kind: 'verdict', list: async () => [], add: async () => assert.fail('nothing to add') },
    roleInput(),
    config,
  );
  assert.equal(asVerdict.status === 'refused' && asVerdict.reason.code, 'job_not_finished');
  const blocked = roleInput();
  const blockedJob: JobResult = {
    ...blocked.job,
    result: {
      ...blocked.job.result,
      status: 'blocked',
      attempts: [],
      cause: 'key_missing',
    } as Result,
  };
  const answer = await writeRoleResult(store, { ...blocked, job: blockedJob }, config);
  assert.deepEqual(answer, {
    status: 'refused',
    reason: {
      code: 'job_not_finished',
      detail: { status: 'blocked', operation: 'role', cause: 'key_missing' },
    },
  });
  assert.deepEqual(await store.list(), []);
  // The twin: the same input finished is written.
  written(await writeRoleResult(store, roleInput(), config));
});

test('the round rule: the same result again is idempotent, another result in the round is refused', async () => {
  const store = resultStore();
  const first = written(await writeRoleResult(store, roleInput({ state: 'blocked' }), config));
  const again = written(await writeRoleResult(store, roleInput({ state: 'blocked' }), config));
  assert.equal(again.repeated, true);
  assert.equal(again.digest, first.digest);
  const other = await writeRoleResult(
    store,
    roleInput({ state: 'finished', id: 'role-job.2' }),
    config,
  );
  assert.deepEqual(other, {
    status: 'refused',
    reason: { code: 'round_taken', detail: { digest: first.digest } },
  });
  written(
    await writeRoleResult(
      store,
      roleInput({ state: 'finished', id: 'role-job.2', round: 2 }),
      config,
    ),
  );
  const round = await writeRoleResult(store, roleInput({ round: 0 }), config);
  assert.equal(round.status === 'refused' && round.reason.code, 'invalid_record');
  // A configuration before version 5 has no review: nothing is written.
  const older = await writeRoleResult(store, roleInput({ round: 3 }), {
    ...config,
    schemaVersion: 4,
  } as never);
  assert.equal(older.status === 'refused' && older.reason.code, 'review_unconfigured');
});

test('the results of a pull request are read sorted by role and round; two in one round refuse the read', async () => {
  const store = resultStore();
  written(await writeRoleResult(store, roleInput({ round: 2, id: 'role-job.2' }), config));
  written(await writeRoleResult(store, roleInput({ round: 1 }), config));
  written(await writeRoleResult(store, roleInput({ pullRequest: 8 }), config));
  const read = await readRoleResults(store, { repository: 'toy-org/toy-repo', pullRequest: 7 });
  assert.equal(read.status, 'read');
  if (read.status !== 'read') return;
  assert.deepEqual(
    read.results.map((entry) => entry.record.binding.assignment.round),
    [1, 2],
  );
  const planted = roleInput({ round: 1, id: 'role-job.9' }).job;
  const result = written(
    await writeRoleResult(resultStore(), { ...roleInput(), job: planted }, config),
  );
  store.plant(result.record);
  const conflict = await readRoleResults(store, { repository: 'toy-org/toy-repo', pullRequest: 7 });
  assert.equal(conflict.status === 'refused' && conflict.reason.code, 'round_conflict');
});

test('the validity of a role result reads its binding as a verdict', async () => {
  const { record } = written(await writeRoleResult(resultStore(), roleInput(), config));
  const current = {
    head: record.binding.head,
    base: record.binding.base,
    view: { sha256: record.binding.view.sha256, paths: record.binding.view.paths },
    baseChanges: [],
    headChanges: [],
  };
  assert.deepEqual(verdictValidity(record, current), { status: 'effective' });
  const moved = verdictValidity(record, {
    ...current,
    head: 'f'.repeat(record.binding.head.length),
    headChanges: ['kept.ts'],
  });
  assert.equal(moved.status, 'stale');
  assert.deepEqual(moved.status === 'stale' && moved.delta, { role: 'review', paths: ['kept.ts'] });
});
