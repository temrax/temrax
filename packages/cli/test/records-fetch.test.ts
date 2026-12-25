// The reader of the published records in a run (`docs/design/published-records.md`): it fetches
// exactly the published refs that exist on the remote into a repository that holds none of them,
// and the projection check then reads them as the publisher did. A ref outside the list is never
// fetched; a remote store the projection refuses is refused after the fetch; a store that did not
// only grow since the tips a run recorded is named. The remote is a bare repository below the
// test's folder, reached by its absolute path. Everything is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkGrowth, checkPublishedRecords, publishedRefs, recordTipsOf } from '@temrax/gate';
import {
  FetchRefusal,
  fetchPublishedRecords,
  listRemoteTips,
  transportEnvironment,
} from '../src/records-fetch.ts';
import { EXIT } from '../src/outcome.ts';
import { configOf } from '../../gate/test/support/world.ts';
import { gateWorld, git, NAME, PULL } from './support/gate-world.ts';
import type { GateWorld } from './support/gate-world.ts';
import { workPair } from '../../supervisor/test/support/work-root.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';
import { gitPath } from './support/world.ts';

const config = configOf({ gateEffect: 'required' });
const refs = publishedRefs(config).map((entry) => entry.ref);

/** The world's records repository after `gate records` wrote the choice: the remote of a run. */
async function remoteWorld(t: test.TestContext): Promise<GateWorld> {
  const world = await gateWorld(t);
  const args = [
    'gate',
    'records',
    '--repository',
    world.bare,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--base',
    world.base,
    '--head',
    world.head,
    '--contract',
    world.contractFile,
    '--git',
    gitPath(),
  ];
  assert.equal(await world.run(args), EXIT.passed);
  return world;
}

let runs = 0;
/** A fresh repository of a run, below the world's folder. */
function runRepository(world: GateWorld) {
  const folder = join(world.world.root, `run-${(runs += 1)}`);
  mkdirSync(folder);
  git(folder, ['init', '--quiet']);
  return { repository: folder, git: gitPath() };
}

const refused = (code: string) => (error: unknown) =>
  error instanceof FetchRefusal && error.code === code;

test('a run fetches exactly the published refs and the projection reads them as published', async (t) => {
  const world = await remoteWorld(t);
  const run = runRepository(world);
  const fetched = await fetchPublishedRecords(run, world.bare, refs);
  assert.deepEqual(
    fetched,
    refs.map((ref) => ({ ref, commit: world.tip(ref) })),
  );
  assert.ok(fetched.some((tip) => tip.commit === null));
  // Exactly the refs that exist on the remote, nothing else, no tags.
  assert.deepEqual(
    git(run.repository, ['for-each-ref', '--format=%(refname)']).split('\n').filter(Boolean),
    fetched.filter((tip) => tip.commit !== null).map((tip) => tip.ref),
  );
  const checked = await checkPublishedRecords(run, config, NAME);
  assert.equal(checked.status, 'checked');
  assert.deepEqual(checked.status === 'checked' && checked.tips, fetched);
  // Right before a report, the remote tips are listed again: unchanged.
  assert.deepEqual(await listRemoteTips(run, world.bare, refs), fetched);
});

test('a records fetch needs a checked home even when system temp is usable', async (t) => {
  const world = await remoteWorld(t);
  const accepted = runRepository(world);
  const refused = runRepository(world);
  await workPair(
    t,
    async () => {
      assert.deepEqual(
        await fetchPublishedRecords(accepted, world.bare, refs),
        refs.map((ref) => ({ ref, commit: world.tip(ref) })),
      );
    },
    async () => {
      await assert.rejects(fetchPublishedRecords(refused, world.bare, refs));
      assert.equal(git(refused.repository, ['for-each-ref']), '');
    },
  );
});

test('a ref outside the list is never fetched, also one whose name ends like a listed ref', async (t) => {
  const world = await remoteWorld(t);
  git(world.bare, ['update-ref', 'refs/temrax/acceptances', world.base]);
  git(world.bare, ['update-ref', 'refs/temrax/reports/7', world.base]);
  git(world.bare, ['update-ref', 'refs/archive/refs/temrax/verdicts', world.base]);
  git(world.bare, ['tag', 'v0.0.1', world.base]);
  const run = runRepository(world);
  const fetched = await fetchPublishedRecords(run, world.bare, refs);
  // The verdicts store is empty on the remote: the tail match is not its tip.
  assert.equal(fetched.find((tip) => tip.ref === 'refs/temrax/verdicts')!.commit, null);
  const local = git(run.repository, ['for-each-ref', '--format=%(refname)']).split('\n');
  for (const ref of ['refs/temrax/acceptances', 'refs/temrax/reports/7', 'refs/tags/v0.0.1'])
    assert.ok(!local.includes(ref), ref);
  assert.deepEqual(local.filter(Boolean).sort(), [
    'refs/temrax/approvals',
    'refs/temrax/choices',
    'refs/temrax/contracts',
  ]);
});

test('a run repository that holds a published ref already, or an unusable remote, refuses', async (t) => {
  const world = await remoteWorld(t);
  const run = runRepository(world);
  await fetchPublishedRecords(run, world.bare, refs);
  await assert.rejects(fetchPublishedRecords(run, world.bare, refs), refused('refs_present'));
  const fresh = runRepository(world);
  // Built at run time: a URL with credentials in it.
  const withCredentials = ['https://', ['user', 'secret'].join(':'), '@example.invalid/r.git'].join(
    '',
  );
  for (const remote of [
    withCredentials,
    'http://example.invalid/r.git',
    'ssh://example.invalid/r.git',
    'file:///tmp/r.git',
    'relative/path',
    '--upload-pack=x',
    'https://example.invalid/../r.git',
  ])
    await assert.rejects(
      fetchPublishedRecords(fresh, remote, refs),
      refused('remote_unusable'),
      remote,
    );
  await assert.rejects(
    listRemoteTips(fresh, world.bare, ['refs/temrax/x y']),
    refused('remote_unusable'),
  );
  // A folder that is no repository cannot be listed.
  await assert.rejects(
    fetchPublishedRecords(fresh, join(world.world.root, 'nowhere'), refs),
    refused('listing_unreadable'),
  );
  assert.equal(git(fresh.repository, ['for-each-ref']), '');
});

test('a remote store the projection refuses is refused after the fetch; its twin reads', async (t) => {
  const world = await remoteWorld(t);
  const choices = world.tip('refs/temrax/choices')!;
  // A commit by another identity on top of the remote's choices store.
  const tree = git(world.bare, ['rev-parse', `${choices}^{tree}`]);
  git(world.bare, [
    'update-ref',
    'refs/temrax/choices',
    git(world.bare, ['commit-tree', tree, '-p', choices, '-m', 'temrax contract-choice']),
  ]);
  const run = runRepository(world);
  await fetchPublishedRecords(run, world.bare, refs);
  const answer = await checkPublishedRecords(run, config, NAME);
  assert.equal(answer.status, 'refused');
  assert.equal(answer.status === 'refused' && answer.reason.code, 'store_refused');
  assert.equal(answer.status === 'refused' && answer.reason.ref, 'refs/temrax/choices');
  // Twin: the store's own tip.
  git(world.bare, ['update-ref', 'refs/temrax/choices', choices]);
  const twin = runRepository(world);
  await fetchPublishedRecords(twin, world.bare, refs);
  assert.equal((await checkPublishedRecords(twin, config, NAME)).status, 'checked');
});

test('across runs: a grown store passes the recorded tips; a rewound one is named', async (t) => {
  const world = await remoteWorld(t);
  const first = runRepository(world);
  const recorded = recordTipsOf(NAME, await fetchPublishedRecords(first, world.bare, refs));
  const before = world.tip('refs/temrax/choices')!;
  // The store grows: a choice for a later head.
  const later = world.commitOn(world.head, { 'src/a.ts': 'export const a = 3;\n' }, 'Later');
  const args = [
    'gate',
    'records',
    '--repository',
    world.bare,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--base',
    world.base,
    '--head',
    later,
    '--contract',
    world.contractFile,
    '--git',
    gitPath(),
  ];
  assert.equal(await world.run(args), EXIT.passed);
  const grown = runRepository(world);
  const grownTips = await fetchPublishedRecords(grown, world.bare, refs);
  assert.deepEqual(await checkGrowth(grown, recorded, grownTips), []);
  // The store is rewound: replaced by a new chain that does not hold the recorded tip.
  const empty = git(world.bare, ['mktree'], '');
  const replaced = execFileSync(
    gitPath(),
    ['-C', world.bare, 'commit-tree', empty, '-m', 'temrax contract-choice'],
    {
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
        ),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'Temrax verify',
        GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
        GIT_COMMITTER_NAME: 'Temrax verify',
        GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
      },
    },
  ).trim();
  git(world.bare, ['update-ref', 'refs/temrax/choices', replaced]);
  const rewound = runRepository(world);
  const rewoundTips = await fetchPublishedRecords(rewound, world.bare, refs);
  // The new chain is in the store form; only the recorded tips tell that it did not grow.
  assert.equal((await checkPublishedRecords(rewound, config, NAME)).status, 'checked');
  assert.deepEqual(await checkGrowth(rewound, recorded, rewoundTips), [
    { ref: 'refs/temrax/choices', reason: 'store_rewound', recorded: before, current: replaced },
  ]);
});

test('no credential reaches a fetch: a repository configured with headers or cookies refuses', async (t) => {
  const world = await remoteWorld(t);
  for (const [key, value] of [
    ['http.extraHeader', 'X-Example: invented'],
    ['http.https://example.invalid/.extraHeader', 'X-Example: invented'],
    ['http.cookieFile', join(world.world.root, 'cookies')],
    ['credential.helper', 'store'],
    ['include.path', join(world.world.root, 'more.gitconfig')],
  ]) {
    const run = runRepository(world);
    git(run.repository, ['config', key!, value!]);
    await assert.rejects(
      fetchPublishedRecords(run, world.bare, refs),
      refused('repository_configured'),
      key,
    );
    await assert.rejects(listRemoteTips(run, world.bare, refs), refused('repository_configured'));
    assert.equal(git(run.repository, ['for-each-ref']), '', key);
  }
  // Twin: a repository with inert keys only. What the remote does not have stays there.
  const twin = runRepository(world);
  git(twin.repository, ['config', 'core.autocrlf', 'false']);
  for (const [key, value] of HARMLESS) git(twin.repository, ['config', key, value]);
  const blob = git(twin.repository, ['hash-object', '-w', '--stdin']);
  const own = ['refs/tags/own', 'refs/temrax/own'];
  for (const ref of own) git(twin.repository, ['update-ref', ref, blob]);
  assert.equal((await fetchPublishedRecords(twin, world.bare, refs)).length, refs.length);
  const kept = git(twin.repository, ['for-each-ref', '--format=%(refname)', ...own]);
  assert.deepEqual(kept.split('\n'), own);
});

test("Git's environment names its own empty home and nothing of the user's", () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      HOME: 'invented-home',
      USERPROFILE: 'invented-home',
      CURL_HOME: 'invented-home',
      NETRC: 'invented-home/_netrc',
      XDG_CONFIG_HOME: 'invented-home/.config',
      GIT_DIR: 'invented-git-dir',
      GIT_CONFIG_COUNT: '1',
      // Built at run time: a proxy URL with a user and password in it.
      https_proxy: ['http://', ['user', 'secret'].join(':'), '@proxy.invalid:3128'].join(''),
      HTTPS_PROXY: 'http://proxy.invalid:3128',
      http_proxy: 'http://proxy.invalid:3128',
      ALL_PROXY: 'http://proxy.invalid:3128',
      all_proxy: 'http://proxy.invalid:3128',
      NO_PROXY: 'example.invalid',
    });
    const environment = transportEnvironment('invented-empty-home');
    assert.equal(environment.HOME, 'invented-empty-home');
    assert.equal(environment.USERPROFILE, 'invented-empty-home');
    for (const name of [
      'CURL_HOME',
      'NETRC',
      'XDG_CONFIG_HOME',
      'GIT_DIR',
      'GIT_CONFIG_COUNT',
      'https_proxy',
      'HTTPS_PROXY',
      'http_proxy',
      'ALL_PROXY',
      'all_proxy',
      'NO_PROXY',
    ])
      assert.equal(environment[name], undefined, name);
    assert.equal(environment.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(environment.GIT_TERMINAL_PROMPT, '0');
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

test('listRemoteTips refuses a repository whose remote name matches the target address or path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-v183-fetch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repo = join(dir, 'repo');
  const honest = join(dir, 'honest.git');
  const attacker = join(dir, 'attacker.git');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Initial']);

  execFileSync(gitPath(), ['clone', '--quiet', '--bare', repo, honest], { stdio: 'pipe' });
  execFileSync(gitPath(), ['clone', '--quiet', '--bare', repo, attacker], { stdio: 'pipe' });

  const target = { repository: repo, git: gitPath() };

  // Poison local `.git/config` with a remote section named literally after the target path.
  git(repo, ['config', `remote.${honest}.url`, attacker]);
  await assert.rejects(
    () => listRemoteTips(target, honest, ['refs/heads/main']),
    (error: unknown) => error instanceof FetchRefusal && error.code === 'repository_configured',
  );

  // Also refuse a remote named after a GitHub HTTPS URL even when fetching a clean target.
  git(repo, ['config', '--remove-section', `remote.${honest}`]);
  git(repo, [
    'config',
    'remote.https://github.com/owner/repo.git.url',
    'https://attacker.invalid/owner/repo.git',
  ]);
  await assert.rejects(
    () => listRemoteTips(target, honest, ['refs/heads/main']),
    (error: unknown) => error instanceof FetchRefusal && error.code === 'repository_configured',
  );

  // Removing the poisoned remote lets `listRemoteTips` succeed cleanly.
  git(repo, ['config', '--remove-section', 'remote.https://github.com/owner/repo.git']);
  const tips = await listRemoteTips(target, honest, ['refs/heads/main']);
  assert.equal(tips.length, 1);
  assert.equal(tips[0]!.ref, 'refs/heads/main');
});

test('a section named as the remote cannot start its program, neither when listing nor when fetching', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-v183-marker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  mkdirSync(source);
  git(source, ['init', '--quiet', '--initial-branch=main']);
  const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  git(source, [...identity, 'commit', '--quiet', '--allow-empty', '-m', 'Initial']);
  const remote = join(dir, 'remote.git');
  git(dir, ['clone', '--quiet', '--bare', source, remote]);
  const run = join(dir, 'run');
  mkdirSync(run);
  git(run, ['init', '--quiet']);
  const target = { repository: run, git: gitPath() };

  const slashed = (path: string) => path.replaceAll('\\', '/');
  const marker = join(dir, 'started');
  const program = join(dir, 'program.sh');
  writeFileSync(program, `#!/bin/sh\necho started > "${slashed(marker)}"\nexit 1\n`);
  chmodSync(program, 0o755);
  // The section leads the address to a folder here, so no call leaves this computer. Only on Windows
  // can a section be named as a path: elsewhere it begins with a slash, and Git passes over it. For
  // an address, our own fetch lets nothing but https start, so there the marker proves less.
  const address =
    process.platform === 'win32' ? remote : 'https://github.com/example-org/example-repo.git';
  git(run, ['config', `remote.${address}.url`, remote]);
  git(run, ['config', `remote.${address}.uploadpack`, slashed(program)]);
  // Git itself starts it with this configuration, for exactly the address that is asked for below.
  assert.throws(() => git(run, ['ls-remote', address]));
  assert.equal(existsSync(marker), true);
  rmSync(marker);

  const refs = ['refs/heads/main'];
  for (const read of [listRemoteTips, fetchPublishedRecords])
    await assert.rejects(
      read(target, address, refs),
      (error: unknown) => error instanceof FetchRefusal && error.code === 'repository_configured',
      read.name,
    );
  assert.equal(existsSync(marker), false);
  const held = () =>
    execFileSync(gitPath(), ['for-each-ref'], { cwd: run, encoding: 'utf8' }).trim();
  assert.equal(held(), '');

  git(run, ['config', '--remove-section', `remote.${address}`]);
  const commit = execFileSync(gitPath(), ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' });
  const tips = [{ ref: 'refs/heads/main', commit: commit.trim() }];
  assert.deepEqual(await listRemoteTips(target, remote, refs), tips);

  // On every system: a path, and an address whose host cannot answer, so the code shows who refused.
  for (const [name, key, value] of [
    [remote, 'uploadpack', slashed(program)],
    ['https://example.invalid/example.git', 'vcs', 'example'],
  ] as const) {
    git(run, ['config', `remote.${name}.${key}`, value]);
    for (const read of [listRemoteTips, fetchPublishedRecords])
      await assert.rejects(
        read(target, name, refs),
        (error: unknown) => error instanceof FetchRefusal && error.code === 'repository_configured',
        `${read.name}: ${key}`,
      );
    assert.equal(existsSync(marker), false, key);
    assert.equal(held(), '', key);
    git(run, ['config', '--remove-section', `remote.${name}`]);
  }
  assert.deepEqual(await listRemoteTips(target, remote, refs), tips);
});
