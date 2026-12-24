// A worker that adds an instruction root. One case holds every root, so it stands alone here. The
// other cases: work-tree-project-files.test.ts.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Project files in a worker tree', { concurrency: 2 }, () => {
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
});
