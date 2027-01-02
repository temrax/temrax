import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  defaultPredicate,
  journalLines,
  streamLayout,
  teamFacts,
  writeTeamReport,
} from '@temrax/observer';
import { readTeamReport } from '@temrax/schema/observer-event';
import { settings, world } from '../../observer/test/support/world.ts';
import { eventsOf, fixtureObject, observedAt } from '../../telemetry/test/support.ts';
import { collectRecords } from '../src/observe-records.ts';

const stream = 'operational';
const actor = 'Collector';
const delivery = 'one';
const repository = 'toy-org/toy-repo';
const merge = {
  delivery,
  pullRequest: 7,
  commit: 'a'.repeat(40),
  tree: 'b'.repeat(40),
  mergedAt: observedAt,
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const verdict = fixtureObject('verdict-v1.json');

async function review(account: string) {
  const text = JSON.stringify({ ...verdict, schemaVersion: 3, team: { account } });
  const accounts = new Set<string>();
  const lines: string[] = [];
  await collectRecords(
    {
      lines,
      telemetry: { stream, observedAt },
      tally: () => ({ read: 0, refused: 0 }),
      entries: () => [],
      pending: () => assert.fail(),
      async *storedRecords(_, ref) {
        if (ref === 'refs/temrax/verdicts') yield { digest: hash(text), text };
      },
    },
    {
      repository: '.',
      recordRepository: repository,
      recordsNamed: true,
      queueRuns: [],
      verifyEvidence: [],
    },
    [merge],
    { repository, pullRequest: 7, commit: merge.commit, head: '2'.repeat(40) },
    accounts,
  );
  const journal = journalLines(null, eventsOf(lines), observedAt, false);
  assert.equal(journal.refused, 0);
  return { people: [...accounts], facts: teamFacts(actor, stream, journal.lines, new Map()) };
}

test('observation attributes the compact digest once and leaves a gap without the list', async () => {
  const list = JSON.stringify({ kind: 'review-paths', paths: ['src/a.ts'], schemaVersion: 1 });
  const original = fixtureObject('verdict-v4.json');
  original.binding.view = { sha256: original.binding.view.sha256, pathsDigest: hash(list) };
  const canonical = (input: unknown) =>
    JSON.stringify(input, (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    );
  const { contentKey, ...rest } = original;
  const content = canonical({ kind: 'review-content', contentKey, schemaVersion: 1 });
  const compact = canonical({
    ...rest,
    contentDigest: hash(content),
    schemaVersion: 5,
    team: { account: 'builder' },
  });
  for (const team of [false, true]) {
    for (const available of [true, false]) {
      const lines: string[] = [];
      const accounts = new Set<string>();
      const { runs, activities } = await collectRecords(
        {
          lines,
          telemetry: { stream, observedAt },
          tally: () => ({ read: 0, refused: 0 }),
          entries: () => [],
          pending: () => assert.fail(),
          async *storedRecords(_, ref) {
            if (ref !== 'refs/temrax/verdicts') return;
            yield { digest: hash(compact), text: compact };
            yield { digest: hash(content), text: content };
            if (available) yield { digest: hash(list), text: list };
          },
        },
        {
          repository: '.',
          recordRepository: repository,
          recordsNamed: true,
          queueRuns: [],
          verifyEvidence: [],
        },
        [merge],
        { repository, pullRequest: 7, commit: merge.commit, head: '2'.repeat(40) },
        team ? accounts : undefined,
      );
      assert.deepEqual([...accounts], team && available ? ['builder'] : []);
      assert.equal(runs!.unread.has('verdict'), !available);
      assert.equal(runs!.events.length, available ? 1 : 0);
      assert.deepEqual(
        activities.map((row) => row.digest),
        available ? [hash(compact)] : [],
      );
      const events = eventsOf(lines).filter((event) => event.source.adapter === 'review-verdict');
      assert.deepEqual(
        events.map((event) => event.kind),
        [available ? 'review_outcome' : 'gap'],
      );
      const [event] = events;
      if (event?.kind === 'review_outcome') {
        assert.ok('record' in event.payload);
        assert.equal(event.payload.record, hash(compact));
      }
    }
  }
});

async function accountOracle(read: typeof review) {
  async function outcome(account: string) {
    const { people, facts } = await read(account);
    return { people, kinds: facts.map((fact) => fact.kind) };
  }
  // A validated verdict witnesses a finished review even without the job clock.
  const finished = ['timing', 'review_outcome'];
  assert.deepEqual(await outcome('builder[bot]'), { people: [], kinds: finished });
  assert.deepEqual(await outcome('builder[Bot]'), { people: [], kinds: ['gap'] });
  assert.deepEqual(await outcome('builder'), { people: ['builder'], kinds: finished });
}

test('the account oracle catches a spurious person and a normalized bot suffix', async () => {
  await accountOracle(review);
  await assert.rejects(
    accountOracle(async (account) => {
      const result = await review(account);
      if (account === 'builder[bot]') result.people.push(account);
      return result;
    }),
    assert.AssertionError,
  );
  await assert.rejects(
    accountOracle((account) => review(account.toLowerCase())),
    assert.AssertionError,
  );
});

test('an app review completes the team figure while a missing personal ref leaves a gap', async (t) => {
  const root = world(t);
  const layout = streamLayout(root, settings(), stream);
  const deliveries = [{ delivery, merges: [merge] }];
  const base = {
    stream,
    occurredAt: observedAt,
    context: {
      account: actor,
      delivery: hash(JSON.stringify(['team', 'delivery', delivery])),
      role: null,
      client: null,
      session: null,
    },
  };
  const verification = {
    ...base,
    // No gate decision in the shared journal. The run must precede the merge second.
    occurredAt: '2030-01-02T03:04:04Z',
    eventId: hash('verification'),
    kind: 'verification_outcome',
    payload: { status: 'passed', complete: true, gateValid: true },
  };
  const charge = {
    ...base,
    eventId: hash('usage'),
    kind: 'usage',
    payload: {
      tokens: { input: 5, cachedInput: null, cacheWrite: null, output: 2, reasoning: null },
      method: 'exact',
      minNano: '2000000000',
      maxNano: '2000000000',
      superseded: false,
    },
  };
  async function report(account: string, at: string) {
    const { people, facts } = await review(account);
    const result = await writeTeamReport(
      layout,
      { stream, observedAt: at, predicate: defaultPredicate, deliveries },
      actor,
      people,
      [verification, charge, ...facts].map((fact) => JSON.stringify(fact)),
      false,
    );
    return readTeamReport(readFileSync(join(root, result.teamReportJson), 'utf8'));
  }
  const complete = await report('builder[bot]', observedAt);
  assert.equal(complete.schemaVersion, 2);
  assert.deepEqual(complete.timing.totals.review, {
    expected: 1,
    covered: 0,
    seconds: null,
    gap: 'missing_time',
  });
  const amount = { minUsd: '2.000000000', maxUsd: '2.000000000' };
  assert.deepEqual(complete.team, {
    state: 'known',
    deliveries: 1,
    total: amount,
    perDelivery: amount,
  });
  assert.deepEqual(complete.people, [{ account: actor, figure: complete.team, gaps: [] }]);
  const partial = await report('builder', '2030-01-02T03:04:06Z');
  assert.equal(partial.team.state, 'partial');
  assert.deepEqual(partial.team.total, amount);
  assert.deepEqual(partial.people.find((row) => row.account === 'builder')?.gaps, [
    { dimension: 'source', reason: 'missing_source', records: 1 },
  ]);
  // A second team report with the same timestamp writes a distinct pair without overwriting the first.
  const firstPath = join(
    root,
    '.temrax',
    'observation',
    stream,
    'reports',
    '20300102T030406Z.team.json',
  );
  const firstBytes = readFileSync(firstPath, 'utf8');
  const collided = await writeTeamReport(
    layout,
    { stream, observedAt: '2030-01-02T03:04:06Z', predicate: defaultPredicate, deliveries },
    actor,
    ['builder'],
    [],
    true,
  );
  assert.notEqual(join(root, collided.teamReportJson), firstPath);
  assert.equal(readFileSync(firstPath, 'utf8'), firstBytes);
  const secondReport = readTeamReport(readFileSync(join(root, collided.teamReportJson), 'utf8'));
  assert.equal(secondReport.observedAt, '2030-01-02T03:04:06.001Z');
  assert.match(readFileSync(join(root, collided.teamReport), 'utf8'), /2030-01-02T03:04:06\.001Z/u);
});
