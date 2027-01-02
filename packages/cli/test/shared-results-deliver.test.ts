// One change from its delivery to a colleague's fresh clone, on a plain Git server and with real Git.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { DeliveryProof } from '@temrax/schema/governance';
import type { LandingProof } from '@temrax/observer';
import { readSharedResults, sharedResultRef } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { githubServer, sharedAnswer } from '../src/shared-results.ts';
import { commit, measured } from './support/criteria.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup } from './support/git-host.ts';
import { sharedServer } from './support/shared-server.ts';
import { gitPath, makeHost } from './support/world.ts';

const ORIGIN = 'https://git.example/team/app.git';
const CRITERION = 'Return the stock\n\nCriterion units-after: two items remain in stock => 2';
const report = measured("await t.test('units-after=' + (5 - 3), () => {});");
const SWITCH = { schemaVersion: 12, observation: { shareResults: true } };

/** Somebody delivers from `work`; `colleague()` is a fresh clone with a home of its own. */
async function project(t: TestContext, extraConfig: Record<string, unknown>) {
  const setup = await gitHostSetup(t, { origin: ORIGIN, extraConfig });
  const { world, branch } = setup;
  const server = sharedServer(world.world.root);
  const deliverer = { ...world.host, gitPush: server.gitPush };
  git(world.work, ['push', '--quiet', server.bare, `${world.base}:refs/heads/main`]);
  const offer = (message = CRITERION, file = report) => {
    writeFileSync(join(world.world.root, 'starts'), '');
    const head = commit(world.work, message, file);
    git(world.work, ['push', '--quiet', '--force', server.bare, `${head}:refs/heads/${branch}`]);
    return head;
  };
  const deliver = async () => {
    const { exit, answer } = await setup.invoke(deliverer);
    assert.deepEqual([exit, answer.outcome], [EXIT.passed, 'merged'], JSON.stringify(answer));
    return answer;
  };
  const observing = (host: typeof deliverer, root: string, folder: string, lines: string[]) => {
    const store = join(root, 'observed');
    mkdirSync(store);
    return async (...more: string[]) => {
      const said: string[] = [];
      const output: typeof host.output = (_channel, bytes) =>
        void said.push(Buffer.from(bytes).toString('utf8'));
      const args = ['observe', '--repository', folder, '--root', store, '--git', gitPath()];
      const exit = await run([...args, ...more], { ...host, output });
      assert.equal(exit, EXIT.passed, lines.at(-1));
      return { answer: JSON.parse(lines.at(-1)!), said: said.join('') };
    };
  };
  const colleague = (name = 'colleague') => {
    const own = makeHost(t);
    const folder = join(own.root, name);
    git(own.root, ['clone', '--quiet', server.bare, folder]);
    git(folder, ['remote', 'set-url', 'origin', ORIGIN]);
    const observe = observing(
      { ...own.host, gitPush: server.gitPush },
      own.root,
      folder,
      own.lines,
    );
    return { folder, observe };
  };
  const observe = observing(deliverer, world.world.root, world.work, world.world.lines);
  return { world, server, offer, deliver, observe, colleague };
}
const aboutShared = ({ invocations }: ReturnType<typeof sharedServer>) =>
  invocations.filter(({ args }) => args.some((arg) => arg.includes(sharedResultRef))).length;

test('without the switch nobody notices anything: no call, no word and no field', async (t) => {
  for (const config of [{}, { schemaVersion: 12 }]) {
    const { server, offer, deliver, observe, colleague } = await project(t, config);
    offer();
    const answer = await deliver();
    assert.match(answer.message, /^Verified: /u);
    for (const look of [observe, colleague().observe]) {
      const { answer: seen, said } = await look('--fetch');
      assert.equal('shared' in seen, false);
      assert.doesNotMatch(said, /shared|reported/iu);
    }
    assert.equal('shared' in answer, false);
    assert.doesNotMatch(answer.message, /shared/iu);
    assert.equal(aboutShared(server), 0);
    assert.equal(git(server.bare, ['for-each-ref', 'refs/temrax']), '');
  }
});

test('a colleague with a fresh clone reads what the delivering computer reported', async (t) => {
  const { server, offer, deliver, observe, colleague } = await project(t, SWITCH);
  const head = offer();
  const answer = await deliver();
  assert.equal(answer.shared, 'done');
  assert.doesNotMatch(answer.message, /not shared/u);
  const eva = colleague();
  // Before the first fetch the clone knows nothing, and says so without a verdict.
  const before = await eva.observe();
  assert.match(before.said, /No shared result for .+ That does not say whether it was checked\./u);
  const { answer: seen, said } = await eva.observe('--fetch');
  assert.ok(
    said.includes(
      `${head.slice(0, 7)}, the newest change on main, was reported as Verified by the computer that delivered it: 1 of 1 criterion, checked by a test. It was not checked again here.\n`,
    ),
    said,
  );
  assert.deepEqual(seen.shared.changes, { [head]: 'verified' });
  // It counts for nothing here: no delivery, no proof and no second run is saved by it.
  assert.deepEqual(seen.proofs, { verified: 0, open: 0, earlier: 0 });
  assert.deepEqual(before.answer.proofs, seen.proofs);
  // The one who delivered has the proof and is told nothing new.
  const own = await observe('--fetch');
  assert.doesNotMatch(own.said, /shared|reported/iu);
  assert.deepEqual(own.answer.proofs, { verified: 1, open: 0, earlier: 0 });

  // The expected value, the criterion and the computer's folders do not travel.
  const everything = git(server.bare, ['grep', '-h', '-e', '', sharedResultRef]);
  assert.doesNotMatch(everything, /units-after|stock|home|Return|example/iu);

  // Somebody pushes by hand. The result of the change before it does not rub off.
  git(eva.folder, ['commit', '--quiet', '--allow-empty', '-m', 'By hand']);
  git(eva.folder, ['push', '--quiet', server.bare, 'HEAD:refs/heads/main']);
  const after = await eva.observe('--fetch');
  assert.match(after.said, /No shared result for [0-9a-f]{7}, the newest change on main\./u);
  assert.deepEqual(after.answer.shared.changes, { [head]: 'verified' });
});

test('a change with its proof open is never reported as Verified', async (t) => {
  const { offer, deliver, colleague } = await project(t, SWITCH);
  offer('Tidy the stock\n\nCriterion none: only a comment');
  assert.equal((await deliver()).shared, 'done');
  const { said } = await colleague().observe('--fetch');
  assert.match(said, /checks passed, proof open, as reported by .+: it names no criterion\./u);
  assert.doesNotMatch(said, /reported as Verified/u);
});

test('a server that refuses the result leaves the landing green, and observe --fetch repeats it', async (t) => {
  const { server, offer, deliver, observe, colleague } = await project(t, SWITCH);
  const hook = join(server.bare, 'hooks', 'update');
  mkdirSync(join(server.bare, 'hooks'), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/heads/*) exit 0;; esac\nexit 1\n');
  chmodSync(hook, 0o755);
  const head = offer();
  const answer = await deliver();
  assert.equal(answer.shared, 'refused');
  assert.match(answer.message, /^Verified: /u);
  assert.ok(
    answer.message.endsWith(
      'The change has landed. Its result is not shared yet: The server did not accept it. To share it, run "temrax observe --fetch".',
    ),
    answer.message,
  );
  const still = await observe('--fetch');
  assert.match(still.said, /Its result is not shared yet/u);
  assert.deepEqual([still.answer.shared.waiting, still.answer.shared.trouble], [1, 'refused']);
  assert.match((await colleague('early').observe('--fetch')).said, /No shared result for/u);
  rmSync(hook);
  assert.doesNotMatch((await observe('--fetch')).said, /not shared yet/u);
  const { answer: seen } = await colleague().observe('--fetch');
  assert.deepEqual(seen.shared.changes, { [head]: 'verified' });

  // A damaged ref can be deleted. One more look from the computer with the proof brings it back.
  git(server.bare, ['update-ref', '-d', sharedResultRef]);
  await observe('--fetch');
  const again = await colleague('later').observe('--fetch');
  assert.deepEqual(again.answer.shared.changes, { [head]: 'verified' });
  // Without a server nothing is waiting that was shared before.
  rmSync(server.bare, { recursive: true });
  const offline = await observe('--fetch');
  assert.doesNotMatch(offline.said, /not shared yet/u);
  assert.deepEqual(offline.answer.shared.changes, { [head]: 'verified' });
});

test('only what landed under the switch is shared, a squash too, and nothing that local proof leaves out', async (t) => {
  const { host, root } = makeHost(t);
  const server = sharedServer(root);
  const repository = join(root, 'work');
  mkdirSync(join(repository, 'test'), { recursive: true });
  git(repository, ['init', '--quiet', '--initial-branch', 'main']);
  const config = (value: object) =>
    writeFileSync(join(repository, 'temrax.config.json'), JSON.stringify(value));
  const land = (message: string) => {
    const landed = commit(repository, message);
    return { commit: landed, tree: git(repository, ['rev-parse', `${landed}^{tree}`]) };
  };
  config({ schemaVersion: 11 });
  const first = land('Before');
  config(SWITCH);
  const on = land('Switch it on');
  writeFileSync(join(repository, 'a.txt'), 'a');
  const squash = land('A squash');
  const empty = land('Main moved');
  writeFileSync(join(repository, 'b.txt'), 'b');
  const moved = land('A squash on a base that had moved');
  const proof = (landed: typeof on, base: typeof on): LandingProof<DeliveryProof> => ({
    state: 'verified',
    record: {
      schemaVersion: 1,
      kind: 'delivery-proof',
      // A squash: the tested commit is another one than the landed.
      subject: { base: base.commit, head: '7'.repeat(40), tree: landed.tree },
      verify: '5'.repeat(64),
      review: null,
      criteria: [],
      none: null,
      unreadable: 0,
    },
  });
  const answer = await sharedAnswer(
    { ...host, gitPush: server.gitPush },
    {
      repo: { repository, git: gitPath() },
      line: [first, on, squash, empty, moved],
      main: 'refs/remotes/origin/main',
      proofs: new Map<string, LandingProof<DeliveryProof>>([
        // The switch was not on main when this one landed.
        [on.commit, proof(on, first)],
        [squash.commit, proof(squash, on)],
        [moved.commit, { state: 'open', reason: 'other_base', record: null }],
      ]),
      server: { line: githubServer(undefined, 'example/app', 'github.com'), host: 'github.com' },
    },
  );
  const { results } = await readSharedResults({ repository: server.bare, git: gitPath() });
  assert.deepEqual(
    results.map(({ landed, head, base }) => ({ landed, head, base })),
    [{ landed: squash.commit, head: '7'.repeat(40), base: on.commit }],
  );
  assert.match(
    answer!.sentence!,
    new RegExp(`^No shared result for ${moved.commit.slice(0, 7)},`, 'u'),
  );
  assert.deepEqual(answer!.answer.changes, { [squash.commit]: 'open' });
});
