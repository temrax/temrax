import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { validateTask } from '@temrax/suite-format';
import { assessTeam, playTeam, type TeamEvents } from '../src/team-replay.ts';
import { seedTeamShelf, type TeamSeed } from '../src/team-shelf.ts';

let root: string;
let seed: TeamSeed;
before(async (t) => {
  assert.ok('after' in t);
  root = await mkdtemp(join(tmpdir(), 'temrax-team-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  seed = await seedTeamShelf(root);
});

async function run(id: string) {
  const directory = join(root, id);
  await mkdir(directory);
  const read = (name: string) =>
    readFile(new URL(`../cases/${id}/${name}.json`, import.meta.url), 'utf8');
  const { agent, assessment } = validateTask(await read('task'), await read('assessment'));
  assert.equal(agent.id, id);
  assert.equal(agent.initialState, 'toy-team-shelf');
  assert.ok(assessment.kind === 'SHIP' && assessment.oracle.mode === 'mechanics');
  const { events, observed } = await playTeam(directory, agent, seed);
  assert.deepEqual(observed, assessment.oracle.expected);

  function reject(changes: Partial<TeamEvents>) {
    assert.throws(() => assessTeam(id, { ...events, ...changes }), { code: 'ERR_ASSERTION' });
  }
  const { base, head } = events.boat;
  const staleLanding = { ...events.retry, pull: { ...events.retry.pull, base, head } };
  return { events, reject, staleLanding };
}

test('only the attesting developer reports the kite and the queue drops the stale boat', async () => {
  const { events, reject, staleLanding } = await run('toy-queue');
  const { head } = events.boat;
  reject({ retry: staleLanding });
  reject({ history: [...events.beforeRetry, head], main: head });
});

test('one holder publishes in the race and the other needs a fresh lock and judgement', async () => {
  const { events, reject, staleLanding } = await run('toy-race');
  reject({ stale: staleLanding });
  reject({ beforeRetry: events.history });
  reject({ decisions: events.decisions.map((d, i) => (i === 0 ? { ...d, holder: null } : d)) });
});

test('moving main voids the checked merge and only the newly checked boat lands', async () => {
  const { events, reject, staleLanding } = await run('toy-restock');
  reject({ stale: staleLanding });
  const stale = events.decisions[0]!.commit;
  reject({ history: [...events.beforeRetry, stale, events.main] });
});
