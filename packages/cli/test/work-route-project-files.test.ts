import assert from 'node:assert/strict';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { removeWorkFixtures, workCommand } from './support/work.ts';

after(removeWorkFixtures);

describe('Project file changes during a work command', { concurrency: 2 }, () => {
  for (const path of [
    'AGENTS.override.md',
    'agents.override.md',
    '.Codex/hooks.json',
    '.agents/x',
  ]) {
    test(
      'project file blocks staging and the next login: ' + path,
      compiledToyOptions(),
      async (t) => {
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
      },
    );
  }
});
