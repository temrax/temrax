// Who can continue the private conversation of a work command. The result itself is in
// work-route.test.ts.
import assert from 'node:assert/strict';
import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { writer } from '../../router/test/support/work-client.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { removeWorkFixtures, workCommand } from './support/work.ts';

after(removeWorkFixtures);

describe('Work command results and continuation', { concurrency: 2 }, () => {
  test(
    'only the originating tree, branch, delivery and client can continue a private conversation',
    compiledToyOptions(),
    async (t) => {
      const c = workCommand(t);
      const first = c.result(await c.invoke());
      const other = writer(c.f, 'other-client');
      const resume = { '--conversation': first.conversation! };
      const different: Record<string, string>[] = [
        { '--delivery': 'D2' },
        { '--worktree': c.secondTree() },
        { '--codex': other.executable },
        { '--codex-home': other.home },
      ];
      for (const option of different)
        assert.equal((await c.invoke({ ...resume, ...option })).refusal, 'continuation_invalid');
      c.f.git('switch', '-c', 'codex/renamed');
      assert.equal((await c.invoke(resume)).refusal, 'continuation_invalid');
      // Keep even the original branch name and change only the physical tree.
      const tree = join(c.f.root, 'elsewhere');
      c.f.git('worktree', 'add', tree, 'codex/package');
      assert.equal(
        (await c.invoke({ ...resume, '--worktree': tree })).refusal,
        'continuation_invalid',
      );
      c.f.git('-C', tree, 'switch', '--detach');
      assert.equal(c.client.calls().length, 2);
      assert.equal(other.calls().length, 0);
      c.f.git('switch', 'codex/package');
      const next = c.result(await c.invoke(resume));
      assert.notEqual(next.job, first.job);
      assert.equal(next.conversation, first.conversation);
      assert.deepEqual(c.client.calls().at(-1)!.args.slice(-3), [
        'resume',
        first.conversation,
        '-',
      ]);
      const original = c.jobDirectory(first.job);
      const proof = readdirSync(original).find((name) => name.startsWith('conversation-'))!;
      unlinkSync(join(original, proof));
      assert.equal((await c.invoke(resume)).refusal, 'continuation_invalid');
      assert.equal(c.client.calls().length, 4);
    },
  );
});
