import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import test from 'node:test';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import { gitGovernanceStore } from '@temrax/verify';
import { gitPath } from './support/world.ts';
import { run } from '../src/cli.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { decisionText, OUTPUT, priceOf, put, sessionElsewhere } from './support/observe-outcome.ts';
import { SESSION_CANARY } from './support/observed.ts';
import { dataOf } from './support/page.ts';

test('a confirmed direct push appears once with its commit and the cost of the session', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t, {
    origin: 'https://forge.example:8443/team/sub/app.git',
  });
  const { base, head, work, host } = world;
  const state = { defaultBranch: 'main', targetTip: base, branchName: branch, branchTip: head };
  const remote = makeFakeRemote(state);
  const session = sessionElsewhere(
    world.world,
    { '03:00': OUTPUT },
    SESSION_CANARY,
    realpathSync.native(work),
  );
  const now = Date.now();
  put(
    session,
    readFileSync(session, 'utf8')
      .replace('2030-01-02T02:59:40.000Z', new Date(now - 30_000).toISOString())
      .replace('2030-01-02T03:00:00.000Z', new Date(now - 10_000).toISOString()),
  );
  const result = await invoke({
    ...host,
    environment: { ...host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY },
    gitPush: () => remote.runner,
  });
  assert.equal(result.answer.outcome, 'merged', JSON.stringify(result.answer));
  assert.equal(state.targetTip, head);
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'gate-decision');
  const decisions = await store.list();
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0]!.record, {
    schemaVersion: 2,
    kind: 'gate-decision',
    decision: 'merge',
    effectLevel: 'required',
    subject: {
      host: 'forge.example',
      port: '8443',
      path: 'team/sub/app',
      target: 'main',
      base,
      head,
      tree: git(work, ['rev-parse', head + '^{tree}']),
    },
    inputs: { verify: result.answer.green },
  });
  git(work, ['update-ref', 'refs/remotes/origin/main', state.targetTip]);
  assert.equal(await run(['observe'], host), 0);
  const observed = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(observed.deliveries, 1);
  assert.equal(await run(['ui', '--no-open'], host), 0);
  const html = readFileSync(JSON.parse(world.world.lines.at(-1)!).page, 'utf8');
  const page = dataOf(html);
  const deliveries = page.cost!.outcomes.filter((row) => row.state === 'verified');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.id, head);
  assert.equal(deliveries[0]!.pullRequest, null);
  assert.equal(Number(deliveries[0]!.cost.max) / 1e9, priceOf(1));
  assert.ok(html.includes(head.slice(0, 8)));
  // The same commits in a different project are no evidence for that project.
  git(work, ['remote', 'set-url', 'origin', 'https://forge.example:8444/team/sub/app.git']);
  assert.equal(await run(['observe'], host), 0);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).deliveries, 0);
});

test('one history can hold a pull and two direct deliveries, even with an issue number and identical trees', async (t) => {
  const {
    world: { work, host, head, base, world },
  } = await gitHostSetup(t, {
    origin: 'ssh://git@forge.example:2222/team/app.git',
  });
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'gate-decision');
  const tree = git(work, ['rev-parse', head + '^{tree}']);
  const old = decisionText('tests', { repository: 'team/app', pullRequest: 7, base, head, tree });
  await store.add(parseGovernanceRecord(old, 'gate-decision'));
  let parent = head;
  const expected = ['7'];
  for (const subject of ['Direct (#7)', 'Another']) {
    git(work, ['commit', '--allow-empty', '-qm', subject]);
    const commit = git(work, ['rev-parse', 'HEAD']);
    await store.add({
      schemaVersion: 2,
      kind: 'gate-decision',
      decision: 'merge',
      effectLevel: 'required',
      subject: {
        host: 'forge.example',
        port: '2222',
        path: 'team/app',
        target: 'main',
        base: parent,
        head: commit,
        tree,
      },
      inputs: { verify: 'a'.repeat(64) },
    });
    expected.push(commit);
    parent = commit;
  }
  git(work, ['update-ref', 'refs/remotes/origin/main', parent]);
  assert.equal(await run(['observe'], host), 0);
  assert.equal(JSON.parse(world.lines.at(-1)!).deliveries, 3);
  assert.equal(await run(['ui', '--no-open'], host), 0);
  const page = dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
  assert.deepEqual(page.cost!.outcomes.map(({ id }) => id).sort(), expected.sort());
});

test('a newly selected default branch after the push leaves no local landing', async (t) => {
  const {
    world: { host, work, base, head },
    branch,
    invoke,
  } = await gitHostSetup(t);
  const state = {
    defaultBranch: 'main',
    targetTip: base,
    branchName: branch,
    branchTip: head,
    confirmOutcome() {
      return {
        exit: 0,
        stdout: 'ref: refs/heads/stable\tHEAD\n' + head + '\tHEAD\n' + head + '\trefs/heads/main\n',
        stderr: '',
      };
    },
  };
  const remote = makeFakeRemote(state);
  const result = await invoke({ ...host, gitPush: () => remote.runner });
  assert.equal(state.targetTip, head);
  assert.equal(result.answer.refusal, 'update_unconfirmed');
  assert.equal(git(work, ['for-each-ref', 'refs/temrax/decisions']), '');
});

test('a confirmed advance with an unavailable local store warns without asking for another push', async (t) => {
  const {
    world: { host, work, base, head },
    branch,
    invoke,
  } = await gitHostSetup(t);
  git(work, ['update-ref', 'refs/temrax/decisions/occupied', base]);
  const state = { defaultBranch: 'main', targetTip: base, branchName: branch, branchTip: head };
  const remote = makeFakeRemote(state);
  const result = await invoke({ ...host, gitPush: () => remote.runner });
  assert.equal(state.targetTip, head);
  assert.equal(result.answer.outcome, 'merged');
  assert.match(result.answer.message, /could not record.*Do not push again/u);
  assert.equal(remote.pushInvocations.length, 1);
});

test('a refused or unconfirmed direct push never records a landing, even if the tip later matches', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t);
  const { base, head, work, host } = world;
  const state = { defaultBranch: 'main', targetTip: base, branchName: branch, branchTip: head };
  for (const refusal of ['branch_protected', 'stale_base', 'update_unconfirmed']) {
    const remote = makeFakeRemote({
      ...state,
      ...(refusal === 'update_unconfirmed'
        ? { confirmOutcome: () => ({ exit: 0, stdout: base + '\trefs/heads/main\n', stderr: '' }) }
        : {
            pushOutcome: () =>
              refusal === 'branch_protected'
                ? {
                    exit: 1,
                    stdout: '',
                    stderr:
                      'remote: GitLab: You are not allowed to push code to protected branches on this project.\n',
                  }
                : {
                    exit: 1,
                    stdout: '!\t' + head + ':refs/heads/main\t[rejected] (stale info)\n',
                    stderr: '',
                  },
          }),
    });
    const result = await invoke({ ...host, gitPush: () => remote.runner });
    assert.equal(result.answer.refusal, refusal);
    assert.equal(git(work, ['for-each-ref', 'refs/temrax/decisions']), '');
  }
  git(work, ['update-ref', 'refs/remotes/origin/main', head]);
  assert.equal(await run(['observe'], host), 0);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).deliveries, 0);
});
