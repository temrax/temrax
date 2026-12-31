// Which names a record store takes for its ref, compared with Git's own answer for each name, and
// the zero ID that a store's first write passes. Only names Git has to judge start a Git process.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { addToStore, checkStoreRef, readStoreEntries, readStoreTip } from '../src/digest-store.ts';
import { gitMarkerStore, canonicalText, sha256 } from '../src/index.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { gitExecutable, toyRepository } from './support/world.ts';

const broken = 'approval_store_broken';
const isWellFormedForGit = (name: string) =>
  spawnSync(gitExecutable, ['check-ref-format', name], { windowsHide: true }).status === 0;

/** Lowercase letters, digits and hyphens between slashes, below `refs/`: decided without Git. */
const plain = [
  'refs/temrax/approvals',
  'refs/temrax/plan-approvals',
  'refs/temrax/reports/7',
  'refs/heads/main',
  'refs/x',
  'refs/refs',
  'refs/temrax/0',
  'refs/temrax/-',
  'refs/temrax/--',
  'refs/temrax/-leading',
  'refs/temrax/trailing-',
  'refs/-/-',
  'refs/temrax/lock',
  'refs/temrax/head',
  'refs/temrax/abcdefghijklmnopqrstuvwxyz0123456789-',
  `refs/temrax/${'a'.repeat(300)}`,
  `refs${'/a'.repeat(100)}`,
];
/** Names with anything else, well formed or not: Git decides. */
const odd = [
  ...['', '/', '-', '--', '@', 'refs', 'refs/', 'heads/main', 'temrax/approvals', 'REFS/temrax/a'],
  ...['/refs/temrax/a', 'refs//a', 'refs/temrax//a', 'refs/temrax/', 'refs/temrax/a/', './refs/a'],
  ...['refs/../a', 'refs/temrax/.', 'refs/temrax/..', 'refs/temrax/.a', 'refs/.temrax/a'],
  ...['refs/temrax/a.', 'refs/temrax/a..b', 'refs/temrax/a.b', 'refs/temrax/v1.2'],
  ...['refs/temrax/a.lock', 'refs/a.lock/b', 'refs/temrax/a.LOCK', 'refs/temrax/a.locks'],
  ...['refs/temrax/@', 'refs/temrax/a@b', 'refs/temrax/a@{b', 'refs/temrax/@{', 'refs/temrax/{a}'],
  ...['refs/temrax/a b', 'refs/temrax/ a', 'refs/temrax/a ', ' refs/temrax/a'],
  ...['refs/temrax/a~1', 'refs/temrax/a^', 'refs/temrax/a:b', 'refs/temrax/a?', 'refs/temrax/a*'],
  ...['refs/temrax/a[b', 'refs/temrax/a]b', 'refs/temrax/a\\b', 'refs\\temrax\\a', "refs/a'b"],
  ...['refs/temrax/a\n', '\nrefs/temrax/a', 'refs/temrax/a\nrefs/temrax/b', 'refs/temrax/a\r'],
  ...['refs/temrax/a\tb', 'refs/temrax/a\u007f', 'refs/temrax/a\u0001', 'refs/temrax/\u00a0'],
  ...['refs/temrax/Approvals', 'refs/temrax/a_b', 'refs/temrax/a+b', 'refs/temrax/a%2f'],
  ...['refs/temrax/\u00e4', 'refs/temrax/a\u0308', 'refs/temrax/\u0131', 'refs/temrax/\u212a'],
  ...['refs/temrax/\uff41', 'refs/temrax/\u0661', 'refs/temrax/a\u200d', 'refs/temrax/a\u2028'],
];

for (const [kind, names, starts] of [
  ['a plain', plain, 0],
  ['an odd', odd, 1],
] as const)
  test(`${kind} name of a store ref is taken exactly when Git takes it, with ${starts} Git starts`, async (t) => {
    const { repository, git } = toyRepository(t, { 'toy.txt': 'toy\n' });
    const taken = new Set<boolean>();
    for (const ref of names) {
      const expected = isWellFormedForGit(ref) && ref.startsWith('refs/');
      const answer = await countGitStarts(git, () =>
        checkStoreRef({ repository, git, ref }, broken).then(
          () => 'taken',
          (error: unknown) => (error as { code?: string }).code,
        ),
      );
      assert.equal(answer.result, expected ? 'taken' : broken, JSON.stringify(ref));
      assert.equal(answer.starts.length, starts, JSON.stringify(ref));
      taken.add(expected);
    }
    // The odd names hold both answers of Git, so the comparison can fail either way.
    assert.deepEqual([...taken].sort(), starts === 0 ? [true] : [false, true]);
  });

for (const objectFormat of ['sha1', 'sha256'] as const)
  test(`a first write creates the ref only while it is absent, ${objectFormat}`, async (t) => {
    const { repository, git } = toyRepository(t, { 'toy.txt': 'toy\n' }, objectFormat);
    const store = { repository, git, ref: 'refs/temrax/toy' };
    const write = (text: string) => ({ texts: [text], message: 'toy', broken }) as const;
    const tips: (string | null)[] = [];
    const { starts } = await countGitStarts(git, () =>
      addToStore(store, {
        ...write('own'),
        // Another writer comes first between the reading of the tip and the write.
        admit: async (tip) => {
          tips.push(tip);
          if (tip === null) await addToStore({ ...store }, write('other'));
        },
      }),
    );
    assert.ok(!subcommands(starts).some((name) => /^(?:rev-parse|check-ref-format)$/u.test(name!)));
    assert.equal(tips.length, 2);
    assert.equal(tips[0], null);
    assert.equal(tips[1]?.length, objectFormat === 'sha256' ? 64 : 40);
    const entries = await readStoreEntries(store, (await readStoreTip(store, broken))!, broken);
    assert.deepEqual([...entries.keys()].sort(), [sha256('own'), sha256('other')].sort());
  });

test('a first marker write asks for no object format and loses against an earlier one', async (t) => {
  const { repository, git } = toyRepository(t, { 'toy.txt': 'toy\n' }, 'sha256');
  const place = { repository, git, ref: 'refs/temrax/marker' };
  const marker = (updatedAt: string) =>
    canonicalText({
      schemaVersion: 1,
      kind: 'marker',
      revision: 1,
      lastGreen: null,
      running: null,
      updatedAt,
    });
  const [own, other] = [marker('2026-12-04T10:00:00Z'), marker('2026-12-04T11:00:00Z')];
  const { result, starts } = await countGitStarts(git, () =>
    gitMarkerStore(place).compareAndSet(null, own),
  );
  assert.equal(result, true);
  assert.ok(!starts.some(({ args }) => args.includes('--show-object-format')));
  assert.equal(await gitMarkerStore(place).compareAndSet(null, other), false);
  assert.equal(await gitMarkerStore(place).read(), own);
});
