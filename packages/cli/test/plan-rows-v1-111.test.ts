// Trial QA plan rows (03, 04, 06, 07, 08, 09, 10) for V1.111.
import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { noRead, pullRule, settings as mergeSettings } from './support/deliver-protected.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import {
  adapter,
  branchRules,
  classicRule,
  landingAnswer,
  ok,
  platform,
  records,
} from '../../vcs-github/test/support/world.ts';

const CLASSIC_SWITCHES = [
  'requiresApprovingReviews',
  'requiresStatusChecks',
  'requiresCommitSignatures',
  'requiresLinearHistory',
  'requiresConversationResolution',
  'requiresDeployments',
  'restrictsPushes',
  'lockBranch',
] as const;

test('row 03: all 256 classic-protection combinations and inactive refinements match the contract', async (t) => {
  const { local, commit, git: runGit, base } = records(t);
  const head = commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, [base]);
  const tree = runGit(['rev-parse', `${head}^{tree}`]);

  async function runClassic(classic: Record<string, unknown> | null) {
    let moved = false;
    const github = platform({
      read: noRead,
      landing: () => {
        const answer = landingAnswer(base, head, moved);
        Object.assign(answer.data.repository.defaultBranchRef, branchRules([], classic));
        return ok(JSON.stringify(answer));
      },
      advance: () => {
        moved = true;
        return ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } }));
      },
    });
    const result = await adapter(github.runner, local).fastForward!({ id: 7, base, head, tree });
    return { outcome: result.outcome, writes: github.advances().length };
  }

  // All 256 combinations of the 8 switches: only bitmask 0 lands directly; 1..255 hand over with 0 writes.
  const queue = Array.from({ length: 256 }, (_, mask) => mask).values();
  const mismatches: unknown[] = [];
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (const mask of queue) {
        const enabled = CLASSIC_SWITCHES.filter((_, bit) => ((mask >> bit) & 1) === 1);
        const got = await runClassic(classicRule(...enabled));
        const expected =
          mask === 0 ? { outcome: 'merged', writes: 1 } : { outcome: 'verified', writes: 0 };
        if (got.outcome !== expected.outcome || got.writes !== expected.writes)
          mismatches.push({ mask, enabled, got, expected });
      }
    }),
  );
  assert.deepEqual(mismatches, []);

  // Inactive refinements (approval count, code-owner reviews, status check contexts) do not block when
  // their controlling requirement is off; flipping the controlling flag on produces Hand-over.
  const inactiveRefinements = {
    ...classicRule(),
    requiredApprovingReviewCount: 2,
    requiresCodeOwnerReviews: true,
    requiredStatusCheckContexts: ['ci'],
  };
  assert.deepEqual(await runClassic(inactiveRefinements), { outcome: 'merged', writes: 1 });
  assert.deepEqual(await runClassic({ ...inactiveRefinements, requiresApprovingReviews: true }), {
    outcome: 'verified',
    writes: 0,
  });
  assert.deepEqual(await runClassic({ ...inactiveRefinements, requiresStatusChecks: true }), {
    outcome: 'verified',
    writes: 0,
  });
});

test('row 04 & row 06: duplicated landing JSON fields refuse invalid_record; 1-of-2 rules hands over; equal/behind head stays non_fast_forward', async (t) => {
  const { local, commit, git: runGit, base } = records(t);
  const head = commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, [base]);
  const tree = runGit(['rev-parse', `${head}^{tree}`]);
  const baseTree = runGit(['rev-parse', `${base}^{tree}`]);

  // Row 04: duplicated JSON key in landing response -> invalid_record, zero writes.
  const dupGithub = platform({
    read: noRead,
    landing: () => {
      const raw = JSON.stringify(landingAnswer(base, head, false)).replace(
        '"mergeCommitAllowed":true',
        '"mergeCommitAllowed":false,"mergeCommitAllowed":true',
      );
      return ok(raw);
    },
    advance: () => ok('{}'),
  });
  await assert.rejects(adapter(dupGithub.runner, local).fastForward!({ id: 7, base, head, tree }), {
    reason: 'invalid_record',
  });
  assert.equal(dupGithub.advances().length, 0);

  // Row 04: 1 listed of 2 counted harmless rules -> verified with unlisted ask, zero writes.
  const truncatedGh = platform({
    read: noRead,
    landing: () => {
      const answer = landingAnswer(base, head, false);
      answer.data.repository.defaultBranchRef.rules = {
        totalCount: 2,
        nodes: [{ type: 'DELETION', parameters: null }],
      };
      return ok(JSON.stringify(answer));
    },
    advance: () => ok('{}'),
  });
  const truncated = await adapter(truncatedGh.runner, local).fastForward!({
    id: 7,
    base,
    head,
    tree,
  });
  assert.equal(truncated.outcome, 'verified');
  if (truncated.outcome === 'verified') assert.deepEqual(truncated.asks, [{ name: 'unlisted' }]);
  assert.equal(truncatedGh.advances().length, 0);

  // Row 06: identical H === B and H behind B under squash-only or all-disabled stay non_fast_forward.
  const behindBase = head;
  const behindHead = base;
  for (const [b, h, tr, label] of [
    [base, base, baseTree, 'identical H === B'],
    [behindBase, behindHead, baseTree, 'H behind B'],
  ] as const) {
    for (const merges of [mergeSettings(true, false, false), mergeSettings(false, false, false)]) {
      const gh = platform({
        read: noRead,
        landing: () => {
          const answer = landingAnswer(b, h, false);
          Object.assign(answer.data.repository, merges);
          return ok(JSON.stringify(answer));
        },
        advance: () => ok('{}'),
      });
      await assert.rejects(
        adapter(gh.runner, local).fastForward!({ id: 7, base: b, head: h, tree: tr }),
        {
          reason: 'non_fast_forward',
        },
        label,
      );
      assert.equal(gh.advances().length, 0);
    }
  }
});

test('row 07 & row 08: merge settings flipping at final read in both directions; confirmation sees rule/hidden/malformed -> update_unconfirmed', async (t) => {
  // Row 07: 2-commit branch where mergeCommitAllowed flips at final read (onLanding) in both directions.
  const at = await setup(t);
  git(at.world.work, ['commit', '--quiet', '--allow-empty', '-m', 'second commit']);
  at.row.head = git(at.world.work, ['rev-parse', 'HEAD']).trim();
  const target = { ...at.target, head: at.row.head };
  const allowAll = mergeSettings(true, true, true);
  const squashOnly = mergeSettings(true, false, false);

  at.remote.merges = allowAll;
  at.onLanding(() => void (at.remote.merges = squashOnly));
  assert.equal(await deliverProject(at.hostFor([at.row]), target), EXIT.passed);
  assert.equal(at.world.last().outcome, 'verified');
  assert.equal(at.service.advances().length, 0);

  at.remote.merges = squashOnly;
  at.onLanding(() => void (at.remote.merges = allowAll));
  assert.equal(await deliverProject(at.hostFor([at.row]), target), EXIT.passed);
  assert.equal(at.world.last().outcome, 'merged');
  assert.equal(at.service.advances().length, 1);

  // Row 08: after write, confirmation sees concrete blocking rule, hidden classic protection, or malformed body -> update_unconfirmed.
  const { local, commit, git: runGit, base } = records(t);
  const head = commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, [base]);
  const tree = runGit(['rev-parse', `${head}^{tree}`]);
  for (const kind of ['blocking rule', 'hidden protection', 'malformed'] as const) {
    let reads = 0;
    const gh = platform({
      read: noRead,
      landing: () => {
        reads++;
        const answer = landingAnswer(base, head, reads > 1);
        if (reads > 1) {
          if (kind === 'blocking rule')
            Object.assign(answer.data.repository.defaultBranchRef, branchRules(['PULL_REQUEST']));
          else if (kind === 'hidden protection')
            Object.assign(answer.data.repository.defaultBranchRef, {
              branchProtectionRule: null,
              refUpdateRule: { __typename: 'RefUpdateRule' },
            });
          else
            answer.data.repository.defaultBranchRef.rules =
              null as unknown as typeof answer.data.repository.defaultBranchRef.rules;
        }
        return ok(JSON.stringify(answer));
      },
      advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
    });
    await assert.rejects(
      adapter(gh.runner, local).fastForward!({ id: 7, base, head, tree }),
      {
        reason: 'update_unconfirmed',
      },
      kind,
    );
    assert.equal(gh.advances().length, 1, kind);
  }
});

test('row 09 & row 10: closed PR and wrong number under protected rules; settings-only refusal matrix; plain gate refuses diverged protected branch', async (t) => {
  const { local, commit, git: runGit, base, head: topic } = records(t);
  const one = commit({ 'a.txt': 'a2\n', 'b.txt': 'b2\n' }, [base]);
  const two = commit({ 'a.txt': 'a3\n', 'b.txt': 'b2\n' }, [one]);
  const tree = runGit(['rev-parse', `${two}^{tree}`]);

  const askMutation = async (
    mode: 'protected' | 'settings-only',
    mutate: (answer: ReturnType<typeof landingAnswer>) => void,
    checkedTree = tree,
  ) => {
    const gh = platform({
      read: noRead,
      landing: () => {
        const answer = landingAnswer(base, two, false);
        if (mode === 'protected')
          Object.assign(answer.data.repository.defaultBranchRef, branchRules(['PULL_REQUEST']));
        else Object.assign(answer.data.repository, mergeSettings(true, false, false));
        mutate(answer);
        return ok(JSON.stringify(answer));
      },
      advance: () => ok('{}'),
    });
    let reason: string | null = null;
    try {
      const res = await adapter(gh.runner, local).fastForward!({
        id: 7,
        base,
        head: two,
        tree: checkedTree,
      });
      reason = res.outcome;
    } catch (error) {
      reason = String((error as { reason?: unknown }).reason);
    }
    assert.equal(gh.advances().length, 0);
    return reason;
  };

  for (const mode of ['protected', 'settings-only'] as const) {
    assert.equal(await askMutation(mode, () => {}), 'verified', mode);
    assert.equal(
      await askMutation(mode, (a) => void (a.data.repository.pullRequest.state = 'CLOSED')),
      'wrong_state',
      `${mode} closed`,
    );
    assert.equal(
      await askMutation(mode, (a) => void (a.data.repository.pullRequest.isDraft = true)),
      'wrong_state',
      `${mode} draft`,
    );
    assert.equal(
      await askMutation(mode, (a) => void (a.data.repository.pullRequest.number = 8)),
      'wrong_target',
      `${mode} number`,
    );
    assert.equal(
      await askMutation(mode, (a) => void (a.data.repository.pullRequest.isCrossRepository = true)),
      'wrong_target',
      `${mode} cross-repo`,
    );
    assert.equal(
      await askMutation(mode, (a) => void (a.data.repository.pullRequest.headRefOid = topic)),
      'head_mismatch',
      `${mode} head`,
    );
    assert.equal(
      await askMutation(mode, (a) => void (a.data.repository.defaultBranchRef.target.oid = topic)),
      'stale_base',
      `${mode} tip`,
    );
    assert.equal(
      await askMutation(mode, () => {}, 'a'.repeat(40)),
      'tree_mismatch',
      `${mode} tree`,
    );
  }

  // Row 10: plain gate on a diverged branch under protected rules still refuses non_fast_forward.
  const diverged = await setup(t, 'pass', 'main');
  diverged.remote.rules = pullRule('SQUASH');
  diverged.row.base = diverged.world.commitOn(
    diverged.row.base,
    { 'unrelated.txt': 'moved\n' },
    'move main',
  );
  git(diverged.world.work, ['checkout', '--quiet', diverged.row.branch]);
  const exit = await run(
    [
      'gate',
      '--repository',
      diverged.world.work,
      '--repository-name',
      NAME,
      '--pull-request',
      '7',
      '--vcs',
      'github',
      '--gh',
      diverged.target.gh,
      '--git',
      diverged.target.repo.git,
    ],
    diverged.hostFor([diverged.row]),
  );
  assert.notEqual(exit, EXIT.passed);
  assert.notEqual(diverged.world.last().outcome, 'verified');
  assert.equal(diverged.service.advances().length, 0);
});
