// V1.195: `info/grafts` of a repository gives a commit other parents, for every Git that reads it. The
// local adapter merges by the parents that the commits themselves name. Repositories are invented.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './fixture.ts';

test('the local adapter merges what the commits name as a fast-forward and nothing else, whatever a graft file says', async (t) => {
  for (const line of ['none', 'other parent', 'no parent'] as const) {
    const { directory, vcs, pair, request, git, commit } = await fixture(t);
    const other = commit('unrelated');
    const graft = (text: string) => {
      mkdirSync(join(directory, 'info'), { recursive: true });
      writeFileSync(join(directory, 'info', 'grafts'), text);
    };
    const byGit = () => git(['rev-list', '--parents', '-n', '1', pair.head]).trim();
    if (line === 'other parent') {
      graft(`${pair.head} ${other}\n`);
      assert.equal(byGit(), `${pair.head} ${other}`);
    }
    if (line === 'no parent') {
      graft(`${pair.head}\n`);
      assert.equal(byGit(), pair.head);
    }
    // Main stands on a commit that the head does not hold.
    git(['update-ref', 'refs/heads/main', other]);
    await vcs.openDraft({ ...pair, id: 2, base: other });
    await vcs.ready(2);
    await assert.rejects(
      vcs.merge({ ...request, id: 2, base: other }),
      { reason: 'non_fast_forward' },
      line,
    );
    assert.equal(git(['rev-parse', 'refs/heads/main']).trim(), other, line);
    // The twin: the base that the head does name as its parent.
    git(['update-ref', 'refs/heads/main', pair.base]);
    await vcs.openDraft(pair);
    await vcs.ready(1);
    assert.equal((await vcs.merge(request)).outcome, 'merged', line);
    assert.equal(git(['rev-parse', 'refs/heads/main']).trim(), pair.head, line);
  }
});
