import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { checkoutsLeft, githubArgs, hostWith, onGitHub } from './support/gate-github.ts';
import { gateWorld, git } from './support/gate-world.ts';
import { enqueueAnswer, ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';

test('a draft cannot start verification, and observing verification cannot authorize a merge', async (t) => {
  const world = await gateWorld(t, {
    config: {
      required: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'observing' } } },
    },
    files: VERIFIED_PROJECT,
  });
  const args = githubArgs(world);
  args.splice(args.indexOf('--green'), 2);
  args.splice(args.indexOf('--contract'), 2);
  for (const isDraft of [true, false]) {
    const github = platform({
      read: () =>
        ok(
          pullAnswer({ isDraft, headRefOid: world.head, baseRef: { target: { oid: world.base } } }),
        ),
    });
    const host = hostWith(world, () => github.runner);
    const safe = isDraft
      ? { ...host, execution: () => assert.fail('a draft cannot start tests') }
      : host;
    assert.equal(await world.run(args, safe), EXIT.domainBlocked, JSON.stringify(world.last()));
    const answer = world.last();
    if (isDraft) assert.equal(answer.merge.refused, 'not_ready');
    else assert.equal(answer.verification, 'verify_observing');
    assert.equal(github.enqueues().length, 0);
    assert.deepEqual(checkoutsLeft(world), []);
  }
});

for (const pass of [false, true]) {
  test(`without --green the single-user gate tests the merged files and ${pass ? 'enqueues the head' : 'stops on red'}`, async (t) => {
    const { world, moved } = await onGitHub(t, {
      config: {
        required: [],
        gateEffect: 'required',
        extra: { evidence: { verify: { effectLevel: 'required' } } },
      },
      mainFiles: { 'docs/other.md': pass ? 'ready' : 'broken' },
      files: {
        ...VERIFIED_PROJECT,
        'test/a.test.mjs': [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { readFileSync } from 'node:fs';",
          "test('merged content', () => assert.equal(readFileSync('docs/other.md', 'utf8'), 'ready'));",
        ].join('\n'),
      },
    });
    const github = platform({
      read: () => ok(pullAnswer({ headRefOid: world.head, baseRef: { target: { oid: moved } } })),
      enqueue: () => ok(enqueueAnswer()),
    });
    const args = githubArgs(world);
    args.splice(args.indexOf('--contract'), 2);
    args.splice(args.indexOf('--green'), 2);
    const exit = await world.run(
      args,
      hostWith(world, () => github.runner),
    );
    const result = world.last();
    assert.equal(exit, pass ? EXIT.passed : EXIT.domainBlocked, JSON.stringify(result));
    assert.equal(result.command, 'gate');
    assert.equal(result.outcome, pass ? 'enqueued' : 'blocked');
    if (pass) {
      assert.match(result.green, /^[a-f0-9]{64}$/u);
      assert.equal(result.tree, git(world.bare, ['merge-tree', '--write-tree', moved, world.head]));
    } else {
      assert.equal(result.reason, 'verification_failed');
      assert.equal(result.verification, 'red_evidence');
      assert.equal(result.green, null);
    }
    assert.deepEqual(
      github.enqueues().map((call) => call.variables.head),
      pass ? [world.head] : [],
    );
    assert.deepEqual(checkoutsLeft(world), []);
  });
}

test('while the gate runs, a note beside its checkout names a living process', async (t) => {
  // The project's own test looks from inside the checkout: it is green only with the note there.
  const { world, moved } = await onGitHub(t, {
    config: {
      required: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { basename } from 'node:path';",
        "test('the note of the checkout', () => {",
        '  assert.match(basename(process.cwd()), /^merge-[A-Za-z0-9]{6}$/u);',
        "  const note = JSON.parse(readFileSync(process.cwd() + '.maker', 'utf8'));",
        // This process runs the gate and cannot exit before the inner test returns.
        `  assert.equal(note.pid, ${process.pid});`,
        "  assert.equal(typeof note.created, 'string');",
        '});',
      ].join('\n'),
    },
  });
  const github = platform({
    read: () => ok(pullAnswer({ headRefOid: world.head, baseRef: { target: { oid: moved } } })),
    enqueue: () => ok(enqueueAnswer()),
  });
  const args = githubArgs(world);
  args.splice(args.indexOf('--contract'), 2);
  args.splice(args.indexOf('--green'), 2);
  const exit = await world.run(
    args,
    hostWith(world, () => github.runner),
  );
  assert.equal(exit, EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.last().outcome, 'enqueued');
  assert.deepEqual(checkoutsLeft(world), []);
});
