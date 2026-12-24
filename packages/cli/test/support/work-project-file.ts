// The case of work-route-project-files.test.ts and work-route-instruction-files.test.ts.
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { workCommand } from './work.ts';

/** A worker that adds the project file `path` commits nothing, and the next login refuses. */
export const projectFileBlocks = (path: string) => async (t: TestContext) => {
  const c = workCommand(t);
  const { f } = c;
  const blocked = c.result(await c.invoke({}, path));
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.cause, 'project_files_changed');
  assert.equal(blocked.binding.head, f.base);
  assert.equal(f.git('rev-parse', 'HEAD'), f.base);
  assert.equal(f.git('diff', '--cached', '--name-only'), '');
  assert.equal(readFileSync(join(f.tree, path), 'utf8'), 'added');
  assert.equal(readFileSync(join(f.tree, 'original'), 'utf8'), 'changed');
  const resume = { '--conversation': blocked.conversation! };
  assert.equal((await c.invoke(resume)).refusal, 'project_files_changed');
  assert.equal(c.client.calls().length, 2);

  unlinkSync(join(f.tree, path));
  const repaired = c.result(await c.invoke(resume));
  assert.equal(repaired.status, 'finished');
  assert.equal(f.git('rev-parse', 'HEAD^'), f.base);
  assert.equal(f.git('diff', '--name-only', f.base, 'HEAD'), 'original');
  assert.equal(c.client.calls().length, 4);
};
