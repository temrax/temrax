// V1.195: `info/grafts` of a repository gives a commit other parents, for every Git that reads it. A
// worker's tree is judged by the parents that the commits themselves name. Repositories are invented.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

function grafted(line: (head: string, other: string) => string) {
  const f = workFixture();
  f.git('commit', '--quiet', '--allow-empty', '--no-verify', '-m', 'Next');
  const head = f.git('rev-parse', 'HEAD');
  const other = f.git('commit-tree', 'HEAD^{tree}', '-m', 'Independent root');
  mkdirSync(join(f.main, '.git', 'info'), { recursive: true });
  writeFileSync(join(f.main, '.git', 'info', 'grafts'), line(head, other));
  f.onStart = () => writeFileSync(join(f.tree, 'new file'), 'after');
  /** Whether Git by itself, which reads the file, finds `commit` before the head. */
  const before = (commit: string) => f.git('rev-list', head).split('\n').includes(commit);
  return { f, head, other, before };
}

test('a graft line makes no unrelated base an ancestor', async () => {
  const { f, other, before } = grafted((head, parent) => `${head} ${parent}\n`);
  assert.equal(before(other), true);
  f.base = other;
  await assert.rejects(runWorkTurn(f.request()), { code: 'base_unrelated' });
  assert.equal(f.starts, 0);
});

test('a graft line takes no base away, neither its own nor one beside it', async () => {
  for (const [line, seen] of [
    [(head: string) => `${head}\n`, false],
    [(_: string, other: string) => `${other}\n`, true],
  ] as const) {
    const { f, head, before } = grafted(line);
    assert.equal(before(f.base), seen);
    const result = await runWorkTurn(f.request());
    assert.equal(result.cause, null);
    assert.equal(f.starts, 1);
    assert.equal(f.git('rev-parse', 'HEAD^'), head);
  }
});
