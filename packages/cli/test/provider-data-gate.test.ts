// The gate rebuilds both verdicts from Git through the supervised reader. The candidate keeps
// the old release when the subject's base changes which record counts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeGate } from '@temrax/gate';
import { releasedPaths, verdictValidity } from '@temrax/review';
import { routerLimits } from '@temrax/router';
import { baseConfiguration, gitGovernanceStore } from '@temrax/verify';
import { pairViews } from '../src/gate-views.ts';
import { readJobView } from '../src/job-run.ts';
import { placesOf } from '../src/places.ts';
import { authorizeContract, gateRepository } from '../../gate/test/support/repository.ts';
import {
  contractHead,
  projectText,
  verdict,
  type VerdictOptions,
} from '../../gate/test/support/world.ts';
import { makeWorld } from './support/world.ts';

const file = 'temrax.config.json';
const full = {
  provider: 'openai',
  operations: ['review'],
  sides: ['base', 'candidate'],
  attachments: false,
};
const narrow = { ...full, provider: 'anthropic', sides: ['candidate'], exclude: ['src/b.ts'] };
const project = (providerData: unknown) =>
  projectText({
    version: 6,
    assignments: { review: ['sol'], 'second-review': ['fable'] },
    // Judge each role independently even when the first verdict is stale.
    policies: { review: 'other-family', 'second-review': 'any' },
    required: [{ role: 'review', paths: ['src/'] }],
    // A release edit alone must not touch a path of either view.
    extra: { security: { exclude: [file], providerData } },
  });

test('two providers on one pair count under their own rules and only a changed release goes stale', async (t) => {
  const world = makeWorld(t);
  const places = placesOf(world.home);
  const repository = gateRepository(t, {
    configText: project([full, narrow]),
    delivery: { 'src/new.ts': 'export const n = 1;\n' },
  });
  const { git, base, head } = repository;
  const contract = await authorizeContract(repository, contractHead({ surfaces: [] }));
  const { config } = await baseConfiguration(git, base);
  const store = gitGovernanceStore(git, 'verdict');
  const bind = async (fields: VerdictOptions) => {
    const record = verdict({ base, head, ...fields });
    const read = await readJobView(
      world.host,
      places,
      { ...git, base, candidate: head },
      config,
      Date.now() + routerLimits(config.router).limits.jobTimeoutMs,
      record.profile.used.provider,
    );
    if ('cause' in read) throw new Error(read.cause);
    const view = { sha256: read.view.sha256, paths: releasedPaths(read.view) };
    const bound = { ...record, binding: { ...record.binding, view } };
    return { record: bound, digest: (await store.add(bound)).digest };
  };
  const first = await bind({});
  const second = await bind({ role: 'second-review', used: 'fable' });
  // The former global comparison, represented by the first provider's full view.
  const old = verdictValidity(second.record, {
    base,
    head,
    view: first.record.binding.view,
    baseChanges: [],
    headChanges: [],
  });
  assert.equal(old.status, 'stale');
  if (old.status === 'stale')
    assert.deepEqual(
      old.reasons.map(({ code }) => code),
      ['view_changed'],
    );

  const viewOf = pairViews(world.host, places, git);
  const judge = async (tip: string) => {
    const answer = await judgeGate({
      git,
      contract,
      green: null,
      verification: null,
      viewOf,
      subject: {
        repository: first.record.binding.repository,
        pullRequest: first.record.binding.pullRequest,
        base: tip,
        head,
        merge: repository.mergeOf(tip, head),
      },
    });
    if (answer.status !== 'decided') throw new Error(answer.reason.code);
    return answer;
  };
  const current = await judge(base);
  assert.deepEqual(current.judgement.counted.verdicts, [first.digest, second.digest].sort());
  const outside = await judge(
    repository.commitOn(base, { 'src/b.ts': 'outside the narrow view\n' }),
  );
  // Neither unchanged neighbour is imported by the new file. Even a provider that
  // received both files keeps the original judgement. A release change below is different.
  const both = [first.digest, second.digest].sort();
  assert.deepEqual(outside.judgement.counted.verdicts, both);
  const inside = await judge(repository.commitOn(base, { 'src/a.ts': 'inside both views\n' }));
  assert.deepEqual(inside.judgement.counted.verdicts, both);
  const changed = repository.commitOn(base, {
    [file]: project([full, { ...narrow, sides: full.sides }]),
  });
  const stale = await judge(changed);
  assert.deepEqual(stale.judgement.counted.verdicts, [first.digest]);
  assert.deepEqual(
    stale.judgement.reasons
      .filter(({ role }) => role !== null)
      .map(({ code, record }) => [code, record]),
    [['record_stale', second.digest]],
  );
  const removed = repository.commitOn(base, { [file]: project([full]) });
  const unknown = await judge(removed);
  assert.deepEqual(unknown.judgement.counted.verdicts, [first.digest]);
  assert.deepEqual(
    unknown.unknownValidity?.map(({ record, cause }) => [record, cause]),
    [[second.digest, 'view_refused']],
  );
  assert.ok(
    unknown.judgement.reasons.some(
      ({ code, record }) => code === 'validity_unknown' && record === second.digest,
    ),
  );
});
