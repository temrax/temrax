// Work commands that end blocked and what they keep for a repair. The green result is in
// work-route.test.ts.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { removeWorkFixtures, workCommand } from './support/work.ts';

after(removeWorkFixtures);

describe('Work command results and continuation', { concurrency: 2 }, () => {
  test(
    'hook refusal leaves the staged change and diagnostics for a repair',
    compiledToyOptions(),
    async (t) => {
      const c = workCommand(t);
      const { f } = c;
      const hook = join(f.main, '.githooks', 'pre-commit');
      const original = readFileSync(hook);
      writeFileSync(hook, '#!/bin/sh\necho "temrax-hook: blocked: example" >&2\nexit 1\n');
      const summary = await c.invoke();
      const result = c.result(summary);
      assert.equal(summary.cause, 'commit_refused');
      assert.equal(summary.exit, 2);
      assert.equal(result.reportState, 'blocked');
      assert.equal(result.binding.head, f.base);
      assert.equal(result.worktreeClean, false);
      assert.equal(result.attempts[0]!.outcome, 'completed');
      assert.equal(f.git('show', ':original'), 'changed');
      assert.equal(
        readFileSync(join(c.jobDirectory(summary.job), 'commit-findings'), 'utf8'),
        'temrax-hook: blocked: example\n',
      );
      writeFileSync(hook, original);
      const repair = c.result(await c.invoke({ '--conversation': result.conversation! }));
      assert.equal(repair.status, 'finished');
      assert.equal(repair.conversation, result.conversation);
    },
  );

  test(
    'invalid conversation blocks without losing usage or committing',
    compiledToyOptions(),
    async (t) => {
      const c = workCommand(t);
      const summary = await c.invoke({}, 'bad thread');
      const saved = c.result(summary);
      assert.equal(summary.exit, 2);
      assert.equal(summary.cause, 'invalid_response');
      assert.equal(saved.status, 'blocked');
      assert.equal(saved.conversation, null);
      assert.deepEqual(saved.attempts[0]!.usage, { inputTokens: 101, outputTokens: 23 });
      assert.equal(saved.binding.head, c.f.base);
      assert.equal(saved.worktreeClean, false);
    },
  );
});
