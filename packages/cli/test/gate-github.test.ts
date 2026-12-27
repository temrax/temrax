// `temrax gate --vcs github` end to end without a green record: GitHub answers with recorded
// answers through the host's seam, records and reports stay in the local records repository, and
// the gate judges the merge commit of base and head, which it computes and checks out itself. No
// helper starts and nothing reaches the network: an observing or blocking decision never enqueues,
// and the merge step's enqueue is answered by a recorded answer. Repositories, records and accounts
// are invented.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { decisionRecord, renderGateReport } from '@temrax/gate';
import type { GateAnswer, Judgement } from '@temrax/gate';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { githubVcs, READ_QUERY } from '@temrax/vcs-github';
import { localReportStore } from '@temrax/vcs-local';
import { runMergeStep } from '../src/gate-merge.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import type { Host, Terminal } from '../src/host.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { APPROVER, gateWorld, git, NAME, PULL, type GateWorld } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import {
  enqueueAnswer,
  branchRules,
  landingAnswer,
  MISSING,
  ok,
  platform,
  pullAnswer,
  type Answer,
} from '../../vcs-github/test/support/world.ts';

const DECISIONS = 'refs/temrax/decisions';

/** The world with `main` moved by another delivery's change, and GitHub answering for PR 7. */
async function onGitHub(
  t: Parameters<typeof gateWorld>[0],
  options: Parameters<typeof gateWorld>[1] & { readonly mainFiles?: Record<string, string> } = {},
) {
  const world = await gateWorld(t, options);
  const moved = world.commitOn(
    world.base,
    options.mainFiles ?? { 'docs/other.md': 'another delivery\n' },
    'Another delivery',
  );
  git(world.bare, ['update-ref', 'refs/heads/main', moved]);
  const github = platform({
    read: () => ok(pullAnswer({ headRefOid: world.head, baseRef: { target: { oid: moved } } })),
  });
  return { world, moved, github, host: hostWith(world, () => github.runner) };
}

function hostWith(world: GateWorld, runner: Host['github']): Host {
  return { ...world.host, github: runner };
}

/** The gate's arguments on GitHub: no checkout, the adapter and a `gh` path the seam replaces. */
function githubArgs(world: GateWorld, extra: readonly string[] = []): string[] {
  const args = world.gateArgs();
  args.splice(args.indexOf('--checkout'), 2);
  return [...args, '--vcs', 'github', '--gh', join(world.world.root, 'gh-stand-in'), ...extra];
}

function checkoutsLeft(world: GateWorld): string[] {
  const folder = join(placesOf(world.world.host.home).state, 'gate', 'checkouts');
  return existsSync(folder) ? readdirSync(folder) : [];
}

test('with CI set to none an observing GitHub gate judges the merge commit and reports locally', async (t) => {
  const { world, moved, github, host } = await onGitHub(t, { config: { gateEffect: 'observing' } });
  assert.equal(await world.run(githubArgs(world, ['--ci', 'none']), host), EXIT.passed);
  const line = world.last();
  assert.equal(line.outcome, 'observed');
  assert.equal(line.decision.decision, 'would-block');
  assert.equal(line.base, moved);
  assert.equal(line.head, world.head);
  // The decision's tree is the merge of main and the head, not the head's own tree.
  const merged = git(world.bare, ['merge-tree', '--write-tree', moved, world.head]);
  assert.equal(line.tree, merged);
  assert.notEqual(line.tree, git(world.bare, ['rev-parse', `${world.head}^{tree}`]));
  // The report is in the records repository; GitHub was only read, never written.
  assert.deepEqual(line.report, { status: 'reported' });
  const report = git(world.bare, [
    'cat-file',
    'blob',
    `refs/temrax/reports/7:${line.decision.digest}.md`,
  ]);
  assert.match(report, /^# Gate decision: would block$/mu);
  assert.match(report, new RegExp(`Merge tree: \`${merged}\``, 'u'));
  assert.ok(github.calls.length > 0 && github.calls.every((call) => call.query === READ_QUERY));
  assert.equal(github.enqueues().length, 0);
  assert.equal(world.main(), moved);
  // The checkout of the merge commit is gone again.
  assert.deepEqual(checkoutsLeft(world), []);
  assert.equal(git(world.bare, ['worktree', 'list', '--porcelain']).split('\n\n').length, 2);
  // The same run again repeats the decision: the merge commit is the same.
  assert.equal(await world.run(githubArgs(world), host), EXIT.passed);
  assert.equal(world.last().decision.digest, line.decision.digest);
  assert.equal(world.last().decision.repeated, true);
  assert.deepEqual(world.last().report, { status: 'repeated' });
});

test('the gate removes the checkout an ended gate left, with its worktree, and no younger one', async (t) => {
  const { world, host } = await onGitHub(t, { config: { gateEffect: 'observing' } });
  const parent = join(placesOf(world.world.host.home).state, 'gate', 'checkouts');
  mkdirSync(parent, { recursive: true });
  // Two real worktrees as an ended gate leaves them: one two days old, one of this minute.
  for (const name of ['merge-left01', 'merge-left02'])
    git(world.bare, ['worktree', 'add', '--detach', '--quiet', join(parent, name), world.base]);
  const before = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(join(parent, 'merge-left01'), before, before);
  assert.equal(git(world.bare, ['worktree', 'list', '--porcelain']).split('\n\n').length, 4);
  assert.equal(await world.run(githubArgs(world, ['--ci', 'none']), host), EXIT.passed);
  assert.deepEqual(checkoutsLeft(world), ['merge-left02']);
  // Git knows the main folder and the young checkout, and has forgotten the removed one.
  const known = git(world.bare, ['worktree', 'list', '--porcelain']);
  assert.equal(known.split('\n\n').length, 3);
  assert.doesNotMatch(known, /merge-left01/u);
  assert.match(known, /merge-left02/u);
});

test('the gate judges the merge that holds what main has changed, whatever a graft file says', async (t) => {
  const { world, moved, host } = await onGitHub(t, { config: { gateEffect: 'observing' } });
  const merged = git(world.bare, ['merge-tree', '--write-tree', moved, world.head]);
  mkdirSync(join(world.bare, 'info'), { recursive: true });
  writeFileSync(join(world.bare, 'info', 'grafts'), `${world.head} ${moved}\n`);
  // Git by itself forms another one with it.
  assert.notEqual(git(world.bare, ['merge-tree', '--write-tree', moved, world.head]), merged);
  assert.equal(await world.run(githubArgs(world, ['--ci', 'none']), host), EXIT.passed);
  const line = world.last();
  assert.deepEqual([line.base, line.head, line.tree], [moved, world.head, merged]);
  assert.equal(git(world.bare, ['show', `${line.tree}:docs/other.md`]), 'another delivery');
});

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
        '  assert.doesNotThrow(() => process.kill(note.pid, 0));',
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

for (const state of ['red', 'merged', 'unconfirmed', 'protected'] as const) {
  test(`without a queue the single-user gate distinguishes ${state}`, async (t) => {
    const pass = state !== 'red';
    const world = await gateWorld(t, {
      config: {
        required: [],
        gateEffect: 'required',
        extra: { evidence: { verify: { effectLevel: 'required' } } },
      },
      files: {
        ...VERIFIED_PROJECT,
        'test/a.test.mjs':
          "import test from 'node:test';\n" +
          (pass ? "test('works', () => {});" : "test('fails', () => { throw Error('red'); });"),
      },
    });
    const { base, head } = world;
    const github = platform({
      read: () =>
        ok(
          pullAnswer(
            { headRefOid: head, baseRef: { target: { oid: base } } },
            { mergeQueue: null },
          ),
        ),
      landing: (n) => {
        const answer = landingAnswer(base, head, n === 2, 'main', NAME);
        if (state === 'protected')
          Object.assign(answer.data.repository.defaultBranchRef, branchRules(['UPDATE']));
        // GitHub can show the new tip before marking the PR merged.
        if (n === 2 && state === 'unconfirmed') {
          answer.data.repository.pullRequest.state = 'OPEN';
          answer.data.repository.pullRequest.mergeCommit = null;
        }
        return ok(JSON.stringify(answer));
      },
      advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
    });
    const args = githubArgs(world);
    args.splice(args.indexOf('--green'), 2);
    args.splice(args.indexOf('--contract'), 2);
    const exit = await world.run(
      args,
      hostWith(world, () => github.runner),
    );
    const line = world.last();
    if (state === 'unconfirmed') {
      assert.equal(exit, EXIT.jobBlocked, JSON.stringify(line));
      assert.equal(line.outcome, 'merge_refused');
      assert.deepEqual(line.merge, { refused: 'update_unconfirmed' });
    } else {
      assert.equal(exit, pass ? EXIT.passed : EXIT.domainBlocked, JSON.stringify(line));
      assert.equal(line.outcome, state === 'protected' ? 'verified' : pass ? 'merged' : 'blocked');
    }
    assert.equal(typeof line.next?.merge, state === 'protected' ? 'string' : 'undefined');
    if (pass) {
      assert.equal(line.tree, git(world.bare, ['rev-parse', head + '^{tree}']));
      assert.match(line.green, /^[a-f0-9]{64}$/u);
    } else assert.equal(line.verification, 'red_evidence');
    assert.deepEqual(
      github.advances().map(({ variables: { base, head } }) => [base, head]),
      pass && state !== 'protected' ? [[base, head]] : [],
    );
    assert.deepEqual(github.enqueues(), []);
    assert.deepEqual(checkoutsLeft(world), []);
  });
}

test('a single user without a queue must include the current base before verification', async (t) => {
  const { world, moved } = await onGitHub(t);
  const github = platform({
    read: () =>
      ok(
        pullAnswer(
          { headRefOid: world.head, baseRef: { target: { oid: moved } } },
          { mergeQueue: null },
        ),
      ),
  });
  const args = githubArgs(world);
  args.splice(args.indexOf('--green'), 2);
  args.splice(args.indexOf('--contract'), 2);
  const host = hostWith(world, () => github.runner);
  assert.equal(
    await world.run(args, { ...host, execution: () => assert.fail('stale head') }),
    EXIT.domainBlocked,
  );
  assert.deepEqual(world.last().merge, { refused: 'non_fast_forward' });
  assert.equal(world.last().judgements, 0);
  assert.deepEqual(checkoutsLeft(world), []);
});

test('a required gate on GitHub without a green record blocks and enqueues nothing', async (t) => {
  const { world, github, host } = await onGitHub(t);
  assert.equal(await world.run(githubArgs(world), host), EXIT.domainBlocked);
  const line = world.last();
  assert.equal(line.outcome, 'blocked');
  assert.equal(line.decision.decision, 'block');
  assert.ok(line.decision.reasons.some((reason: any) => reason.code === 'verify_missing'));
  assert.equal(line.merge, null);
  assert.equal(github.enqueues().length, 0);
  assert.deepEqual(checkoutsLeft(world), []);
});

test('a head that conflicts with main is refused before any judgement; its twin without the conflict is judged', async (t) => {
  const clash = await onGitHub(t, { mainFiles: { 'src/a.ts': 'export const a = 3;\n' } });
  assert.equal(await clash.world.run(githubArgs(clash.world), clash.host), EXIT.domainBlocked);
  const line = clash.world.last();
  assert.equal(line.outcome, 'merge_refused');
  assert.deepEqual(line.merge, { refused: 'merge_conflict' });
  assert.equal(line.decision, null);
  assert.equal(line.judgements, 0);
  assert.equal(clash.world.tip(DECISIONS), null);
  assert.equal(clash.github.enqueues().length, 0);
  assert.deepEqual(checkoutsLeft(clash.world), []);
  const twin = await onGitHub(t, { mainFiles: { 'src/b.ts': 'export const b = 3;\n' } });
  assert.equal(await twin.world.run(githubArgs(twin.world), twin.host), EXIT.domainBlocked);
  assert.equal(twin.world.last().outcome, 'blocked');
  assert.equal(twin.world.last().judgements, 1);
});

test('the adapter options are read exactly before any record is written', async (t) => {
  const { world, host } = await onGitHub(t);
  const gh = join(world.world.root, 'gh-stand-in');
  const local = world.gateArgs();
  const cases: [readonly string[], string][] = [
    [[...githubArgs(world), '--checkout', world.checkout], 'invalid_option'],
    [githubArgs(world).slice(0, -2), 'missing_option'],
    [[...local, '--gh', gh], 'invalid_option'],
    [[...local, '--vcs', 'gitlab'], 'invalid_option'],
    [[...githubArgs(world).slice(0, -2), '--gh', 'relative/gh'], 'invalid_option'],
  ];
  for (const [args, refusal] of cases) {
    assert.equal(await world.run(args, host), EXIT.refused, args.join(' '));
    assert.equal(world.last().refusal, refusal);
  }
  const answering = (answer: Answer) =>
    hostWith(world, () => platform({ read: () => answer }).runner);
  assert.equal(
    await world.run(githubArgs(world), answering({ exit: 1, stdout: MISSING })),
    EXIT.refused,
  );
  assert.equal(world.last().refusal, 'vcs_refused');
  assert.equal(
    await world.run(githubArgs(world), answering({ exit: null, stdout: '' })),
    EXIT.refused,
  );
  assert.equal(world.last().refusal, 'vcs_unavailable');
  assert.equal(
    await world.run(githubArgs(world), answering(ok(pullAnswer({ state: 'CLOSED' })))),
    EXIT.refused,
  );
  assert.equal(world.last().refusal, 'vcs_refused');
  assert.equal(world.tip(DECISIONS), null);
  assert.deepEqual(checkoutsLeft(world), []);
});

test('gate accept on GitHub shows and accepts the head the platform names', async (t) => {
  const { world, host } = await onGitHub(t);
  const asked: string[] = [];
  const terminal: Terminal = {
    show: () => undefined,
    ask: async (question) => {
      asked.push(question);
      return APPROVER;
    },
  };
  const args = [
    ...world.acceptArgs(['--surface', 'screens']),
    '--vcs',
    'github',
    '--gh',
    join(world.world.root, 'gh-stand-in'),
  ];
  assert.equal(
    await world.run(args, { ...host, terminal: () => terminal, now: () => new Date(0) }),
    EXIT.passed,
  );
  const line = world.last();
  assert.equal(line.outcome, 'accepted');
  assert.equal(line.head, world.head);
  assert.equal(asked.length, 1);
});

/** An open decision of a required gate for PR 7 bound to `tree`. */
function openDecision(world: GateWorld, base: string, tree: string): GateAnswer {
  const judgement: Judgement = {
    open: true,
    required: { assignments: [], acceptances: [] },
    counted: { verdicts: [], results: [], acceptances: [] },
    verify: null,
    disclosures: [],
    reasons: [],
  };
  const decision = decisionRecord({
    judgement,
    effectLevel: 'required',
    subject: { repository: NAME, pullRequest: PULL, base, head: world.head, tree },
    inputs: { contract: 'c'.repeat(64), configuration: 'd'.repeat(64), diff: 'e'.repeat(64) },
  });
  const digest = governanceRecordDigest(decision);
  return {
    status: 'decided',
    decision,
    digest,
    repeated: false,
    current: true,
    judgement,
    report: renderGateReport(decision, digest),
  };
}

test('the merge step enqueues through the GitHub adapter only at the decided head and merge tree', async (t) => {
  const { world, moved } = await onGitHub(t);
  const merged = git(world.bare, ['merge-tree', '--write-tree', moved, world.head]);
  const answer = pullAnswer({ headRefOid: world.head, baseRef: { target: { oid: moved } } });
  const step = (vcsAnswer: string, tree: string) => {
    const github = platform({
      read: () => ok(vcsAnswer),
      enqueue: () => ok(enqueueAnswer()),
    });
    const vcs = githubVcs({
      repository: NAME,
      runner: github.runner,
      local: { repository: world.bare, git: gitPath() },
      reports: localReportStore(world.bare),
    });
    const pull = { version: 1, id: PULL, base: moved, head: world.head, state: 'ready' } as const;
    return {
      github,
      run: runMergeStep({
        pull,
        vcs,
        tips: async () => ['refs/temrax/verdicts\0' + 'a'.repeat(40) + '\0'],
        judge: async () => openDecision(world, moved, tree),
      }),
    };
  };
  const enqueued = step(answer, merged);
  const run = await enqueued.run;
  assert.equal(run.outcome, 'enqueued');
  assert.equal(run.exit, EXIT.passed);
  assert.deepEqual(
    enqueued.github.enqueues().map((call) => call.variables.head),
    [world.head],
  );
  assert.equal(world.main(), moved);
  // Its twins: a decision bound to the head's own tree, and a target without a merge queue.
  const headTree = step(answer, git(world.bare, ['rev-parse', `${world.head}^{tree}`]));
  const refused = await headTree.run;
  assert.equal(refused.outcome, 'merge_refused');
  assert.equal('reason' in refused && refused.reason, 'tree_mismatch');
  assert.equal(refused.exit, EXIT.jobBlocked);
  const noQueue = step(
    pullAnswer(
      { headRefOid: world.head, baseRef: { target: { oid: moved } } },
      { mergeQueue: null },
    ),
    merged,
  );
  const direct = await noQueue.run;
  assert.equal('reason' in direct && direct.reason, 'queue_required');
  assert.equal(direct.exit, EXIT.jobBlocked);
  assert.equal(headTree.github.enqueues().length + noQueue.github.enqueues().length, 0);
});

test('T13: plain temrax gate merges a PR to develop and refuses a PR to main with zero mutations', async (t) => {
  const world = await gateWorld(t, {
    config: {
      required: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('works', () => {});",
    },
  });
  // Fast-forward on unprotected develop: PR to main refuses wrong_target with 0 mutations.
  const wrongGithub = platform({
    read: () =>
      ok(
        pullAnswer(
          { headRefOid: world.head, baseRefName: 'main', baseRef: { target: { oid: world.base } } },
          { mergeQueue: null, defaultBranchRef: { name: 'develop' } },
        ),
      ),
    landing: () => {
      const answer = landingAnswer(world.base, world.head, false, 'main', NAME);
      answer.data.repository.defaultBranchRef.name = 'develop';
      return ok(JSON.stringify(answer));
    },
    advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
  });
  const wrongArgs = githubArgs(world);
  wrongArgs.splice(wrongArgs.indexOf('--green'), 2);
  wrongArgs.splice(wrongArgs.indexOf('--contract'), 2);
  const wrongExit = await world.run(
    wrongArgs,
    hostWith(world, () => wrongGithub.runner),
  );
  assert.equal(wrongExit, EXIT.jobBlocked, JSON.stringify(world.last()));
  assert.match(world.last().green ?? '', /^[0-9a-f]{64}$/u, JSON.stringify(world.last()));
  assert.equal(world.last().outcome, 'merge_refused', JSON.stringify(world.last()));
  assert.equal(world.last().decision?.decision, 'merge', JSON.stringify(world.last()));
  assert.match(world.last().decision?.digest ?? '', /^[0-9a-f]{64}$/u);
  assert.equal(world.last().merge.refused, 'wrong_target');
  assert.equal(wrongGithub.advances().length, 0);
  assert.equal(wrongGithub.enqueues().length, 0);

  // Twin: PR targeting default branch `develop` merges into `refs/heads/develop`.
  const okGithub = platform({
    read: () =>
      ok(
        pullAnswer(
          {
            headRefOid: world.head,
            baseRefName: 'develop',
            baseRef: { target: { oid: world.base } },
          },
          { mergeQueue: null, defaultBranchRef: { name: 'develop' } },
        ),
      ),
    landing: (n) => {
      const answer = landingAnswer(world.base, world.head, n === 2, 'develop', NAME);
      answer.data.repository.defaultBranchRef.name = 'develop';
      return ok(JSON.stringify(answer));
    },
    advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
  });
  const okExit = await world.run(
    wrongArgs,
    hostWith(world, () => okGithub.runner),
  );
  assert.equal(okExit, EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.last().outcome, 'merged');
  assert.deepEqual(
    okGithub.advances().map((call) => call.variables.ref),
    ['refs/heads/develop'],
  );
});
