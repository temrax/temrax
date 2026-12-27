// Untracked, committed and ignored project files in a worker tree. A new instruction root during a
// turn is in work-tree-instruction-roots.test.ts, a changed tracked instruction in
// work-tree-instruction-changes.test.ts.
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
