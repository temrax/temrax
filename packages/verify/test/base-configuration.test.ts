// The base configuration comes from one Git start, and only from objects that hash to the IDs that
// name them. Nothing is kept between two readings: what the repository holds now decides each time.
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { baseConfiguration, sha256 } from '../src/index.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { toyFiles, toyRepository, type ToyRepository } from './support/world.ts';

const configurationFile = 'temrax.config.json';
const refusedAs = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
const looseFile = (toy: ToyRepository, object: string) =>
  join(toy.repository, '.git', 'objects', object.slice(0, 2), object.slice(2));

/** Puts other content behind the name of a loose object, in the form Git reads without complaint. */
function replaceObject(toy: ToyRepository, object: string, type: string, content: Buffer): void {
  const file = looseFile(toy, object);
  chmodSync(file, 0o644);
  writeFileSync(
    file,
    deflateSync(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content])),
  );
}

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
  const looser = Buffer.from(toyFiles('broad')[configurationFile]!);
  const looserTree = toyRepository(t, { [configurationFile]: looser.toString() });
  const otherTree = readFileSync(looseFile(looserTree, looserTree.run('rev-parse', 'HEAD^{tree}')));
  const changes: readonly (readonly [string, string, () => void])[] = [
    ['git_failed', blob, () => replaceObject(toy, blob, 'blob', looser)],
    ['git_failed', tree, () => writeFileSync(looseFile(toy, tree), otherTree)],
    ['unsupported_source', base, () => replaceObject(toy, base, 'commit', Buffer.from('tree\n'))],
    ['source_unavailable', blob, () => rmSync(looseFile(toy, blob))],
    ['unsupported_source', base, () => rmSync(looseFile(toy, base))],
  ];
  for (const [code, object, change] of changes) {
    const file = looseFile(toy, object);
    const original = readFileSync(file);
    chmodSync(file, 0o644);
    change();
    await assert.rejects(baseConfiguration(toy, base), refusedAs(code), `${code} ${object}`);
    // The valid twin: the same repository with the object put back.
    writeFileSync(file, original);
    assert.deepEqual(await baseConfiguration(toy, base), good);
  }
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
