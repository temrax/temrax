// A worker that changes a tracked instruction. The other cases: work-tree-project-files.test.ts.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Project files in a worker tree', { concurrency: 2 }, () => {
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
});
