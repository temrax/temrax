// The next `deliver` says how the last run for the same commit ended (V1.487). A run whose answer
// nobody received must not be lost without a word, and what it says decides nothing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { deliverProject } from './support/deliver-command.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const RED = "import test from 'node:test';\ntest('adds up', () => { throw new Error('boom'); });\n";
const MARK = 'earlier run';

async function delivery(t: TestContext, testFile?: string) {
  const setup = await gitHostSetup(t, testFile === undefined ? {} : { testFile });
  const { world, branch, invoke } = setup;
  const state = {
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: branch,
    branchTip: world.head as string,
  };
  const remote = makeFakeRemote(state);
  const host: Host = {
    ...world.host,
    gitPush: () => remote.runner,
    now: () => new Date('2027-01-02T02:24:14Z'),
  };
  const { output } = world.world;
  const again = async (over: Partial<Host> = {}) => {
    output.stderr = '';
    return invoke({ ...host, ...over });
  };
  // The window is gone: the run goes on to its end and nobody gets the answer.
  const unheard = () => run(['deliver'], { ...host, write: () => {} });
  const record = (commit: string) =>
    join(world.world.home, '.temrax', 'state', 'verify', 'ended', `${commit}.json`);
  return { world, state, output, again, unheard, record };
}

test('after a red run that nobody heard of, the next start says it and runs as always', async (t) => {
  const { world, state, output, again, unheard, record } = await delivery(t, RED);
  const sentence = `The checks of an earlier run for this commit ended 2027-01-02 02:24 UTC: a test failed (adds up).\n`;

  assert.equal(await unheard(), EXIT.domainBlocked);
  assert.ok(!output.stderr.includes(MARK), 'the first run has nothing to say');

  const second = await again();
  assert.ok(output.stderr.includes(sentence), output.stderr);
  assert.equal(second.exit, EXIT.domainBlocked);
  assert.equal(second.answer.reason, 'red_evidence');

  // A damaged file, the record of another commit and one that cannot be a record say nothing. No
  // earlier run ended at a time that does not exist, or one second after now.
  const ended = { ended: '2027-01-02T02:24:14.000Z', passed: true, failed: [], more: 0 };
  for (const damaged of [
    '{"ended":',
    'null',
    JSON.stringify({ ...ended, commit: world.base }),
    JSON.stringify({ ...ended, commit: world.head, ended: 'yesterday' }),
    JSON.stringify({ ...ended, commit: world.head, ended: '2027-99-90T55:87:00.000Z' }),
    JSON.stringify({ ...ended, commit: world.head, ended: '2027-02-30T02:24:14.000Z' }),
    JSON.stringify({ ...ended, commit: world.head, ended: '2027-01-02T02:24:15.000Z' }),
    JSON.stringify({ ...ended, commit: world.head, ended: '2027-01-01T21:32:' }),
    JSON.stringify({ ...ended, commit: world.head, passed: false, failed: 'adds up' }),
    JSON.stringify({ ...ended, commit: world.head, failed: ['adds up'] }),
    JSON.stringify({ ...ended, commit: world.head, passed: false, more: 2 }),
    JSON.stringify({ commit: world.head, ended: ended.ended, passed: true }),
  ]) {
    writeFileSync(record(world.head), damaged);
    const result = await again();
    assert.ok(!output.stderr.includes(MARK), damaged);
    assert.equal(result.answer.reason, 'red_evidence', damaged);
  }

  // Nothing of a stored name can steer the terminal.
  writeFileSync(
    record(world.head),
    JSON.stringify({ ...ended, commit: world.head, passed: false, failed: ['a\u001b]0;x\u0007b'] }),
  );
  await again();
  assert.ok(output.stderr.includes(MARK), output.stderr);
  assert.ok(!/[\u0007\u001b]/u.test(output.stderr), JSON.stringify(output.stderr));

  // Another commit says nothing.
  git(world.work, ['checkout', '--quiet', state.branchName]);
  writeFileSync(join(world.work, 'note.txt'), 'another change\n');
  git(world.work, ['add', '--all']);
  git(world.work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Another change']);
  state.branchTip = execFileSync(gitPath(), ['-C', world.work, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  await again();
  assert.ok(!output.stderr.includes(MARK), output.stderr);
});

test('after a green run that nobody heard of, the next start says so in the terminal', async (t) => {
  const { world, again, unheard } = await delivery(t);

  assert.equal(await unheard(), EXIT.passed);

  const shown: string[] = [];
  const second = await again({
    terminal: () => ({
      show: (text) => shown.push(text),
      ask: async () => null,
      askHidden: async () => null,
    }),
  });
  assert.deepEqual(
    shown.filter((text) => text.includes(MARK)),
    [`The checks of an earlier run for this commit ended 2027-01-02 02:24 UTC: they passed.`],
  );
  // It decides nothing: the merged commit is refused as before.
  assert.equal(second.exit, EXIT.refused, JSON.stringify(second.answer));
});

test('a pull request delivery keeps and says the same', async (t) => {
  const red = await setup(t, 'red');
  let said = '';
  const host: Host = {
    ...red.hostFor([red.row]),
    now: () => new Date('2027-01-02T02:24:14Z'),
    output: (channel, bytes) => {
      if (channel === 'stderr') said += Buffer.from(bytes).toString('utf8');
    },
  };
  assert.equal(await deliverProject({ ...host, write: () => {} }, red.target), EXIT.domainBlocked);
  assert.ok(!said.includes(MARK), said);
  assert.equal(await deliverProject(host, red.target), EXIT.domainBlocked);
  assert.ok(
    said.includes(
      'The checks of an earlier run for this commit ended 2027-01-02 02:24 UTC: a test failed (fails).\n',
    ),
    said,
  );
});

test('a link that lies where the run is kept leaves its target as it was', async (t) => {
  const { world, unheard, record } = await delivery(t, RED);
  const ended = join(record(world.head), '..');
  const victim = join(world.world.root, 'kept.env');
  writeFileSync(victim, 'KEEP=1\n');

  // A link at the record itself, and one at a name that a process could be expected to take. Hard
  // links, which need no right on Windows.
  mkdirSync(ended, { recursive: true });
  linkSync(victim, record(world.head));
  linkSync(victim, `${record(world.head)}.${process.pid}`);
  await unheard();
  assert.equal(readFileSync(victim, 'utf8'), 'KEEP=1\n');
});

test('a linked folder in the place of the store is not used', async (t) => {
  const { world, output, again, unheard, record } = await delivery(t, RED);
  const ended = join(record(world.head), '..');
  const elsewhere = join(world.world.root, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(join(ended, '..'), { recursive: true });
  symlinkSync(elsewhere, ended, 'junction');

  await unheard();
  assert.deepEqual(readdirSync(elsewhere), []);
  await again();
  assert.ok(!output.stderr.includes(MARK), output.stderr);
});

test('the checks of another commit are not kept for the one that was asked for', async (t) => {
  const { world, state, output, again } = await delivery(t);
  git(world.work, ['checkout', '--quiet', state.branchName]);
  const remote = makeFakeRemote(state);
  let moved = false;
  // The checkout moves to a commit whose test fails, after delivery has read its HEAD.
  const moving = {
    run: async (invocation: Parameters<typeof remote.runner.run>[0]) => {
      const answer = await remote.runner.run(invocation);
      if (moved) return answer;
      moved = true;
      writeFileSync(join(world.work, 'test', 'a.test.mjs'), RED);
      git(world.work, ['add', '--all']);
      git(world.work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Breaks']);
      return answer;
    },
  };
  const refused = await again({ gitPush: () => moving });
  assert.equal(refused.answer.refusal, 'head_changed', JSON.stringify(refused.answer));

  git(world.work, ['reset', '--quiet', '--hard', world.head]);
  await again();
  assert.ok(!output.stderr.includes(MARK), output.stderr);
});
