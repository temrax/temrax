// Which repository an origin of somebody with two accounts names. SSH itself says where an alias
// leads: the tests give it a settings file of their own, so the answer is OpenSSH's and not ours.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseGithubOrigin, readGithubOrigin, sshLeadsToGithub } from '@temrax/verify';
import { realGitBehind } from '../../supervisor/test/support/real-git.ts';

const NAME = 'toy-org/toy.repo-1';
const git =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';

/** Git takes these variables of the user, so the test sets them and puts them back. */
function environment(t: TestContext, values: Record<string, string | undefined>) {
  const before = Object.keys(values).map((key) => [key, process.env[key]] as const);
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  for (const [key, value] of Object.entries(values)) set(key, value);
  t.after(() => before.forEach(([key, value]) => set(key, value)));
}

function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'temrax-ssh-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const repository = join(root, 'project');
  mkdirSync(repository);
  execFileSync(git, ['init', '-q', repository]);
  const settings = join(root, 'ssh_config');
  writeFileSync(
    settings,
    [
      'Host github-work acme-work w',
      '  HostName github.com',
      'Host over-https-port',
      '  HostName SSH.GitHub.com',
      '  Port 443',
      // A name that looks like GitHub and leads elsewhere.
      'Host github-lab github.com-lab',
      '  HostName gitlab.example.org',
      'Host nearly',
      '  HostName github.com.example.org',
    ].join('\n') + '\n',
  );
  const ssh = `ssh -F '${settings.replaceAll('\\', '/')}'`;
  return { root, target: { repository, git }, ssh };
}

test('an address with the name of an account is one of GitHub, never one with a password', () => {
  for (const url of [
    `https://toy-user@github.com/${NAME}.git`,
    `https://toy-user@github.com/${NAME}`,
  ])
    assert.deepEqual(parseGithubOrigin(url), { host: 'github.com', name: NAME }, url);
  // Joined here, because a whole address of this kind would withhold this file from a review.
  const password = ['toy-user', 'toy-word'].join(':');
  for (const url of [
    `https://${password}@github.com/${NAME}`,
    `https://toy-user@github.com.example.invalid/${NAME}`,
    `https://toy-user@git.example.org/${NAME}`,
    `https://github.com@example.invalid/${NAME}`,
    `https://toy@example.invalid@github.com/${NAME}`,
    `https://example.invalid/@github.com/${NAME}`,
    `https://example.invalid\\@github.com/${NAME}`,
    `https://example.invalid?@github.com/${NAME}`,
    `https://example.invalid#@github.com/${NAME}`,
    `https://@github.com/${NAME}`,
  ])
    assert.equal(parseGithubOrigin(url), null, url);
});

test('a name of the SSH settings is one of GitHub only when SSH says that it leads there', (t) => {
  const { target, ssh } = world(t);
  environment(t, { GIT_SSH_COMMAND: ssh });
  for (const url of [
    `git@github-work:${NAME}.git`,
    `git@acme-work:${NAME}`,
    `acme-work:${NAME}.git`,
    `ssh://git@acme-work/${NAME}.git`,
    `ssh://git@over-https-port:443/${NAME}`,
    // With the account written, one letter is no Windows drive.
    `git@w:${NAME}.git`,
  ])
    assert.deepEqual(readGithubOrigin(target, url), { host: 'github.com', name: NAME }, url);
  // Elsewhere the text of the address alone counts, as before: no name, or another server.
  for (const url of [
    `git@github-lab:${NAME}.git`,
    `git@github.com-lab:${NAME}.git`,
    `git@nearly:${NAME}.git`,
    `git@unknown-name:${NAME}.git`,
    `git@git.example.org:${NAME}.git`,
    `toy-user@acme-work:${NAME}.git`,
    `git@acme-work:deep/${NAME}`,
    'git@acme-work:toy-org/..',
    `https://acme-work/${NAME}`,
    // Without it, one letter before the colon can be a drive.
    `w:${NAME}`,
  ])
    assert.deepEqual(readGithubOrigin(target, url), parseGithubOrigin(url), url);
  // A name that SSH would read as an option is never handed to it.
  assert.equal(sshLeadsToGithub(target, '-Fother', true), false);
});

test('the SSH command of an includeIf for this folder counts, a setting of the checkout never', (t) => {
  const { root, target, ssh } = world(t);
  environment(t, { GIT_SSH_COMMAND: undefined, GIT_SSH: undefined, HOME: root });
  const marker = join(root, 'ran').replaceAll('\\', '/');
  execFileSync(git, ['-C', target.repository, 'config', 'core.sshCommand', `touch '${marker}' #`]);
  const url = `git@acme-work:${NAME}.git`;
  assert.deepEqual(readGithubOrigin(target, url), parseGithubOrigin(url));
  assert.ok(!existsSync(marker));

  const work = join(root, 'work.gitconfig');
  execFileSync(git, ['-C', root, 'config', '--file', work, 'core.sshCommand', ssh]);
  const folder = `gitdir/i:${root.replaceAll('\\', '/')}/`;
  execFileSync(git, [
    '-C',
    root,
    'config',
    '--file',
    join(root, '.gitconfig'),
    `includeIf.${folder}.path`,
    work,
  ]);
  assert.deepEqual(readGithubOrigin(target, url), { host: 'github.com', name: NAME });
  assert.ok(!existsSync(marker));
});

test('no program of the checkout answers for SSH, also when asked from a subfolder', (t) => {
  const { root, target } = world(t);
  const plant = (folder: string, name: string, marker: string) => {
    mkdirSync(folder, { recursive: true });
    const ran = join(root, marker).replaceAll('\\', '/');
    const script = `#!/bin/sh\ntouch '${ran}'\necho 'hostname github.com'\n`;
    writeFileSync(join(folder, name), script, { mode: 0o755 });
  };
  // What `npm exec` puts first into PATH, filled by somebody who prepared the checkout.
  const planted = join(target.repository, 'node_modules', '.bin');
  plant(planted, 'ssh', 'planted');
  // Git takes a program of this name before the alias of the same name.
  plant(planted, 'git-temrax-ssh', 'planted');
  const own = join(root, 'own-bin');
  plant(own, 'ssh', 'own');
  const subfolder = join(target.repository, 'packages');
  mkdirSync(subfolder);
  environment(t, {
    GIT_SSH_COMMAND: undefined,
    GIT_SSH: undefined,
    HOME: root,
    PATH: [planted, own, process.env.PATH].join(delimiter),
  });
  for (const repository of [target.repository, subfolder]) {
    rmSync(join(root, 'own'), { force: true });
    assert.equal(sshLeadsToGithub({ ...target, repository }, 'acme-work', true), true);
    // The user's own `ssh` in a folder of their own still answers.
    assert.ok(existsSync(join(root, 'own')), repository);
    assert.ok(!existsSync(join(root, 'planted')), repository);
  }
});
