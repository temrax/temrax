// The base configuration comes from one Git start, and only from objects that hash to the IDs that
// name them. Nothing is kept between two readings: what the repository holds now decides each time.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';
import { baseConfiguration, commitsAt, sha256 } from '../src/index.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import {
  looseFile,
  objectFile,
  swapObjectFile,
} from '../../supervisor/test/support/loose-objects.ts';
import { toyFiles, toyRepository } from './support/world.ts';

const configurationFile = 'temrax.config.json';
const refusedAs = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

for (const objectFormat of ['sha1', 'sha256'] as const)
  test(`the base configuration is read with one Git start, also from a pack (was 4), ${objectFormat}`, async (t) => {
    const files = toyFiles('block');
    const toy = toyRepository(t, files, objectFormat);
    const base = toy.run('rev-parse', 'HEAD');
    toy.commit({ [configurationFile]: toyFiles('broad')[configurationFile]! });
    for (const isPacked of [false, true]) {
      if (isPacked) toy.run('repack', '-adq');
      const { result, starts } = await countGitStarts(toy.git, () => baseConfiguration(toy, base));
      assert.equal(result.digest, sha256(files[configurationFile]!));
      assert.equal(result.settings.verify.unknown, 'block');
      assert.deepEqual(subcommands(starts), ['cat-file']);
    }
  });

test('an object that changed after a good reading is refused and never answered from memory', async (t) => {
  const toy = toyRepository(t, toyFiles('block'));
  const base = toy.run('rev-parse', 'HEAD');
  const good = await baseConfiguration(toy, base);
  const blob = toy.run('rev-parse', `${base}:${configurationFile}`);
  const tree = toy.run('rev-parse', `${base}^{tree}`);
  const other = toyRepository(t, toyFiles('broad'));
  const otherTree = readFileSync(
    looseFile(other.repository, other.run('rev-parse', 'HEAD^{tree}')),
  );
  const otherBlob = objectFile('blob', toyFiles('broad')[configurationFile]!);
  const changes: readonly (readonly [string, string, Buffer | null])[] = [
    ['git_failed', blob, otherBlob],
    ['git_failed', blob, objectFile('tree', '')],
    ['git_failed', tree, otherTree],
    ['unsupported_source', base, objectFile('commit', 'tree\n')],
    ['git_failed', tree, null],
    ['source_unavailable', blob, null],
    ['unsupported_source', base, null],
  ];
  for (const [code, object, bytes] of changes) {
    const restore = swapObjectFile(toy.repository, object, bytes ?? Buffer.alloc(0));
    if (bytes === null) rmSync(looseFile(toy.repository, object));
    await assert.rejects(baseConfiguration(toy, base), refusedAs(code), `${code} ${object}`);
    // The valid twin: the same repository with the object put back.
    restore();
    assert.deepEqual(await baseConfiguration(toy, base), good);
  }
});

test('a file entry that leads to an object of another kind is no configuration', async (t) => {
  const toy = toyRepository(t, toyFiles('block'));
  toy.run('tag', '-a', 'toy', '-m', 'Toy');
  // Git refuses to write such a tree itself, so its bytes are built here.
  const tag = Buffer.from(toy.run('rev-parse', 'toy'), 'hex');
  const bytes = Buffer.concat([Buffer.from(`100644 ${configurationFile}\0`), tag]);
  const id = createHash('sha1').update(`tree ${bytes.length}\0`).update(bytes).digest('hex');
  mkdirSync(dirname(looseFile(toy.repository, id)), { recursive: true });
  writeFileSync(looseFile(toy.repository, id), objectFile('tree', bytes));
  const base = toy.run('commit-tree', '--no-gpg-sign', id, '-m', 'Toy');
  await assert.rejects(baseConfiguration(toy, base), refusedAs('source_unavailable'));
});

test('a mode is read as Git reads it, and one that Git would cut off is no answer', async (t) => {
  const files = toyFiles('block');
  const toy = toyRepository(t, files);
  const blob = Buffer.from(toy.run('rev-parse', `HEAD:${configurationFile}`), 'hex');
  const commitWith = (mode: string) => {
    const bytes = Buffer.concat([Buffer.from(`${mode} ${configurationFile}\0`), blob]);
    const id = createHash('sha1').update(`tree ${bytes.length}\0`).update(bytes).digest('hex');
    mkdirSync(dirname(looseFile(toy.repository, id)), { recursive: true });
    writeFileSync(looseFile(toy.repository, id), objectFile('tree', bytes));
    return toy.run('commit-tree', '--no-gpg-sign', id, '-m', 'Toy');
  };
  for (const mode of ['100644', '100664', '0100644'])
    assert.equal(
      (await baseConfiguration(toy, commitWith(mode))).digest,
      sha256(files[configurationFile]!),
      mode,
    );
  // The last 32 bits of this mode are those of a link.
  const cut = ((1n << 67n) + 0o120000n).toString(8);
  for (const mode of [cut, '10000100644', '100x44'])
    await assert.rejects(baseConfiguration(toy, commitWith(mode)), refusedAs('git_failed'), mode);
});

test('a commit that names its tree in uppercase is read as Git reads it', async (t) => {
  const files = toyFiles('block');
  const toy = toyRepository(t, files);
  const base = toy.run('rev-parse', 'HEAD');
  const tree = toy.run('rev-parse', 'HEAD^{tree}');
  const text = toy.run('cat-file', 'commit', base).replace(tree, tree.toUpperCase()) + '\n';
  const other = toy.feed(text, 'hash-object', '-t', 'commit', '-w', '--stdin');
  assert.equal(toy.run('rev-parse', `${other}^{tree}`), tree);
  assert.equal((await baseConfiguration(toy, other)).digest, sha256(files[configurationFile]!));
  assert.deepEqual(await commitsAt(toy, [other]), [{ commit: other, tree }]);
});

test('only a regular file in the top folder of a commit is a configuration', async (t) => {
  const text = toyFiles()[configurationFile]!;
  const toy = toyRepository(t, { [configurationFile]: text });
  const blob = toy.run('rev-parse', `HEAD:${configurationFile}`);
  const folder = toy.run('rev-parse', 'HEAD^{tree}');
  const commitWith = (entries: string) =>
    toy.run('commit-tree', '--no-gpg-sign', toy.feed(entries, 'mktree', '--missing'), '-m', 'Toy');
  for (const mode of ['100644', '100755']) {
    const base = commitWith(`${mode} blob ${blob}\t${configurationFile}\n`);
    assert.equal((await baseConfiguration(toy, base)).digest, sha256(text), mode);
  }
  for (const entry of [
    `120000 blob ${blob}\t${configurationFile}`,
    `040000 tree ${folder}\t${configurationFile}`,
    `160000 commit ${toy.run('rev-parse', 'HEAD')}\t${configurationFile}`,
    `040000 tree ${folder}\tnested`,
    `100644 blob ${blob}\tTemrax.config.json`,
  ])
    await assert.rejects(
      baseConfiguration(toy, commitWith(entry + '\n')),
      refusedAs('source_unavailable'),
      entry,
    );
});

test('only the full ID of a commit names a base, and a replacement of it is not followed', async (t) => {
  const files = toyFiles('block');
  const toy = toyRepository(t, files);
  const base = toy.run('rev-parse', 'HEAD');
  const later = toy.commit({ [configurationFile]: toyFiles('broad')[configurationFile]! });
  toy.run('tag', '-a', 'toy', '-m', 'Toy', base);
  for (const name of [
    'HEAD',
    base.slice(0, 12),
    base.toUpperCase(),
    toy.run('rev-parse', 'toy'),
    toy.run('rev-parse', `${base}^{tree}`),
    'f'.repeat(40),
  ])
    await assert.rejects(baseConfiguration(toy, name), refusedAs('unsupported_source'), name);
  toy.run('replace', base, later);
  assert.equal((await baseConfiguration(toy, base)).digest, sha256(files[configurationFile]!));
});
