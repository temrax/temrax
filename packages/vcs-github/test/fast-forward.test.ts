// The independent oracle is Git's checked ref update. Even an intervening commit
// already in the verified history must stop a write that names the old base.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADVANCE_MUTATION, LANDING_QUERY, MERGE_LANDING_QUERY } from '../src/answers.ts';
import { selectionMismatch } from './support/graphql-shape.ts';
import { adapter, branchRules, landingAnswer, ok, platform, records } from './support/world.ts';

for (const race of [false, true]) {
  test(`the update of main ${race ? 'refuses an intervening fast-forward' : 'lands the checked two-commit head'}`, async (t) => {
    const { local, git, commit, base } = records(t);
    const middle = commit({ 'a.txt': 'middle' }, [base]);
    const head = commit({ 'a.txt': 'new' }, [middle]);
    const tree = git(['rev-parse', head + '^{tree}']);
    const main = 'refs/heads/main';
    git(['update-ref', main, base]);
    const tip = () => git(['rev-parse', main]);
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      landing: () => {
        const answer = landingAnswer(base, head, tip() === head);
        answer.data.repository.defaultBranchRef.target.oid = tip();
        const document = JSON.stringify(answer);
        assert.equal(selectionMismatch(LANDING_QUERY, document), null);
        return ok(document);
      },
      advance: ({ repository, ref, base: before, head: after, query }) => {
        assert.equal(repository, 'R_example');
        assert.equal(ref, main);
        assert.equal(before, base);
        assert.equal(after, head);
        assert.equal(query, ADVANCE_MUTATION);
        assert.match(
          query!,
          /updateRefs\(input: \{ repositoryId: \$repository, refUpdates: \[\{ name: \$ref, beforeOid: \$base, afterOid: \$head, force: false \}\]/u,
        );
        if (race) {
          git(['update-ref', main, middle, base]);
          assert.throws(() => git(['update-ref', main, after, before]));
          return { exit: 1, stdout: '{}' };
        }
        git(['update-ref', main, after, before]);
        return ok('{"data":{"updateRefs":{"clientMutationId":null}}}');
      },
    });
    const request = { id: 7, base, head, tree };
    const landing = adapter(github.runner, local).fastForward!(request);
    if (race) await assert.rejects(landing, { reason: 'update_unconfirmed' });
    else
      assert.deepEqual(await landing, {
        outcome: 'merged',
        pull: { version: 1, id: 7, state: 'merged', base, head },
      });
    assert.equal(tip(), race ? middle : head);
    assert.equal(github.advances().length, 1);
    assert.equal(github.enqueues().length, 0);
  });
}

// A live indirect merge exposed main at the checked head before GitHub closed the PR.
// Count writes independently of the adapter and give it the observed states in order.
for (const transition of [
  'merged',
  'open',
  'new head',
  'other repository',
  'protected',
  'other settings',
  'lost ack',
  'clear refusal',
  'lost reads',
]) {
  test(`a fast-forward with delayed PR state: ${transition}`, async (t) => {
    const { local, git, fork: base, head: one } = records(t);
    // Settings that allow only a squash take one commit as it is, and not two.
    const head =
      transition === 'other settings'
        ? git(['commit-tree', `${one}^{tree}`, '-p', one, '-m', 'fixture'])
        : one;
    const tree = git(['rev-parse', head + '^{tree}']);
    let writes = 0;
    let observations = 0;
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      advance: () => {
        writes++;
        if (transition === 'lost ack') return { exit: null, stdout: '' };
        if (transition === 'clear refusal')
          return {
            exit: 1,
            stdout:
              '{"data":{"updateRefs":null},"errors":[{"type":"UNPROCESSABLE","message":"Update is not a fast forward"}]}',
          };
        return ok('{"data":{"updateRefs":{"clientMutationId":null}}}');
      },
      landing: () => {
        if (!writes) return ok(JSON.stringify(landingAnswer(base, head)));
        observations++;
        if (transition === 'lost reads' && observations < 3)
          return { exit: observations === 1 ? null : 1, stdout: '' };
        const answer = landingAnswer(base, head, observations > 2 && transition !== 'open');
        const repo = answer.data.repository;
        repo.defaultBranchRef.target.oid = head;
        if (observations === 2) {
          if (transition === 'new head') repo.pullRequest.headRefOid = base;
          if (transition === 'other repository') repo.id = 'R_other';
          if (transition === 'protected') repo.defaultBranchRef.rules.totalCount = 1;
          if (transition === 'other settings')
            Object.assign(repo, { mergeCommitAllowed: false, rebaseMergeAllowed: false });
        }
        return ok(JSON.stringify(answer));
      },
    });
    const waits: number[] = [];
    const pause = async (wait: number) => waits.push(wait);
    const vcs = adapter(github.runner, local, undefined, { pause });
    const step = vcs.fastForward!({ id: 7, base, head, tree });
    if (transition === 'merged' || transition === 'lost reads' || transition === 'lost ack') {
      assert.equal((await step).outcome, 'merged');
      assert.equal(observations, 3);
    } else {
      await assert.rejects(step, { reason: 'update_unconfirmed' });
      if (transition === 'clear refusal') assert.equal(observations, 0);
      else assert.equal(observations, transition === 'open' ? 6 : 2);
      if (transition === 'open') assert.deepEqual(waits, [500, 1000, 1500, 3000, 4000]);
    }
    assert.equal(writes, 1);
    assert.equal(github.enqueues().length, 0);
  });
}

function landingFixture(world: ReturnType<typeof records>, diverged: boolean) {
  const { git, head, merged, fork } = world;
  const base = diverged ? world.base : fork;
  const tree = diverged ? merged : git(['rev-parse', head + '^{tree}']);
  const target = diverged
    ? git(['commit-tree', tree, '-p', base, '-p', head, '-m', 'Server merge'])
    : head;
  const answer = (after = false) => {
    const reply = landingAnswer(base, head, after);
    const repo = reply.data.repository;
    if (after) {
      repo.defaultBranchRef.target.oid = target;
      repo.pullRequest.mergeCommit = { oid: target };
    } else if (diverged) {
      Object.assign(repo.pullRequest, {
        potentialMergeCommit: {
          oid: target,
          tree: { oid: tree },
          parents: { totalCount: 2, nodes: [{ oid: base }, { oid: head }] },
        },
      });
    }
    return reply;
  };
  return { request: { id: 7, base, head, tree }, answer };
}

for (const diverged of [false, true]) {
  const kind = diverged ? 'server merge' : 'fast-forward';
  test(
    kind + ' refuses a stale decision, another target or an uncertain protection read',
    async (t) => {
      const world = records(t);
      const { local, git, clash } = world;
      const fixture = landingFixture(world, diverged);
      const { request } = fixture;
      const answer = fixture.answer();
      const repo = answer.data.repository;
      const github = platform({
        read: () => assert.fail('unexpected queue read'),
        landing: () => ok(JSON.stringify(answer)),
      });
      const forward = adapter(github.runner, local).fastForward!;
      if (!diverged) {
        await assert.rejects(
          forward({ ...request, tree: git(['rev-parse', world.base + '^{tree}']) }),
          {
            reason: 'tree_mismatch',
          },
        );
        await assert.rejects(forward({ ...request, base: world.base }), {
          reason: 'non_fast_forward',
        });
      }
      assert.equal(github.calls.length, 0);
      for (const [target, field, value, reason] of [
        [repo.pullRequest, 'number', 9, 'wrong_target'],
        [repo.pullRequest, 'headRefOid', clash, 'head_mismatch'],
        [repo.pullRequest, 'baseRefOid', clash, 'stale_base'],
        [repo.pullRequest, 'state', 'CLOSED', 'wrong_state'],
        [repo.pullRequest, 'isDraft', true, 'wrong_state'],
        [repo.pullRequest, 'isMergeQueueEnabled', true, 'queue_required'],
        [repo.pullRequest, 'isCrossRepository', true, 'wrong_target'],
        [repo.pullRequest, 'baseRefName', 'other', 'wrong_target'],
        [repo.defaultBranchRef, 'name', 'other', 'wrong_target'],
        [repo.defaultBranchRef, 'branchProtectionRule', { id: 'rule' }, 'invalid_record'],
        [repo.defaultBranchRef, 'rules', null, 'invalid_record'],
        [repo.defaultBranchRef.target, 'oid', clash, 'stale_base'],
        [answer, 'errors', [{ type: 'FORBIDDEN' }], 'invalid_record'],
      ] as const) {
        const original = Object.getOwnPropertyDescriptor(target, field);
        Object.assign(target, { [field]: value });
        await assert.rejects(forward(request), { reason }, field);
        if (original) Object.defineProperty(target, field, original);
        else Reflect.deleteProperty(target, field);
      }
      // A rule leaves the landing to GitHub. What was refused above is refused before that.
      // So do a protection that this account cannot read and a rule that GitHub counts and does not list.
      for (const [rules, name] of [
        [{ refUpdateRule: { __typename: 'RefUpdateRule' } }, 'hidden'],
        [{ rules: { totalCount: 1, nodes: [] } }, 'unlisted'],
        [branchRules(['PULL_REQUEST']), 'pull_request'],
      ] as const) {
        Object.assign(repo.defaultBranchRef, branchRules(), rules);
        assert.deepEqual(await forward(request), {
          outcome: 'verified',
          pull: { version: 1, id: 7, base: request.base, head: request.head, state: 'ready' },
          target: 'main',
          methods: ['squash', 'merge', 'rebase'],
          asks: [{ name }],
          shape: { commits: 1, hasMerge: diverged },
        });
      }
      repo.pullRequest.headRefOid = clash;
      await assert.rejects(forward(request), { reason: 'head_mismatch' });
      repo.pullRequest.headRefOid = request.head;
      Object.assign(repo.defaultBranchRef, branchRules());
      // A delivery bound to another name finds a valid answer that is not its own.
      await assert.rejects(
        adapter(github.runner, local, undefined, { target: 'other' }).fastForward!(request),
        { reason: 'wrong_target' },
      );
      assert.equal(github.advances().length, 0);
    },
  );

  test(kind + ' needs confirmation after a single mutation', async (t) => {
    const world = records(t);
    const { local } = world;
    const { request, answer: reply } = landingFixture(world, diverged);
    const { base } = request;
    for (const field of [
      'repository',
      'state',
      'commit',
      'head',
      'tip',
      'rejected',
      'ambiguous',
      'lost response',
      'lost response unmerged',
      'empty object',
      'lost read',
      'lost reads',
      'still open',
    ]) {
      let observed = 0;
      const confirms =
        field === 'lost read' || field === 'lost response' || field === 'empty object';
      const github = platform({
        read: () => assert.fail('unexpected queue read'),
        landing: (n) => {
          if (n === 2 && field === 'lost read') return { exit: null, stdout: '' };
          if (n > 1 && field === 'lost reads') return { exit: null, stdout: '' };
          const answer = reply(n > 1);
          if (n > 1) {
            observed++;
            const repo = answer.data.repository;
            if (field === 'still open') {
              repo.pullRequest.state = 'OPEN';
              repo.pullRequest.mergeCommit = null;
            }
            if (field === 'repository') repo.id = 'R_other';
            if (field === 'state') repo.pullRequest.state = 'OPEN';
            if (field === 'commit') repo.pullRequest.mergeCommit!.oid = base;
            if (field === 'head') repo.pullRequest.headRefOid = base;
            if (field === 'tip' || field === 'lost response unmerged')
              repo.defaultBranchRef.target.oid = base;
          }
          return ok(JSON.stringify(answer));
        },
        advance: () =>
          field === 'lost response' || field === 'lost response unmerged'
            ? { exit: null, stdout: '' }
            : field === 'empty object'
              ? { exit: 1, stdout: '{}' }
              : field === 'rejected'
                ? {
                    exit: 1,
                    stdout:
                      '{"data":{"updateRefs":null},"errors":[{"type":"UNPROCESSABLE","message":"Update is not a fast forward"}]}',
                  }
                : field === 'ambiguous'
                  ? ok('{"data":{"updateRefs":null}}')
                  : ok('{"data":{"updateRefs":{"clientMutationId":null}}}'),
      });
      if (confirms) {
        const result = await adapter(github.runner, local).fastForward!(request);
        assert.equal(result.outcome, 'merged', field);
        assert.equal(observed, 1, field);
      } else {
        await assert.rejects(
          adapter(github.runner, local).fastForward!(request),
          { name: 'AdapterRefusal', reason: 'update_unconfirmed' },
          field,
        );
        if (field === 'still open') assert.equal(observed, 6);
        if (field === 'rejected' || field === 'ambiguous') assert.equal(observed, 0);
      }
      assert.equal(github.advances().length, 1);
    }
  });
}

test('a diverged branch lands only the exact two-parent commit, with a conditional update', async (t) => {
  const { git, local, base, head, merged, clash } = records(t);
  const main = 'refs/heads/main';
  const commit = git(['commit-tree', merged, '-p', base, '-p', head, '-m', 'server merge']);
  const request = { id: 7, base, head, tree: merged };
  const proof = {
    oid: commit,
    tree: { oid: git(['rev-parse', commit + '^{tree}']) },
    parents: {
      totalCount: 2,
      nodes: git(['show', '-s', '--format=%P', commit])
        .split(' ')
        .map((oid) => ({ oid })),
    },
  };
  for (const fault of [
    'none',
    'no proof',
    'reversed',
    'moved head',
    'third parent',
    'one parent',
    'foreign base',
    'queue',
    'protected',
    'head advanced',
    'lost reply',
    'lost confirmation',
    'wrong tree',
    'stale base',
    'race',
    'wrong tip',
    'wrong merge',
  ] as const) {
    git(['update-ref', main, base]);
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      landing: (n) => {
        const answer = landingAnswer(base, head, n > 1);
        const { defaultBranchRef, pullRequest } = answer.data.repository;
        if (n === 1) {
          const candidate = structuredClone(proof);
          if (fault === 'reversed') candidate.parents.nodes.reverse();
          if (fault === 'third parent') candidate.parents.totalCount = 3;
          if (fault === 'one parent') {
            candidate.parents.totalCount = 1;
            candidate.parents.nodes.pop();
          }
          if (fault === 'foreign base') candidate.parents.nodes[0]!.oid = clash;
          if (fault === 'queue') pullRequest.isMergeQueueEnabled = true;
          if (fault === 'protected') Object.assign(defaultBranchRef, branchRules(['UPDATE']));
          if (fault === 'head advanced') pullRequest.headRefOid = clash;
          if (fault === 'moved head') candidate.parents.nodes[1]!.oid = clash;
          if (fault === 'wrong tree') candidate.tree.oid = git(['rev-parse', head + '^{tree}']);
          if (fault === 'stale base') defaultBranchRef.target.oid = clash;
          Object.assign(pullRequest, {
            potentialMergeCommit: fault === 'no proof' ? null : candidate,
          });
          assert.equal(selectionMismatch(MERGE_LANDING_QUERY, JSON.stringify(answer)), null);
        } else {
          if (fault === 'lost confirmation') return { exit: 1, stdout: '' };
          defaultBranchRef.target.oid = fault === 'wrong tip' ? head : git(['rev-parse', main]);
          pullRequest.mergeCommit = { oid: fault === 'wrong merge' ? head : commit };
        }
        return ok(JSON.stringify(answer));
      },
      advance: (variables) => {
        assert.equal(variables.base, base);
        assert.equal(variables.head, commit);
        if (fault === 'race') {
          git(['update-ref', main, clash, base]);
          assert.throws(() => git(['update-ref', main, commit, base]));
          return { exit: 1, stdout: '{}' };
        }
        git(['update-ref', main, commit, base]);
        if (fault === 'lost reply') return { exit: 1, stdout: '' };
        return ok('{"data":{"updateRefs":{"clientMutationId":null}}}');
      },
    });
    const answer = adapter(github.runner, local).fastForward!(request);
    const attempted = [
      'none',
      'race',
      'wrong tip',
      'wrong merge',
      'lost reply',
      'lost confirmation',
    ].includes(fault);
    if (fault === 'none' || fault === 'lost reply') {
      const result = await answer;
      assert.equal(result.outcome, 'merged');
      assert.equal(result.pull.head, head);
    } else if (fault === 'protected') assert.equal((await answer).outcome, 'verified');
    else if (attempted) await assert.rejects(answer, { reason: 'update_unconfirmed' });
    else {
      const reasons = {
        'no proof': 'invalid_record',
        reversed: 'stale_base',
        'foreign base': 'stale_base',
        'moved head': 'head_mismatch',
        'third parent': 'invalid_record',
        'one parent': 'invalid_record',
        'wrong tree': 'tree_mismatch',
        'stale base': 'stale_base',
        queue: 'queue_required',
        'head advanced': 'head_mismatch',
      };
      assert.ok(Object.hasOwn(reasons, fault));
      await assert.rejects(answer, { reason: reasons[fault as keyof typeof reasons] }, fault);
    }
    assert.equal(github.advances().length, attempted ? 1 : 0, fault);
    assert.equal(
      git(['rev-parse', main]),
      fault === 'race' ? clash : attempted ? commit : base,
      fault,
    );
  }
});

test('lost and landed', async (t) => {
  const { local, git, fork: base, head } = records(t);
  const tree = git(['rev-parse', head + '^{tree}']);
  const lostAnswers = [
    { label: '502 empty', reply: { exit: 1, stdout: '' } },
    { label: '502 html', reply: { exit: 1, stdout: '<html>502 Bad Gateway</html>' } },
    { label: '502 json', reply: { exit: 1, stdout: '{"message":"Bad Gateway"}' } },
    { label: 'dropped connection', reply: { exit: null, stdout: '' } },
  ] as const;
  for (const { label, reply } of lostAnswers) {
    let observations = 0;
    const waits: number[] = [];
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      advance: () => reply,
      landing: (n) => {
        if (n === 1) return ok(JSON.stringify(landingAnswer(base, head)));
        observations++;
        if (observations === 1) return { exit: 1, stdout: '' };
        const answer = landingAnswer(base, head, observations >= 3);
        answer.data.repository.defaultBranchRef.target.oid = head;
        return ok(JSON.stringify(answer));
      },
    });
    const vcs = adapter(github.runner, local, undefined, {
      pause: async (wait) => {
        waits.push(wait);
      },
    });
    const result = await vcs.fastForward!({ id: 7, base, head, tree });
    assert.deepEqual(
      result,
      { outcome: 'merged', pull: { version: 1, id: 7, state: 'merged', base, head } },
      label,
    );
    assert.equal(github.advances().length, 1, label);
    assert.equal(observations, 3, label);
    assert.deepEqual(waits, [500, 1000], label);
  }
});

test('lost and not landed', async (t) => {
  const { local, git, fork: base, head, clash } = records(t);
  const tree = git(['rev-parse', head + '^{tree}']);
  const cases = [
    { label: '502 tip unchanged', reply: { exit: 1, stdout: '' }, tip: base },
    {
      label: '502 json tip unchanged',
      reply: { exit: 1, stdout: '{"message":"Bad Gateway"}' },
      tip: base,
    },
    { label: 'dropped tip unchanged', reply: { exit: null, stdout: '' }, tip: base },
    { label: '502 competing commit', reply: { exit: 1, stdout: '' }, tip: clash },
  ] as const;
  for (const { label, reply, tip } of cases) {
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      advance: () => reply,
      landing: (n) => {
        if (n === 1) return ok(JSON.stringify(landingAnswer(base, head)));
        const answer = landingAnswer(base, head, false);
        answer.data.repository.defaultBranchRef.target.oid = tip;
        return ok(JSON.stringify(answer));
      },
    });
    const vcs = adapter(github.runner, local, undefined, { pause: async () => {} });
    await assert.rejects(
      vcs.fastForward!({ id: 7, base, head, tree }),
      { name: 'AdapterRefusal', reason: 'update_unconfirmed' },
      label,
    );
    assert.equal(github.advances().length, 1, label);
  }

  // Clear GraphQL refusals and exit-0 replies without an accepted updateRefs (including empty,
  // non-JSON HTML, `{}` and null updateRefs) stay update_unconfirmed with zero confirmation reads
  // even when the branch already matches.
  for (const [label, exit, body] of [
    [
      'exit 1 errors with null updateRefs',
      1,
      '{"data":{"updateRefs":null},"errors":[{"type":"UNPROCESSABLE","message":"Ref update failed"}]}',
    ],
    [
      'exit 0 errors with null updateRefs',
      0,
      '{"data":{"updateRefs":null},"errors":[{"type":"UNPROCESSABLE","message":"Ref update failed"}]}',
    ],
    [
      'exit 1 errors only without data',
      1,
      '{"errors":[{"type":"FORBIDDEN","message":"Ref update denied"}]}',
    ],
    ['exit 0 empty body', 0, ''],
    ['exit 0 non-JSON html', 0, '<html>200 OK</html>'],
    ['exit 0 empty object', 0, '{}'],
    ['exit 0 null updateRefs without errors', 0, '{"data":{"updateRefs":null}}'],
  ] as const) {
    let refusalReads = 0;
    const refusedGithub = platform({
      read: () => assert.fail('unexpected queue read'),
      advance: () => ({ exit, stdout: body }),
      landing: (n) => {
        if (n === 1) return ok(JSON.stringify(landingAnswer(base, head)));
        refusalReads++;
        const answer = landingAnswer(base, head, true);
        answer.data.repository.defaultBranchRef.target.oid = head;
        return ok(JSON.stringify(answer));
      },
    });
    await assert.rejects(
      adapter(refusedGithub.runner, local, undefined, { pause: async () => {} }).fastForward!({
        id: 7,
        base,
        head,
        tree,
      }),
      { name: 'AdapterRefusal', reason: 'update_unconfirmed' },
      label,
    );
    assert.equal(refusedGithub.advances().length, 1, label);
    assert.equal(refusalReads, 0, label);
  }
});

test('lost and landed on diverged server-merge confirms exact potentialMergeCommit without repeating write', async (t) => {
  const { git, local, base, head, merged } = records(t);
  const commit = git(['commit-tree', merged, '-p', base, '-p', head, '-m', 'server merge']);
  const proof = {
    oid: commit,
    tree: { oid: git(['rev-parse', commit + '^{tree}']) },
    parents: {
      totalCount: 2,
      nodes: git(['show', '-s', '--format=%P', commit])
        .split(' ')
        .map((oid) => ({ oid })),
    },
  };
  let observations = 0;
  const github = platform({
    read: () => assert.fail('unexpected queue read'),
    advance: () => ({ exit: 1, stdout: '<html>502 Bad Gateway</html>' }),
    landing: (n) => {
      const answer = landingAnswer(base, head, observations >= 1);
      if (n === 1) {
        Object.assign(answer.data.repository.pullRequest, { potentialMergeCommit: proof });
        return ok(JSON.stringify(answer));
      }
      observations++;
      answer.data.repository.defaultBranchRef.target.oid = commit;
      if (observations >= 2) answer.data.repository.pullRequest.mergeCommit = { oid: commit };
      return ok(JSON.stringify(answer));
    },
  });
  const vcs = adapter(github.runner, local, undefined, { pause: async () => {} });
  const result = await vcs.fastForward!({ id: 7, base, head, tree: merged });
  assert.deepEqual(result, {
    outcome: 'merged',
    pull: { version: 1, id: 7, state: 'merged', base, head },
  });
  assert.equal(github.advances().length, 1);
  assert.equal(observations, 2);
});

test('a repository renamed or transferred before the landing read refuses wrong_target without a hand-over or write', async (t) => {
  const { local, git, commit, base } = records(t);
  const head = commit({ 'a.txt': 'renamed-check' }, [base]);
  const tree = git(['rev-parse', `${head}^{tree}`]);
  for (const renamed of ['other-owner/example-repo', 'example-owner/renamed-repo']) {
    for (const protectedBranch of [true, false]) {
      const github = platform({
        read: () => assert.fail('unexpected queue read'),
        landing: () => {
          const answer = landingAnswer(base, head, false, 'main', renamed);
          if (protectedBranch)
            Object.assign(answer.data.repository.defaultBranchRef, branchRules(['UPDATE']));
          return ok(JSON.stringify(answer));
        },
        advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
      });
      await assert.rejects(
        adapter(github.runner, local).fastForward!({ id: 7, base, head, tree }),
        { name: 'AdapterRefusal', reason: 'wrong_target' },
        `${renamed} protected=${protectedBranch}`,
      );
      assert.equal(github.advances().length, 0);
    }
  }
  // Missing or malformed nameWithOwner refuses as invalid_record.
  for (const bad of [undefined, '', 'bad name/repo']) {
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      landing: () => {
        const answer = landingAnswer(base, head, false);
        if (bad === undefined)
          delete (answer.data.repository as { nameWithOwner?: string }).nameWithOwner;
        else answer.data.repository.nameWithOwner = bad;
        return ok(JSON.stringify(answer));
      },
    });
    await assert.rejects(
      adapter(github.runner, local).fastForward!({ id: 7, base, head, tree }),
      { name: 'AdapterRefusal', reason: 'invalid_record' },
      String(bad),
    );
  }
  // Valid twin: case-only canonical spelling on the same protected repository still hands over.
  const sameCase = platform({
    read: () => assert.fail('unexpected queue read'),
    landing: () => {
      const answer = landingAnswer(base, head, false, 'main', 'EXAMPLE-OWNER/EXAMPLE-REPO');
      Object.assign(answer.data.repository.defaultBranchRef, branchRules(['UPDATE']));
      return ok(JSON.stringify(answer));
    },
  });
  const result = await adapter(sameCase.runner, local).fastForward!({
    id: 7,
    base,
    head,
    tree,
  });
  assert.equal(result.outcome, 'verified');
  assert.equal(sameCase.advances().length, 0);
});
