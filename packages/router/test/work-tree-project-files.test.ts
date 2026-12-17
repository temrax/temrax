import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Project files in a worker tree', { concurrency: 2 }, () => {
  test('untracked project hooks and a committed change to project trust both refuse before launch', async () => {
    const f = workFixture();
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

  test('each additional instruction root stops a writer before staging or a later launch', async () => {
    const f = workFixture();
    for (const name of ['GeMiNi.MD', '.GemiNi', '.agent', '_agents', '_agent']) {
      const path = join(f.tree, name);
      const before = f.starts;
      f.onStart = () => {
        if (name === 'GeMiNi.MD') writeFileSync(path, 'instructions');
        else {
          mkdirSync(path);
          writeFileSync(join(path, 'rules'), 'instructions');
        }
      };
      const turn = await runWorkTurn(f.request());
      assert.equal(turn.cause, 'project_files_changed', name);
      assert.equal(f.git('rev-parse', 'HEAD'), f.base);
      await assert.rejects(runWorkTurn(f.request()), { code: 'project_files_changed' });
      assert.equal(f.starts, before + 1);
      rmSync(path, { recursive: true });
    }
    f.onStart = () => writeFileSync(join(f.tree, 'original'), 'allowed');
    assert.equal((await runWorkTurn(f.request())).cause, null);
    assert.equal(f.git('show', 'HEAD:original'), 'allowed');
  });

  for (const change of ['edit', 'delete', 'index only']) {
    test(
      'a tracked mixed-case instruction blocks staging and admission after ' + change,
      async () => {
        const f = workFixture();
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

  test('ignored project files count, while similar names outside the root layer can commit', async () => {
    const f = workFixture();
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
});
