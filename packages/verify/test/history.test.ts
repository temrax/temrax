import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkStoreTips, readStoreTips, readStoreTipsWithFormat } from '../src/index.ts';
import { canonicalText } from '../src/canonical.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { countGitStarts } from './support/git-starts.ts';
import { historyArtifact } from './support/history.ts';
import { toyRepository } from './support/world.ts';

test('only the record tips bound to this repository and digest are read', () => {
  const tips = [{ ref: 'refs/temrax/contracts', commit: '8'.repeat(40) }];
  const { manifest, files } = historyArtifact({ tips });
  assert.deepEqual(readStoreTips(manifest, files), tips);
  assert.throws(() => readStoreTips(manifest, new Map()));
  const extra = new Map(files);
  extra.set('b'.repeat(64), new Uint8Array());
  assert.throws(() => readStoreTips(manifest, extra));
  const wrong = historyArtifact({ tips, manifest: { repository: 'other-owner/other-name' } });
  assert.throws(() => readStoreTips(wrong.manifest, wrong.files));
  const [digest, validBytes] = [...files.entries()][0]!;
  const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), validBytes!]);
  const bomDigest = createHash('sha256').update(bomBytes).digest('hex');
  assert.throws(() =>
    readStoreTips(manifest.replaceAll(digest!, bomDigest), new Map([[bomDigest, bomBytes]])),
  );
  files.set(digest!, new TextEncoder().encode('{}'));
  assert.throws(() => readStoreTips(manifest, files));
});

test('checkStoreTips: a tip that only grew holds; a rewritten tip or a dropped entry does not', async (t) => {
  const toy = toyRepository(t, { 'a.json': '{"a":1}\n' });
  const recorded = toy.run('rev-parse', 'HEAD');
  const grown = toy.commit({ 'b.json': '{"b":2}\n' }, 'Grown');
  const tips = (commit: string | null) => [{ ref: 'refs/temrax/verdicts', commit }];
  const git = { repository: toy.repository, git: toy.git };
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(grown)), { outcome: 'grown' });
  // A ref the donor did not record, or recorded without a tip, checks nothing.
  assert.deepEqual(await checkStoreTips(git, tips(null), tips(grown)), { outcome: 'grown' });
  // The tip is gone.
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(null)), {
    outcome: 'rewritten',
    ref: 'refs/temrax/verdicts',
    reason: 'tip_removed',
  });
  // A descendant that drops an entry.
  toy.run('rm', '--quiet', 'a.json');
  toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Dropped');
  const dropped = toy.run('rev-parse', 'HEAD');
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(dropped)), {
    outcome: 'rewritten',
    ref: 'refs/temrax/verdicts',
    reason: 'entry_dropped',
  });
  // A tip that does not descend from the recorded one.
  const rewritten = toy.run(
    'commit-tree',
    toy.run('rev-parse', recorded + '^{tree}'),
    '-m',
    'Rewritten',
  );
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(rewritten)), {
    outcome: 'rewritten',
    ref: 'refs/temrax/verdicts',
    reason: 'not_descendant',
  });
});

test('checkStoreTips: equal tips run one tree listing and still refuse when the tree is missing', async (t) => {
  const toy = toyRepository(t, { 'a.json': '{"a":1}\n' });
  const recorded = toy.run('rev-parse', 'HEAD');
  const tips = [{ ref: 'refs/temrax/verdicts', commit: recorded }];
  const git = { repository: toy.repository, git: toy.git };
  const { result, starts } = await countGitStarts(testGit, () => checkStoreTips(git, tips, tips));
  assert.deepEqual(result, { outcome: 'grown' });
  const lsTreeCalls = starts.filter((call) => call.args[0] === 'ls-tree');
  assert.equal(lsTreeCalls.length, 1, 'equal tips must run exactly one ls-tree listing');
  // Remove the commit's tree object: equal tips must still refuse instead of skipping tree readability.
  const tree = toy.run('rev-parse', `${recorded}^{tree}`);
  const objects = toy.run('rev-parse', '--git-path', 'objects');
  rmSync(join(toy.repository, objects, tree.slice(0, 2), tree.slice(2)));
  await assert.rejects(checkStoreTips(git, tips, tips));
});

test('V1.281a: readStoreTipsWithFormat distinguishes v1 record-tips from legacy history-index', () => {
  const tips = [{ ref: 'refs/temrax/contracts', commit: '8'.repeat(40) }];
  const v1 = historyArtifact({ tips });
  assert.deepEqual(readStoreTipsWithFormat(v1.manifest, v1.files), { tips, legacy: false });
  assert.deepEqual(readStoreTips(v1.manifest, v1.files), tips);

  // Legacy history-index v1 document parses with legacy: true so G forces a full history check.
  const legacyIndex = canonicalText({
    schemaVersion: 1,
    kind: 'history-index',
    repository: 'toy-owner/toy-repo',
    entries: [],
    recordTips: tips,
  });
  const legacyBytes = new TextEncoder().encode(legacyIndex);
  const legacyDigest = createHash('sha256').update(legacyBytes).digest('hex');
  const legacyManifest = JSON.stringify({
    ...JSON.parse(v1.manifest),
    index: legacyDigest,
    records: [legacyDigest],
  });
  assert.deepEqual(
    readStoreTipsWithFormat(legacyManifest, new Map([[legacyDigest, legacyBytes]])),
    { tips, legacy: true },
  );
});
