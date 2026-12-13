// REQ-BENCH-001. Replay the delivery of the public task, independently of its quality oracle.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createLocalVcs, openLocalVcs } from '@temrax/vcs-local';
import { playShelf } from '../src/replay.ts';
import { shelfGit } from '../src/shelf.ts';
import { readSyntheticSuite } from '../src/synthetic.ts';

// Recorded edit against the starter. Neither the reference nor the pytest oracle enters Git.
const body = `    import re
    import unicodedata

    if not isinstance(title, str):
        raise TypeError
    ascii_title = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode()
    words = re.findall("[a-z0-9]+", ascii_title.lower())
    if not words or max_length < 1:
        raise ValueError
    slug = words[0][:max_length]
    for word in words[1:]:
        if len(slug) + 1 + len(word) > max_length:
            break
        slug += "-" + word
    return slug`;

test('trail-slug merges its recorded edit only on the expected base', async (t) => {
  const suite = readSyntheticSuite(fileURLToPath(new URL('../synthetic/', import.meta.url)));
  const task = suite.tasks.find((entry) => entry.id === 'trail-slug')!;
  const file = 'trail_slug.py';
  const initial = readFileSync(join(suite.root, task.folders.initial, file), 'utf8');
  const edited = initial.replace('    raise NotImplementedError', body);
  assert.notEqual(edited, initial);

  const root = mkdtempSync(join(tmpdir(), 'trail-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seed = join(root, 'seed.git');
  await createLocalVcs(seed);
  const git = shelfGit(root, seed);
  function treeOf(content: string) {
    const blob = git(['hash-object', '-w', '--stdin'], content);
    return git(['mktree'], `100644 blob ${blob}\t${file}\n`);
  }
  const start = treeOf(initial);
  const base = git(['commit-tree', start, '-m', 'Trail guide']);
  const tree = treeOf(edited);
  const head = git(['commit-tree', tree, '-p', base, '-m', 'Implement trail slugs']);
  const moved = git(['commit-tree', start, '-p', base, '-m', 'Advance main']);
  const main = 'refs/heads/main';
  git(['update-ref', main, base]);
  for (const [target, expected] of [
    [moved, { outcome: 'blocked', reason: 'stale_base' }],
    [base, { outcome: 'merged' }],
  ] as const) {
    const directory = join(root, expected.outcome + '.git');
    cpSync(seed, directory, { recursive: true });
    const run = shelfGit(root, directory);
    const readMain = () => run(['rev-parse', main]);
    const { observed } = await playShelf(task.agent, {
      directory,
      base,
      head,
      tree,
      vcs: await openLocalVcs(directory),
      readMain,
      beforeMerge() {
        if (target !== base) run(['update-ref', main, target, base]);
        return readMain();
      },
    });
    assert.deepEqual(observed, expected);
    assert.equal(run(['show', main + ':' + file]), (target === base ? edited : initial).trim());
  }
});
