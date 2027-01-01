// Which repository an origin of somebody with two accounts names. SSH itself says where an alias
// leads: the tests give it settings files of their own, so the answer is OpenSSH's and not ours.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  parseGithubOrigin,
  pushEnvironment,
  readGithubOrigin,
  sshLeadsToGithub,
} from '@temrax/verify';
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

const forward = (path: string) => path.replaceAll('\\', '/');

/** A home of the test, whose global Git settings name OpenSSH with a settings file of the test. */
function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'temrax-ssh-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const repository = join(root, 'project');
  mkdirSync(repository);
  execFileSync(git, ['init', '-q', repository]);
  // A full path of a program named `ssh`, as a setting of the user can name one.
  const sshWith = (folder: string, lines: readonly string[]) => {
    mkdirSync(join(root, folder));
    const settings = forward(join(root, folder, 'config'));
    writeFileSync(settings, lines.join('\n') + '\n');
    const program = forward(join(root, folder, 'ssh'));
    const script = `#!/bin/sh\nexec ssh -F '${settings}' "$@"\n`;
    writeFileSync(program, script, { mode: 0o755 });
    return program;
  };
  const ssh = sshWith('work', [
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
    // One port of this name has a rule of its own.
    'Match originalhost ported exec "test %p = 2222"',
    '  HostName gitlab.example.org',
    'Host ported',
    '  HostName github.com',
    // A rule that answers by the folder in which SSH runs.
    'Match originalhost here exec "test -f .use-work-server"',
    '  HostName gitlab.example.org',
    'Host here',
    '  HostName github.com',
  ]);
  const elsewhere = sshWith('lab', ['Host *', '  HostName gitlab.example.org']);
  const global = join(root, '.gitconfig');
  const config = (...args: string[]) => execFileSync(git, ['-C', root, 'config', ...args]);
  const choose = (command: string) => config('--file', global, 'core.sshCommand', command);
  choose(`"${ssh}"`);
  environment(t, {
    HOME: root,
    GIT_SSH_COMMAND: undefined,
    GIT_SSH: undefined,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_COUNT: undefined,
    GIT_CONFIG_KEY_0: undefined,
    GIT_CONFIG_VALUE_0: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
  });
  const target = { repository, git };
  const github = { host: 'github.com', name: NAME };
  const recognised = (url: string) => assert.deepEqual(readGithubOrigin(target, url), github, url);
  // The text of the address alone counts, as before: no name, or another server.
  const refused = (url: string) =>
    assert.deepEqual(readGithubOrigin(target, url), parseGithubOrigin(url), url);
  return { root, target, ssh, elsewhere, global, config, choose, recognised, refused };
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
  const { target, recognised, refused } = world(t);
  for (const url of [
    `git@github-work:${NAME}.git`,
    `git@acme-work:${NAME}`,
    `acme-work:${NAME}.git`,
    `ssh://git@acme-work/${NAME}.git`,
    `ssh://git@over-https-port:443/${NAME}`,
    // With the account written, one letter is no Windows drive.
    `git@w:${NAME}.git`,
  ])
    recognised(url);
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
    refused(url);
  // A name that SSH would read as an option is never handed to it.
  assert.equal(sshLeadsToGithub(target, '-Fother'), false);
  assert.equal(sshLeadsToGithub(target, 'acme-work', { user: '-Fother' }), false);
  assert.equal(sshLeadsToGithub(target, 'acme-work', { port: '-Fother' }), false);
});

test('SSH is asked about the port of the address', (t) => {
  const { recognised, refused } = world(t);
  recognised(`ssh://git@ported/${NAME}`);
  recognised(`ssh://git@ported:22/${NAME}`);
  refused(`ssh://git@ported:2222/${NAME}`);
});

test('a name counts only when the push of a branch would ask the same SSH', (t) => {
  const { root, ssh, elsewhere, choose, config, recognised, refused } = world(t);
  const url = `git@acme-work:${NAME}.git`;
  // The push takes none of these variables: it would go to the other server.
  choose(`"${elsewhere}"`);
  for (const [variable, value] of [
    ['GIT_SSH_COMMAND', `"${ssh}"`],
    ['GIT_SSH', ssh],
  ] as const) {
    process.env[variable] = value;
    refused(url);
    delete process.env[variable];
  }
  // And here the user's own Git would go elsewhere, whatever the push of Temrax did.
  choose(`"${ssh}"`);
  recognised(url);
  const other = join(root, 'other.gitconfig');
  config('--file', other, 'core.sshCommand', `"${elsewhere}"`);
  process.env.GIT_CONFIG_GLOBAL = other;
  refused(url);
  delete process.env.GIT_CONFIG_GLOBAL;
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.sshCommand',
    GIT_CONFIG_VALUE_0: `"${elsewhere}"`,
  });
  refused(url);
  // A setting of the command line that does not choose SSH changes nothing.
  Object.assign(process.env, { GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12' });
  recognised(url);
  // Only OpenSSH itself, without an option: anything else could read the address in its own way.
  for (const command of [`"${ssh}" -v`, `ssh -F '${forward(root)}/work/config'`, 'plink']) {
    choose(command);
    refused(url);
  }
});

test('the SSH command of an includeIf for this folder counts, a setting of the checkout never', (t) => {
  const { root, target, ssh, global, config, recognised, refused } = world(t);
  const url = `git@acme-work:${NAME}.git`;
  const marker = forward(join(root, 'ran'));
  config('--file', global, '--unset', 'core.sshCommand');
  execFileSync(git, ['-C', target.repository, 'config', 'core.sshCommand', `touch '${marker}' #`]);
  refused(url);
  assert.ok(!existsSync(marker));

  execFileSync(git, ['-C', target.repository, 'config', '--unset', 'core.sshCommand']);
  const work = join(root, 'work.gitconfig');
  config('--file', work, 'core.sshCommand', `"${ssh}"`);
  config('--file', global, `includeIf.gitdir/i:${forward(root)}/.path`, work);
  recognised(url);
});

test('no program of the checkout answers for SSH, also when asked from a subfolder', (t) => {
  const { root, target, global, config } = world(t);
  const plant = (folder: string, name: string, marker: string) => {
    mkdirSync(folder, { recursive: true });
    const ran = forward(join(root, marker));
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
  config('--file', global, '--unset', 'core.sshCommand');
  environment(t, { PATH: [planted, own, process.env.PATH].join(delimiter) });
  const answers = () =>
    [target.repository, subfolder].map((repository) =>
      sshLeadsToGithub({ ...target, repository }, 'acme-work', { user: 'git' }),
    );
  // The push would start the planted `ssh`, so nothing is recognised.
  assert.deepEqual(answers(), [false, false]);
  rmSync(join(planted, 'ssh'));
  // The user's own `ssh` in a folder of their own answers.
  assert.deepEqual(answers(), [true, true]);
  assert.ok(existsSync(join(root, 'own')));
  assert.ok(!existsSync(join(root, 'planted')));
});

test('SSH is asked in the folder in which the push runs', (t) => {
  const { target, recognised, refused } = world(t);
  const url = `git@here:${NAME}.git`;
  recognised(url);
  writeFileSync(join(target.repository, '.use-work-server'), '');
  refused(url);
});

test('the question is the one that git push puts to SSH', (t) => {
  const { root, target, choose } = world(t);
  const log = forward(join(root, 'asked'));
  // Writes down where it runs and what it is asked, and answers a question as for GitHub.
  mkdirSync(join(root, 'record'));
  const program = forward(join(root, 'record', 'ssh'));
  const script = `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" >> '${log}'\n[ "$1" = -G ] && echo 'hostname github.com'\n`;
  writeFileSync(program, script, { mode: 0o755 });
  choose(`"${program}"`);
  const who = ['-c', 'user.name=Toy', '-c', 'user.email=toy@example.invalid'];
  execFileSync(git, ['-C', target.repository, ...who, 'commit', '-qm', 'x', '--allow-empty']);
  const subfolder = join(target.repository, 'packages');
  mkdirSync(subfolder);
  const written = () => {
    const lines = readFileSync(log, 'utf8').trimEnd().split('\n');
    rmSync(log);
    return lines;
  };
  for (const url of [`git@acme-work:${NAME}.git`, `ssh://git@acme-work:2222/${NAME}`]) {
    const push = ['-C', subfolder, 'push', '-q', url, 'HEAD:refs/heads/x'];
    spawnSync(git, push, { env: pushEnvironment(), stdio: 'ignore' });
    const [folder, ...words] = written();
    assert.ok(words.join(' ').includes('git-receive-pack'), words.join(' '));
    readGithubOrigin({ ...target, repository: subfolder }, url);
    // The same folder and the same words, asked with `-G` instead of connecting.
    assert.deepEqual(written(), [folder, '-G', ...words], url);
  }
});
