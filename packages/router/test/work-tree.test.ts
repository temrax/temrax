import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { readWorkStatus, reapWork } from '../src/work/files.ts';
import { runWorkTurn } from '../src/work/turn.ts';
import { workFixture } from './support/work.ts';

test('one tool commit includes new and deleted files through both hooks', async (t) => {
  const f = workFixture(t);
  f.onStart = () => {
    rmSync(join(f.tree, 'original'));
    writeFileSync(join(f.tree, 'new file'), 'after');
  };
  const result = await runWorkTurn(f.request());
  assert.equal(result.cause, null);
  assert.equal(result.clean, true);
  assert.equal(result.head, f.git('rev-parse', 'HEAD'));
  assert.equal(f.git('rev-parse', 'HEAD^'), f.base);
  assert.equal(f.git('ls-tree', '--name-only', 'HEAD'), 'new file');
  assert.deepEqual(
    readFileSync(join(f.main, '.githooks', 'trace'), 'utf8')
      .trim()
      .split(/\r?\n/u),
    ['pre-commit', 'commit-msg'],
  );
  const next = f.request();
  const empty = await runWorkTurn({
    ...next,
    adapter: {
      ...next.adapter,
      async run() {
        return { conversation: randomUUID(), text: 'owner_needed', usage: null, cause: null };
      },
    },
  });
  assert.equal(empty.head, result.head);
  assert.equal(empty.reportState, 'owner_needed');
});

test('untracked project hooks and a committed change to project trust both refuse before launch', async (t) => {
  const f = workFixture(t);
  mkdirSync(join(f.tree, '.codex'));
  writeFileSync(join(f.tree, '.codex', 'hooks.json'), '{}');
  await assert.rejects(runWorkTurn(f.request()), { code: 'project_files_changed' });
  f.git('add', '.codex');
  f.git('commit', '-m', 'Change project instructions');
  await assert.rejects(runWorkTurn(f.request()), { code: 'project_files_changed' });
  f.git('restore', '--source', f.base, '--staged', '--worktree', '.codex');
  await assert.rejects(runWorkTurn(f.request()), { code: 'project_files_changed' });
  assert.equal(f.starts, 0);
  f.git('restore', '--source', 'HEAD', '--staged', '--worktree', '.codex');
  f.base = f.git('rev-parse', 'HEAD');
  assert.equal((await runWorkTurn(f.request())).cause, null);
  assert.equal(f.starts, 1);
});

for (const change of ['edit', 'delete', 'index only']) {
  test(
    'a tracked mixed-case instruction blocks staging and admission after ' + change,
    async (t) => {
      const f = workFixture(t);
      const name = 'AgEnTs.MD';
      const file = join(f.tree, name);
      writeFileSync(file, 'base');
      f.git('add', name);
      f.git('commit', '-m', 'Set project instructions');
      f.base = f.git('rev-parse', 'HEAD');
      f.onStart = () => {
        writeFileSync(join(f.tree, 'original'), 'kept');
        if (change === 'delete') rmSync(file);
        else writeFileSync(file, 'changed');
        if (change === 'index only') {
          f.git('add', name);
          writeFileSync(file, 'base');
        }
      };
      const result = await runWorkTurn(f.request());
      assert.equal(result.cause, 'project_files_changed');
      assert.equal(result.head, f.base);
      assert.equal(f.git('show', ':original'), 'before');
      assert.equal(f.git('show', ':' + name), change === 'index only' ? 'changed' : 'base');
      await assert.rejects(runWorkTurn(f.request()), { code: 'project_files_changed' });
      assert.equal(f.starts, 1);
      f.git('restore', '--source', f.base, '--staged', '--worktree', name);
      f.onStart = () => {};
      assert.equal((await runWorkTurn(f.request())).cause, null);
      assert.equal(f.git('show', 'HEAD:original'), 'kept');
    },
  );
}

test('ignored project files count, while similar names outside the root layer can commit', async (t) => {
  const f = workFixture(t);
  f.git('config', 'core.ignoreCase', 'true');
  writeFileSync(join(f.tree, '.gitignore'), '.AGENTS/\n');
  mkdirSync(join(f.tree, '.AGENTS'));
  const ignored = join(f.tree, '.AGENTS', 'instructions');
  writeFileSync(ignored, 'ignored');
  await assert.rejects(runWorkTurn(f.request()), { code: 'project_files_changed' });
  assert.equal(f.starts, 0);
  rmSync(ignored);
  f.onStart = () => {
    mkdirSync(join(f.tree, 'nested'));
    writeFileSync(join(f.tree, 'nested', 'AGENTS.md'), 'nested');
    writeFileSync(join(f.tree, 'agents.md.bak'), 'other');
  };
  assert.equal((await runWorkTurn(f.request())).cause, null);
  assert.equal(f.git('show', 'HEAD:nested/AGENTS.md'), 'nested');
  assert.equal(f.git('show', 'HEAD:agents.md.bak'), 'other');
});

test('hook refusal preserves the changed index, the answer and only hook diagnostics', async (t) => {
  const f = workFixture(t);
  const hook = join(f.main, '.githooks', 'pre-commit');
  const original = readFileSync(hook);
  writeFileSync(
    hook,
    '#!/bin/sh\necho private >&2\necho "temrax-hook: blocked: fixture" >&2\nexit 1\n',
  );
  f.onStart = () => writeFileSync(join(f.tree, 'original'), 'repair me');
  const refused = await runWorkTurn(f.request());
  assert.equal(refused.cause, 'commit_refused');
  assert.equal(refused.reportState, 'blocked');
  assert.equal(refused.clean, false);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(f.git('show', ':original'), 'repair me');
  assert.equal(readFileSync(join(f.tree, 'original'), 'utf8'), 'repair me');
  assert.equal(
    readFileSync(join(refused.directory, 'commit-findings'), 'utf8'),
    'temrax-hook: blocked: fixture\n',
  );
  assert.equal(readFileSync(join(refused.directory, 'answer'), 'utf8'), 'finished');
  writeFileSync(hook, original);
  f.onStart = () => writeFileSync(join(f.tree, 'original'), 'repaired');
  const repaired = await runWorkTurn(f.request());
  assert.equal(repaired.cause, null);
  assert.equal(f.git('show', 'HEAD:original'), 'repaired');
});

test('a different branch or disabled hooks at the end prevent staging', async (t) => {
  for (const change of ['branch', 'hooks']) {
    const f = workFixture(t);
    f.onStart = () => {
      if (change === 'branch') f.git('switch', '-c', 'codex/other');
      else renameSync(join(f.main, '.githooks', 'commit-msg'), join(f.main, 'removed'));
      writeFileSync(join(f.tree, 'original'), 'kept');
    };
    const result = await runWorkTurn(f.request());
    assert.equal(result.cause, change === 'branch' ? 'worktree_changed' : 'hooks_invalid');
    assert.equal(f.git('show', ':original'), 'before');
    assert.equal(result.clean, false);
  }
});

test('a throwing commit inspection still observes the advanced head and clean tree', async (t) => {
  const f = workFixture(t);
  f.onStart = () => {
    f.git('commit', '--allow-empty', '-m', 'Concurrent advance');
    renameSync(join(f.main, '.githooks', 'commit-msg'), join(f.main, 'removed'));
  };
  const turn = await runWorkTurn(f.request());
  assert.equal(turn.cause, 'hooks_invalid');
  assert.notEqual(turn.head, f.base);
  assert.equal(turn.head, f.git('rev-parse', 'HEAD'));
  assert.equal(turn.clean, true);
});

test('a preflight exception releases both reservations without a receipt', async (t) => {
  const f = workFixture(t);
  const request = f.request();
  await assert.rejects(
    runWorkTurn({
      ...request,
      adapter: {
        ...request.adapter,
        async run() {
          throw new Error('preflight lookup failed');
        },
      },
    }),
    { code: 'launch_failed' },
  );
  assert.equal(readWorkStatus(f.state, request.job)?.state, 'blocked');
  assert.equal(f.starts, 0);
  assert.equal((await runWorkTurn(f.request())).cause, null);
});

test('an alias has the same lock and a foreign worktree never qualifies', async (t) => {
  const f = workFixture(t);
  const other = workFixture(t);
  await assert.rejects(runWorkTurn({ ...f.request(), worktree: other.tree }), {
    code: 'worktree_invalid',
  });
  const alias = join(f.root, 'alias');
  symlinkSync(f.tree, alias, 'junction');
  f.onStart = async () => {
    await assert.rejects(runWorkTurn({ ...f.request(), worktree: alias }), {
      code: 'worktree_busy',
    });
  };
  await runWorkTurn(f.request());
  assert.equal(f.starts, 1);
});

test('a shadowed wrong hooks path and a missing executable each refuse admission', async (t) => {
  const f = workFixture(t);
  f.git('config', '--add', 'core.hooksPath', f.main);
  f.git('config', '--add', 'core.hooksPath', join(f.main, '.githooks'));
  await assert.rejects(runWorkTurn(f.request()), { code: 'hooks_invalid' });
  f.git('config', '--replace-all', 'core.hooksPath', join(f.main, '.githooks'));
  rmSync(join(f.main, '.githooks', 'pre-commit'));
  await assert.rejects(runWorkTurn(f.request()), { code: 'hooks_invalid' });
  assert.equal(f.starts, 0);
});

test('unconfirmed end retains changes and lock until reap proves this job ended', async (t) => {
  const f = workFixture(t);
  const request = f.request();
  f.onStart = async (input) => {
    writeFileSync(join(f.tree, 'original'), 'halted');
    // Hide the receipt from the turn, leaving a real supervisor proof for a later reap.
    const result = await nativeExecution(join(input.directory, 'client'))({
      executable: process.execPath,
      args: ['-e', ''],
      cwd: f.tree,
      env: request.environment,
      input: '',
      deadline: input.deadline,
    });
    assert.equal(result.confirmedEnd, true);
    assert.equal(reapWork(f.state, f.tree, request.job, request.common), false);
    throw new UnconfirmedEnd();
  };
  const result = await runWorkTurn(request);
  assert.equal(result.cause, 'end_unconfirmed');
  assert.equal(f.git('show', ':original'), 'before');
  assert.equal(readWorkStatus(f.state, request.job)?.state, 'end_unconfirmed');
  assert.equal(reapWork(f.state, f.tree, randomUUID(), request.common), false);
  const state = join(f.root, 'alternate');
  const copy = join(state, 'work', 'v1', 'jobs', request.job);
  mkdirSync(copy, { recursive: true, mode: 0o700 });
  await nativeExecution(join(copy, 'client'))({
    executable: process.execPath,
    args: ['-e', ''],
    cwd: f.tree,
    env: request.environment,
    input: '',
    deadline: request.deadline,
  });
  assert.equal(reapWork(state, f.tree, request.job, request.common), false);
  await assert.rejects(runWorkTurn({ ...f.request(), state }), { code: 'worktree_busy' });
  const other = join(f.root, 'other');
  f.git('worktree', 'add', '-b', 'codex/other', other);
  await assert.rejects(runWorkTurn({ ...f.request(), state, worktree: other }), {
    code: 'work_limit',
  });
  assert.equal(f.starts, 1);
  assert.equal(reapWork(f.state, f.tree, request.job, request.common), true);
  f.onStart = () => {};
  assert.equal((await runWorkTurn({ ...f.request(), worktree: other })).cause, null);
  assert.equal((await runWorkTurn(f.request())).cause, null);
  assert.equal(reapWork(f.state, f.tree, request.job, request.common), false);
});

test('no receipt is no release and a new job cannot borrow Git’s receipt', async (t) => {
  const f = workFixture(t);
  f.onStart = () => {
    throw new UnconfirmedEnd();
  };
  const request = f.request();
  const result = await runWorkTurn(request);
  mkdirSync(join(result.directory, 'client'));
  assert.equal(reapWork(f.state, f.tree, request.job, request.common), false);
  await assert.rejects(runWorkTurn(f.request()), { code: 'worktree_busy' });
});
