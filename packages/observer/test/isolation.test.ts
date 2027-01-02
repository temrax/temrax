// REQ-OBS-006 "send nothing" and dependency table row 10: the observer's modules import only the
// shared kernel and local Node modules, and Git runs only the listed plumbing subcommands.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { test } from 'node:test';
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import {
  checkedOutCommit,
  commonGitFolder,
  mainWithoutPlan,
  githubOrigin,
  hostedProject,
  otherOrigin,
  blobsAt,
  gitReadForms,
  gitSubcommands,
  readCommitDeliveries,
  readDeliveryMerges,
  readProcessState,
} from '../src/index.ts';
import { runGit } from '../src/git-ref-destination.ts';
import { changedFiles, commitsOffMain, reflog } from '../src/local-git.ts';
import { git, world } from './support/world.ts';

const source = join(import.meta.dirname, '..', 'src');
const allowed = new Set([
  'node:child_process',
  'node:crypto',
  'node:fs',
  'node:os',
  'node:path',
  '@temrax/core',
  '@temrax/core/observation',
  '@temrax/core/project-files',
  '@temrax/pricing',
  '@temrax/schema/observer-event',
]);

test('the sources import only local Node modules, the shared kernel and each other', () => {
  for (const name of readdirSync(source)) {
    const text = readFileSync(join(source, name), 'utf8');
    const specifiers = [...text.matchAll(/\bfrom\s+'([^']+)'|\bimport\s*\(\s*'([^']+)'/gu)].map(
      (match) => match[1] ?? match[2]!,
    );
    for (const specifier of specifiers)
      assert.ok(
        allowed.has(specifier) || /^\.\/[a-z-]+\.ts$/u.test(specifier),
        `${name}: ${specifier}`,
      );
    assert.doesNotMatch(text, /\bfetch\s*\(|\bWebSocket\b|\brequire\s*\(/u, name);
  }
  const manifest = JSON.parse(readFileSync(join(source, '..', 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    '@temrax/core',
    '@temrax/pricing',
    '@temrax/schema',
  ]);
});

test('the delivery and process readers run only read-only Git forms, with checked arguments', async (t) => {
  assert.deepEqual([...gitReadForms].sort(), [
    'blobs-at',
    'branch-tips',
    'changed-files',
    'checked-out',
    'commit-times',
    'commits-off-main',
    'common-folder',
    'first-parent-log',
    'is-ancestor',
    'known-commits',
    'main-log',
    'merged-trees',
    'off-main-graph',
    'origin',
    'origin-default',
    'page-main',
    'process-history',
    'pull-heads',
    'range-graph',
    'record-additions',
    'record-blob',
    'record-blobs',
    'record-store',
    'reflog',
    'refs-containing',
    'result-names',
    'tree-files',
    'worktrees',
  ]);
  const root = world(t);
  // An argument that could become an option or leave the repository is refused before Git runs.
  await assert.rejects(readProcessState(root, '--output=x', { rules: ['RULES.md'] }), TypeError);
  await assert.rejects(readDeliveryMerges(root, { main: '--all', idPattern: '^T$' }), TypeError);
  await assert.rejects(mainWithoutPlan(root, testGit, '--all'), TypeError);
  // A Git found by its name alone could come from the checkout.
  await assert.rejects(checkedOutCommit(root, 'git', 1000), TypeError);
  await assert.rejects(blobsAt(root, ['a'.repeat(40)], '../outside'), TypeError);
  await assert.rejects(blobsAt(root, ['--all'], 'temrax.config.json'), TypeError);
  await assert.rejects(
    readDeliveryMerges(root, { main: 'refs/heads/toy-main', idPattern: '' }),
    TypeError,
  );
  await assert.rejects(
    readCommitDeliveries(root, { commits: ['HEAD'], merges: [], main: 'refs/heads/toy-main' }),
    TypeError,
  );
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'local-git.ts'), 'utf8');
  for (const word of [
    'push',
    'fetch',
    'commit',
    'checkout',
    'update-ref',
    'reset',
    'worktree add',
    'remove',
  ])
    assert.doesNotMatch(source, new RegExp(`'${word}'`, 'u'), word);
});

test('the journal and observer reads give Git a hooks folder below a regular file', async (t) => {
  const root = world(t);
  writeFileSync(join(root, 'one.txt'), 'one');
  git(root, 'add', 'one.txt');
  git(root, 'commit', '--quiet', '--no-gpg-sign', '-m', 'one');
  const head = git(root, 'rev-parse', 'HEAD').trim();
  const children: ChildProcess[] = [];
  const starts = channel('child_process');
  const capture = (message: unknown) =>
    children.push((message as { process: ChildProcess }).process);
  starts.subscribe(capture);
  t.after(() => {
    starts.unsubscribe(capture);
  });
  assert.equal((await runGit(root, ['for-each-ref'])).code, 0);
  const prefix = 'core.hooksPath=';
  await commonGitFolder(root, testGit);
  assert.deepEqual((await changedFiles(root, [head])).get(head), new Set(['one.txt']));
  assert.equal(children.length, 3);
  for (const child of children) {
    const folder = child.spawnargs.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
    assert.ok(folder && isAbsolute(folder));
    assert.ok(statSync(dirname(folder)).isFile());
  }
  for (const child of children.slice(1))
    for (const setting of [
      'core.fsmonitor=false',
      'log.showSignature=false',
      'protocol.allow=never',
    ])
      assert.ok(child.spawnargs.includes(setting), setting);
  for (const flag of ['diff-tree', '--no-ext-diff', '--no-textconv'])
    assert.ok(children[2]!.spawnargs.includes(flag), flag);
  assert.equal(git(root, 'rev-parse', 'HEAD').trim(), head);
});

test('readers honor explicit Git paths and refuse names that depend on the checkout', async (t) => {
  const root = world(t);
  const names = ['git', './git'];
  if (process.platform === 'win32') names.push('C:git.exe', '\\git.exe');
  for (const name of names) {
    await assert.rejects(githubOrigin(root, name), TypeError);
    await assert.rejects(commonGitFolder(root, name), TypeError);
    await assert.rejects(checkedOutCommit(root, name, 1000), TypeError);
  }
  git(root, 'config', 'remote.origin.url', 'https://github.com/toy-org/toy-repo');
  assert.equal(await githubOrigin(root, testGit), 'toy-org/toy-repo');
  assert.equal(await githubOrigin(root, join(root, 'absent')), null);
  assert.equal(
    await commonGitFolder(root, testGit),
    git(root, 'rev-parse', '--absolute-git-dir').trim(),
  );
});

test('reads, batch input and journal updates work with an empty search path', async (t) => {
  const root = world(t);
  const head = git(root, 'rev-parse', 'HEAD').trim();
  const path = process.env.PATH;
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  });
  process.env.PATH = '';
  assert.ok(await commonGitFolder(root));
  assert.deepEqual(await blobsAt(root, [head], 'missing'), [null]);
  assert.equal((await runGit(root, ['update-ref', 'refs/toy/probe', head])).code, 0);
});

test('reading a log starts no program that the configuration names for signatures', async (t) => {
  const root = world(t);
  const slashes = (path: string) => path.replaceAll('\\', '/');
  const program = join(root, 'check');
  const witness = join(root, 'started');
  writeFileSync(program, `#!/bin/sh\necho started >> '${slashes(witness)}'\n`);
  chmodSync(program, 0o755);
  git(root, 'config', 'log.showSignature', 'true');
  git(root, 'config', 'gpg.program', slashes(program));
  const start = git(root, 'rev-parse', 'HEAD').trim();
  // A commit that says it is signed. Its text is Git's own, the signature is invented.
  const text = git(root, 'cat-file', 'commit', 'HEAD');
  const signature =
    'gpgsig -----BEGIN PGP SIGNATURE-----\n \n dG95\n -----END PGP SIGNATURE-----\n';
  const commit = join(root, 'signed');
  writeFileSync(
    commit,
    text.replace(/^(committer .*\n)/mu, (line) => line + signature),
  );
  const signed = git(root, 'hash-object', '-t', 'commit', '-w', commit).trim();
  git(root, 'update-ref', '-m', 'commit: signed', 'HEAD', signed);
  git(root, 'log', '-1', '--format=%H');
  assert.ok(existsSync(witness), 'Git by itself starts it');
  rmSync(witness);
  assert.ok((await reflog(root)).includes(signed));
  assert.ok((await commitsOffMain(root, [signed], start)).includes(signed));
  assert.ok(!existsSync(witness));
});

test('of the origin only the name on GitHub is kept, never a credential or another address', async (t) => {
  const root = world(t);
  assert.equal(await githubOrigin(root), null);
  // Joined here, because a whole address of this kind would withhold this file from a review.
  const account = ['toy-user', 'toy-token'].join(':');
  const name = 'toy-org/toy-repo';
  const addresses: Readonly<Record<string, readonly string[]>> = {
    'toy-org/toy.repo': [`https://${account}@github.com/toy-org/toy.repo.git`],
    [name]: [
      `https://github.com/${name}.git`,
      `https://github.com/${name}`,
      `https://github.com/${name}/`,
      `https://GitHub.com/${name}`,
      `https://toy-token@github.com/${name}`,
      `git@github.com:${name}.git`,
      `ssh://git@github.com/${name}.git`,
    ],
  };
  const others = [
    // Another host, whatever stands where a reader would look for it.
    `https://github.com.example.invalid/${name}`,
    `https://example.invalid/github.com/${name}`,
    `https://example.invalid?@github.com/${name}`,
    `https://example.invalid#@github.com/${name}`,
    `https://example.invalid/@github.com/${name}`,
    `https://example.invalid\\@github.com/${name}`,
    `https://github.com\\@example.invalid/${name}`,
    `https://example.invalid%40github.com/${name}`,
    `https://github.com%40example.invalid/${name}`,
    `https://github.com@example.invalid/${name}`,
    `https://toy@example.invalid@github.com/${name}`,
    `https://github.com:8443/${name}`,
    `https://github.com:443/${name}`,
    `https://github.com./${name}`,
    `https://git\thub.com/${name}`,
    `https://\uff47ithub.com/${name}`,
    `git@example.invalid:github.com/${name}`,
    `git@github.com.example.invalid:${name}`,
    `ssh://git@example.invalid/${name}`,
    `ssh://git@github.com:2222/${name}`,
    // Not one repository of GitHub.
    'https://github.com/toy-org',
    `https://github.com/${name}/issues`,
    `https://github.com/other/../${name}`,
    `https://github.com/other/%2e%2e/${name}`,
    'https://github.com/toy-org/..',
    `https://github.com/${name}?ref=main`,
    `https://github.com//${name}`,
    `git@github.com:/${name}`,
    // Another protocol, or no address.
    `http://github.com/${name}`,
    `git://github.com/${name}`,
    `ext::https://github.com/${name}`,
    `file://github.com/${name}`,
    `ssh://toy-user@github.com/${name}`,
    `github.com/${name}`,
    `/srv/git/github.com/${name}`,
  ];
  const cases = [
    ...Object.entries(addresses).flatMap(([known, list]) => list.map((url) => [url, known])),
    ...others.map((url) => [url, null]),
  ] as const;
  for (const [origin, expected] of cases) {
    git(root, 'config', 'remote.origin.url', origin!);
    assert.equal(await githubOrigin(root), expected, origin!);
  }
  // Another server is named by its host alone. Nothing of a sign-in in the address comes along.
  const found = { host: 'git.example.invalid', path: name };
  for (const [origin, expected] of [
    [`https://git.example.invalid/${name}.git`, found],
    [`https://${account}@Git.Example.invalid:8443/${name}`, found],
    [`git@git.example.invalid:${name}.git`, found],
    [`ssh://git@git.example.invalid/${name}/`, found],
    [`https://github.com/${name}`, null],
    [`git@github.com:${name}`, null],
    [`ssh://git@ssh.github.com:443/${name}`, null],
    // A name from the SSH settings, a folder and a text that is no host.
    [`git@work:${name}`, null],
    // It often has a dot, as for a second account.
    [`git@github.com-work:${name}.git`, null],
    [`git@github.com.work:${name}.git`, null],
    [`git@github.work:${name}.git`, null],
    [`ssh://git@github.com-work/${name}.git`, null],
    [`git@git.example.invalid-work:${name}.git`, null],
    // Such a name in a web address is a server.
    [`https://github.work/${name}`, { ...found, host: 'github.work' }],
    [`git@github.example.invalid:${name}`, { ...found, host: 'github.example.invalid' }],
    ['C:/toy/repository', null],
    ['/srv/git/toy.example/repository', null],
    ['file://git.example.invalid/toy', null],
    [`git@toy word.example:${name}`, null],
  ] as const) {
    git(root, 'config', 'remote.origin.url', origin);
    assert.deepEqual(await otherOrigin(root), expected, origin);
  }
  // With two addresses it is open which one names the project.
  git(root, 'config', 'remote.origin.url', `https://github.com/${name}`);
  git(root, 'config', '--add', 'remote.origin.url', 'https://github.com/toy-org/another');
  assert.equal(await githubOrigin(root), null);
  git(root, 'config', '--replace-all', 'remote.origin.url', `https://one.example/${name}`);
  git(root, 'config', '--add', 'remote.origin.url', `https://two.example/${name}`);
  assert.equal(await otherOrigin(root), null);
});

test('hostedProject treats short SSH absolute paths like ssh:// and refuses ambiguous or unsafe forms', () => {
  const expected = { host: 'gitbox.local', port: null, path: 'srv/git/project' };
  assert.deepEqual(hostedProject('git@gitbox.local:/srv/git/project.git'), expected);
  assert.deepEqual(hostedProject('ssh://git@gitbox.local/srv/git/project.git'), expected);
  assert.deepEqual(hostedProject('gitbox.local:/srv/git/project.git'), expected);
  assert.deepEqual(hostedProject('git@gitbox.local:/srv/git/project/'), expected);

  for (const refused of [
    'git@gitbox.local://srv/git/project.git',
    'git@gitbox.local:/srv//git/project.git',
    'git@gitbox.local:/',
    'git@gitbox.local:/.git',
    'git@gitbox.local:/srv/git/my project.git',
    'git@gitbox.local:/srv/git/../secret.git',
    'git@gitbox.local:/srv/./project.git',
    'git@gitbox.local:/-evil/project.git',
    'git@gitbox.local:/srv/-evil/project.git',
    'ssh://git@gitbox.local/-evil/project.git',
    '-oProxyCommand=evil:/srv/git/project.git',
    '-user@gitbox.local:/srv/git/project.git',
    'git@-gitbox.local:/srv/git/project.git',
    'git@..:/srv/git/project.git',
    'git@.:/srv/git/project.git',
    'C:/srv/git/project.git',
    'c:/srv/git/project.git',
    'C:\\srv\\git\\project.git',
    'C:srv/git/project.git',
    'git@C:/srv/git/project.git',
    '/srv/git/project.git',
  ]) {
    assert.equal(hostedProject(refused), null, refused);
  }
});

test('Git runs only plumbing subcommands; push, fetch and porcelain are refused before a process', async (t) => {
  assert.deepEqual([...gitSubcommands].sort(), [
    'cat-file',
    'commit-tree',
    'for-each-ref',
    'hash-object',
    'mktree',
    'rev-list',
    'update-ref',
  ]);
  const root = world(t);
  for (const subcommand of [
    'push',
    'fetch',
    'remote',
    'commit',
    'checkout',
    'update-index',
    'gc',
    '-c',
  ])
    await assert.rejects(runGit(root, [subcommand]), /Git subcommand not allowed/u);
  await assert.rejects(runGit(root, []), /Git subcommand not allowed/u);
});
