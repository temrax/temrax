import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ConfigRefusal, loadConfig, type ConfigSource } from '@temrax/core/config';
import {
  looseFile,
  objectFile,
  swapObjectFile,
} from '../../supervisor/test/support/loose-objects.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { countGitStarts } from '../../verify/test/support/git-starts.ts';

const gitExecutable = testGit;

async function repositoryFixture(context: TestContext, objectFormat: 'sha1' | 'sha256' = 'sha1') {
  const root = await mkdtemp(join(tmpdir(), 'temrax-config-source-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'repository');
  await mkdir(repository);
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Toy Author',
    GIT_AUTHOR_EMAIL: 'toy@example.invalid',
    GIT_COMMITTER_NAME: 'Toy Author',
    GIT_COMMITTER_EMAIL: 'toy@example.invalid',
  };
  const git = (...args: string[]) =>
    execFileSync(gitExecutable, ['-C', repository, ...args], { encoding: 'utf8', env }).trim();
  git('init', '--quiet', '--object-format=' + objectFormat);
  await writeFile(
    join(repository, 'temrax.config.json'),
    '{"schemaVersion":1,"router":{"maxBudgetUsd":7,"effectLevel":"required"}}',
  );
  git('add', 'temrax.config.json');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy source fixture');
  const source: Extract<ConfigSource, { kind: 'base' }> = {
    kind: 'base',
    repository,
    commit: git('rev-parse', 'HEAD'),
    gitExecutable,
  };
  return { root, source };
}

async function probeFrom(
  directory: string,
  source: ConfigSource,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const probe = join(directory, 'probe.mjs');
  await writeFile(
    probe,
    `
    import assert from 'node:assert/strict';
    import { loadConfig } from ${JSON.stringify(import.meta.resolve('@temrax/core/config'))};
    const config = await loadConfig({ source: ${JSON.stringify(source)} });
    assert.equal(config.router.maxBudgetUsd, 7);
    assert.equal(config.router.effectLevel, 'required');
  `,
  );
  execFileSync(process.execPath, [probe], { cwd: directory, env, stdio: 'pipe' });
}

test('a fully qualified Git executable ignores decoys in the candidate cwd and PATH', async (context) => {
  const { root, source } = await repositoryFixture(context);
  const candidate = join(root, 'candidate');
  await mkdir(candidate);
  if (process.platform === 'win32') {
    await cp(process.execPath, join(candidate, 'git.exe'));
    await cp(process.execPath, join(candidate, 'git.com'));
  } else {
    await writeFile(join(candidate, 'git'), '#!/bin/sh\nexit 98\n', { mode: 0o755 });
  }
  await probeFrom(candidate, source, {
    ...process.env,
    PATH: candidate + delimiter + (process.env.PATH ?? ''),
  });
  await assert.rejects(
    loadConfig({ source: { ...source, gitExecutable: 'git' } }),
    (error) => error instanceof ConfigRefusal && error.code === 'unsupported_source',
  );
});

test('inherited Git repository and object selectors cannot redirect the explicit source', async (context) => {
  const { root, source } = await repositoryFixture(context);
  const elsewhere = join(root, 'elsewhere');
  await mkdir(elsewhere);
  await probeFrom(elsewhere, source, {
    ...process.env,
    GIT_DIR: elsewhere,
    GIT_WORK_TREE: elsewhere,
    GIT_COMMON_DIR: elsewhere,
    GIT_OBJECT_DIRECTORY: elsewhere,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: elsewhere,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.repositoryformatversion',
    GIT_CONFIG_VALUE_0: '999',
  });
});

test('a full SHA-256 commit is accepted and its unique 40-digit abbreviation is refused', async (context) => {
  const { source } = await repositoryFixture(context, 'sha256');
  assert.equal(source.commit.length, 64);
  assert.equal((await loadConfig({ source })).router.maxBudgetUsd, 7);
  await assert.rejects(
    loadConfig({ source: { ...source, commit: source.commit.slice(0, 40) } }),
    (error) => error instanceof ConfigRefusal && error.code === 'unsupported_source',
  );
});

test(
  'Windows rejects paths that inherit the current drive before invoking any reader',
  { skip: process.platform !== 'win32' },
  async () => {
    let reads = 0;
    const reader = {
      read: async () => {
        reads++;
        return '{"schemaVersion":1}';
      },
    };
    for (const directory of ['/toy', '\\toy', 'C:toy']) {
      await assert.rejects(
        loadConfig({ source: { kind: 'installation', directory } }, reader),
        (error) => error instanceof ConfigRefusal && error.code === 'unsupported_source',
      );
      await assert.rejects(
        loadConfig(
          {
            source: { kind: 'base', repository: directory, commit: 'a'.repeat(40), gitExecutable },
          },
          reader,
        ),
        (error) => error instanceof ConfigRefusal && error.code === 'unsupported_source',
      );
    }
    assert.equal(reads, 0);
  },
);

test('the configuration is read with two Git starts, and an object with other content is refused, not absent', async (context) => {
  const { source } = await repositoryFixture(context);
  const { repository, commit } = source;
  const git = (...args: string[]) =>
    execFileSync(gitExecutable, ['-C', repository, ...args], { encoding: 'utf8' }).trim();
  const { result, starts } = await countGitStarts(gitExecutable, () => loadConfig({ source }));
  assert.equal(result.router.maxBudgetUsd, 7);
  assert.equal(starts.length, 2);
  const blob = git('rev-parse', `${commit}:temrax.config.json`);
  const other = objectFile('blob', '{"schemaVersion":1,"router":{"maxBudgetUsd":9}}');
  const refusedAs = (code: string) => (error: unknown) =>
    error instanceof ConfigRefusal && error.code === code;
  const restore = swapObjectFile(repository, blob, other);
  await assert.rejects(loadConfig({ source }), refusedAs('unsupported_source'));
  await rm(looseFile(repository, blob));
  await assert.rejects(loadConfig({ source }), refusedAs('source_unavailable'));
  restore();
  assert.deepEqual(await loadConfig({ source }), result);
});

test('a commit without the file, a missing commit and an object that is no commit keep their refusals', async (context) => {
  const { source } = await repositoryFixture(context);
  const git = (...args: string[]) =>
    execFileSync(gitExecutable, ['-C', source.repository, ...args], { encoding: 'utf8' }).trim();
  const [tree, file] = [`${source.commit}^{tree}`, `${source.commit}:temrax.config.json`].map(
    (name) => git('rev-parse', name),
  );
  const folder = join(source.repository, 'folder');
  await mkdir(folder);
  for (const [change, code] of [
    [{ commit: 'f'.repeat(40) }, 'source_unavailable'],
    [{ repository: tmpdir() }, 'source_unavailable'],
    [{ commit: tree! }, 'unsupported_source'],
    [{ commit: file! }, 'unsupported_source'],
  ] as const)
    await assert.rejects(
      loadConfig({ source: { ...source, ...change } }),
      (error) => error instanceof ConfigRefusal && error.code === code,
      JSON.stringify(change),
    );
  // The file in the top folder is not the one of a project in a folder below.
  await assert.rejects(
    loadConfig({ source: { ...source, repository: folder } }),
    (error) => error instanceof ConfigRefusal && error.code === 'source_unavailable',
  );
});

test(
  'a folder whose name is no text of one encoding is read byte for byte',
  // Windows and macOS keep names as text.
  { skip: process.platform !== 'linux' },
  async (context) => {
    const { source } = await repositoryFixture(context);
    const { repository } = source;
    const git = (...args: string[]) =>
      execFileSync(gitExecutable, ['-C', repository, ...args], { encoding: 'utf8' }).trim();
    const named = Buffer.from([0x61, 0xff]);
    const at = (name: Buffer) => Buffer.concat([Buffer.from(repository + '/'), name]);
    for (const [name, budget] of [
      [named, 3],
      [Buffer.from('a\ufffd'), 4],
    ] as const) {
      await mkdir(at(name));
      await writeFile(
        Buffer.concat([at(name), Buffer.from('/temrax.config.json')]),
        `{"schemaVersion":1,"router":{"maxBudgetUsd":${budget}}}`,
      );
    }
    git('add', '-A');
    const identity = ['-c', 'user.name=Toy Author', '-c', 'user.email=toy@example.invalid'];
    git(...identity, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy folders');
    const link = join(repository, 'link');
    await symlink(at(named), link);
    const below = { ...source, repository: link, commit: git('rev-parse', 'HEAD') };
    assert.equal((await loadConfig({ source: below })).router.maxBudgetUsd, 3);
  },
);

for (const [where, atTop] of [
  ['only there', false],
  ['there and at the top', true],
] as const)
  test(`a project in a folder is read with the configuration that stands ${where}`, async (context) => {
    const { source } = await repositoryFixture(context);
    const { repository } = source;
    const git = (...args: string[]) =>
      execFileSync(gitExecutable, ['-C', repository, ...args], { encoding: 'utf8' }).trim();
    const name = 'pakete/zweites ä 中';
    const folder = join(repository, ...name.split('/'));
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, 'temrax.config.json'),
      '{"schemaVersion":1,"router":{"maxBudgetUsd":3}}',
    );
    git('add', '-A');
    if (!atTop) git('rm', '--quiet', 'temrax.config.json');
    const identity = ['-c', 'user.name=Toy Author', '-c', 'user.email=toy@example.invalid'];
    git(...identity, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy folder');
    const commit = git('rev-parse', 'HEAD');
    // What stands in the folder now does not count, only the commit.
    await writeFile(join(folder, 'temrax.config.json'), 'changed');
    const below = { ...source, repository: folder, commit };
    assert.equal((await loadConfig({ source: below })).router.maxBudgetUsd, 3);
    const refusedAs = (code: string) => (error: unknown) =>
      error instanceof ConfigRefusal && error.code === code;
    // The commit before had no such folder.
    await assert.rejects(
      loadConfig({ source: { ...below, commit: source.commit } }),
      refusedAs('source_unavailable'),
    );
    const top = loadConfig({ source: { ...source, commit } });
    if (atTop) assert.equal((await top).router.maxBudgetUsd, 7);
    else await assert.rejects(top, refusedAs('source_unavailable'));
    // Every tree on the way has to be the one its ID names.
    for (const at of ['pakete', name]) {
      const tree = git('rev-parse', `${commit}:${at}`);
      const restore = swapObjectFile(repository, tree, objectFile('tree', ''));
      await assert.rejects(loadConfig({ source: below }), refusedAs('unsupported_source'), at);
      await rm(looseFile(repository, tree));
      await assert.rejects(loadConfig({ source: below }), refusedAs('source_unavailable'), at);
      restore();
    }
    assert.equal((await loadConfig({ source: below })).router.maxBudgetUsd, 3);
  });
