// A project that moved keeps the numbers of its old pull requests in its history, and the new place starts
// again at 1. Only a decision of the gate tells which landing of a number is the change of this project.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as observer from '../src/index.ts';
import type { ProofRecord, StoredDecision } from '../src/index.ts';
import { git, ID_PATTERN, MAIN, toy } from './support/deliveries.ts';

const at = (minute: number) => `2026-01-02T10:${String(minute).padStart(2, '0')}:00Z`;
const verify = '2'.repeat(64);

/** An imported merge of number 5 and an imported squash of number 6, then branches of this project. */
function moved(t: TestContext) {
  const repo = toy(t);
  const { repository } = repo;
  const rev = (name: string) => git(repository, null, 'rev-parse', name).trim();
  const topic = repo.worktree('topic', 'topic', at(1));
  repo.commitIn(topic, at(1), 'topic', 'old\n', 'Old topic');
  const button = ['merge', '--no-ff', '--quiet', '-m'];
  git(repository, at(2), ...button, 'Merge pull request #5 from somebody/topic', 'topic');
  const oldMerge = rev('HEAD');
  repo.write(at(3), 'something', 'old\n', 'Something (#6)');
  const oldSquash = rev('HEAD');

  const decisions: StoredDecision[] = [];
  const branch = (name: string, minute: number) => {
    const folder = repo.worktree(name, name, at(minute));
    repo.commitIn(folder, at(minute), name, `${minute}\n`, `Work on ${name}`);
  };
  /** The gate lets the branch through on the main line of this moment, or it only blocks. */
  const decide = (pullRequest: number, name: string, minute: number, blocked = false) => {
    const [base, head, tree] = [rev(MAIN), rev(name), rev(`${name}^{tree}`)];
    decisions.push({
      pullRequest,
      head,
      digest: String(decisions.length + 3).repeat(64),
      decidedAt: at(minute),
      merge: blocked ? null : { base, tree, verify, reviewed: false },
    });
    const criteria = [{ state: 'proven', by: 'test' }] as const;
    const subject = { base, head, tree };
    return { subject, verify, review: null, unreadable: 0, criteria } satisfies ProofRecord;
  };
  const forward = (name: string) => {
    git(repository, null, 'merge', '--ff-only', '--quiet', name);
    return rev('HEAD');
  };
  const read = (idPattern: string | null = null) =>
    observer.readMainLine(repository, { main: MAIN, idPattern }, decisions);
  const landings = async () =>
    (await read()).merges.map(({ delivery, commit, decision }) => [delivery, commit, !!decision]);
  return { repo, oldMerge, oldSquash, branch, decide, forward, read, landings };
}

test('a landing that the gate decided takes its number from the older ones of another place', async (t) => {
  const { repo, oldMerge, oldSquash, branch, decide, forward, read, landings } = moved(t);
  branch('five', 4);
  const proof = decide(5, 'five', 5);
  const five = forward('five');
  branch('six', 6);
  decide(6, 'six', 7);
  const six = repo.squash('six', at(8), 'Real work (#6)');

  assert.deepEqual(await landings(), [
    ['5', five, true],
    ['6', six, true],
  ]);
  const line = await read();
  // Neither the old branch nor the old words lead to the change that has the number now.
  assert.ok(!line.heads.some(({ landing }) => landing === oldMerge));
  assert.equal(line.witnessedHeads.has(oldMerge), false);
  assert.equal(line.formerNames.get('Something'), null);
  assert.equal(line.formerNames.get('Real'), '6');
  const named = new Map(line.line.map((entry) => [entry.commit, entry.named]));
  assert.deepEqual(
    [oldMerge, oldSquash, five, six].map((id) => named.get(id)),
    [false, false, true, true],
  );
  const facts = { proofs: [proof], since: at(5), unreadable: false, heads: line.witnessedHeads };
  assert.deepEqual(observer.landingProof(line.merges[0]!, facts), {
    state: 'verified',
    record: proof,
  });
});

test('a landing before or at the decision base cannot stand in for a missing one', async (t) => {
  const { branch, decide, forward, read, landings } = moved(t);
  branch('five', 4);
  decide(5, 'five', 5);
  branch('six', 6);
  decide(6, 'six', 7);

  assert.deepEqual(await landings(), []);
  const line = await read();
  assert.deepEqual(line.heads, []);
  assert.equal(line.witnessedHeads.size, 0);
  assert.equal(line.formerNames.get('Something'), null);

  const five = forward('five');
  assert.deepEqual(await landings(), [['5', five, true]]);
});

test('without a decision that names one of its landings, a number keeps them all', async (t) => {
  const { repo, oldMerge, oldSquash, branch, decide, landings } = moved(t);
  branch('five', 4);
  decide(5, 'five', 5, true);
  const five = repo.squash('five', at(6), 'Real work (#5)');
  // The gate let this one through, but the main line went on before it landed.
  branch('six', 7);
  decide(6, 'six', 8);
  repo.write(at(9), 'other', 'other\n', 'Another change');
  const six = repo.squash('six', at(10), 'More work (#6)');
  assert.deepEqual(await landings(), [
    ['5', oldMerge, false],
    ['6', oldSquash, false],
    ['5', five, false],
    ['6', six, false],
  ]);
});

test('a number that lands again after its decided landing keeps both', async (t) => {
  const { repo, oldSquash, branch, decide, forward, landings } = moved(t);
  branch('five', 4);
  decide(5, 'five', 5);
  const five = forward('five');
  repo.write(at(6), 'five', 'taken back\n', 'Take it back (#5)');
  const back = git(repo.repository, null, 'rev-parse', 'HEAD').trim();
  branch('again', 7);
  decide(5, 'again', 8);
  const again = forward('again');
  assert.deepEqual(await landings(), [
    ['6', oldSquash, false],
    ['5', five, true],
    ['5', back, false],
    ['5', again, true],
  ]);
});

test('a project with names of its own keeps every landing that its subjects name', async (t) => {
  const { repo, branch, decide, forward, read } = moved(t);
  repo.write(at(4), 'first', 'first\n', 'TOY.1 First (#7)');
  branch('seven', 5);
  git(join(repo.folder, 'seven'), at(5), 'commit', '--amend', '--quiet', '-m', 'TOY.2 Next (#7)');
  decide(7, 'seven', 6);
  forward('seven');
  const { merges } = await read(ID_PATTERN);
  assert.deepEqual(
    merges.map(({ delivery, decision }) => [delivery, !!decision]),
    [
      ['TOY.1', false],
      ['TOY.2', true],
    ],
  );
});
