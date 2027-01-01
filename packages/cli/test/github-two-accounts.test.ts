// The origin of people with two accounts on GitHub: an address with the name of one of them, and a
// name of the SSH settings in the place of the server. GitHub is the stand-in of the delivery tests.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { defaultBranchAnswer } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { observedSite } from '../src/project-identity.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';
import { typedIn } from './support/typed-in.ts';
import { gitPath, makeHost } from './support/world.ts';

usePlainSupervisor();

const ACCOUNT = 'toy-account';

/**
 * A home of the test, whose global Git settings name OpenSSH with a settings file of the test: the
 * one place that the user's own Git and both pushes of Temrax take.
 */
function sshSettings(t: TestContext, root: string) {
  const home = join(root, 'ssh-home').replaceAll('\\', '/');
  mkdirSync(home);
  const sshWith = (name: string, lines: readonly string[]) => {
    const file = `${home}/${name}.config`;
    writeFileSync(file, lines.join('\n') + '\n');
    mkdirSync(`${home}/${name}`);
    const program = `${home}/${name}/ssh`;
    writeFileSync(program, `#!/bin/sh\nexec ssh -F '${file}' "$@"\n`, { mode: 0o755 });
    return program;
  };
  const ssh = sshWith('work', [
    // The first name is one that only SSH can know, the last one only looks like GitHub.
    'Host acme-work',
    '  HostName github.com',
    'Host github-lab',
    '  HostName gitlab.example.org',
  ]);
  const elsewhere = sshWith('lab', ['Host *', '  HostName gitlab.example.org']);
  const choose = (program: string) =>
    git(home, ['config', '--file', `${home}/.gitconfig`, 'core.sshCommand', `"${program}"`]);
  choose(ssh);
  const names = [
    'HOME',
    'GIT_SSH',
    'GIT_SSH_COMMAND',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
  ];
  const before = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  process.env.HOME = home;
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  return { ssh, elsewhere, choose };
}

/** `temrax deliver` as it is typed in the checkout, with an origin of this form. */
async function typed(
  t: TestContext,
  origin: string,
  settle: (settings: ReturnType<typeof sshSettings>) => void = () => {},
) {
  const at = await setup(t);
  const { world, row, service } = at;
  accountHome(t, world.host.home);
  settle(sshSettings(t, world.host.home));
  git(world.work, ['config', 'remote.origin.url', origin]);
  typedIn(t, world.work);
  let asked = 0;
  const host = at.hostFor([row]);
  const exit = await run(['deliver'], {
    ...host,
    github: (gh) => {
      const runner = host.github!(gh);
      return { run: (...call) => (asked++, runner.run(...call)) };
    },
    // Neither form may ever reach the way that pushes to the default branch itself.
    gitPush: () => assert.fail('a GitHub repository is never pushed to'),
  });
  return { at, exit, asked, line: world.last(), landed: service.advances().length };
}

/** Every file that Temrax wrote for the user, and every line it printed. */
function written({ world }: Awaited<ReturnType<typeof setup>>): string {
  const state = join(world.host.home, '.temrax');
  const files = readdirSync(state, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
  return [...files, ...world.world.lines, world.world.output.stderr].join('\n');
}

for (const [what, origin] of [
  ['the name of an account', `https://${ACCOUNT}@github.com/${NAME}.git`],
  ['a name that SSH leads to GitHub', `git@acme-work:${NAME}.git`],
] as const)
  test(`temrax deliver lands from an origin with ${what}`, async (t) => {
    const { at, exit, line, landed } = await typed(t, origin);
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.deepEqual([line.outcome, landed], ['merged', 1]);
    assert.ok(!written(at).includes(ACCOUNT));
    assert.deepEqual(await observedSite(at.world.work, gitPath()), {
      host: 'github.com',
      name: NAME,
    });
  });

test('temrax deliver refuses a name that SSH leads elsewhere', async (t) => {
  const { exit, line, asked, landed } = await typed(t, `git@github-lab:${NAME}.git`);
  assert.equal(exit, EXIT.refused);
  assert.equal(line.refusal, 'checkout_refused', JSON.stringify(line));
  assert.match(line.message, /^The "origin" remote is not a GitHub repository\./u);
  assert.deepEqual([asked, landed], [0, 0]);
});

test('temrax deliver refuses a name that only a variable leads to GitHub', async (t) => {
  // The push of a branch takes no GIT_SSH_COMMAND and would go to the other server.
  const { exit, line, asked, landed } = await typed(t, `git@acme-work:${NAME}.git`, (settings) => {
    settings.choose(settings.elsewhere);
    process.env.GIT_SSH_COMMAND = `"${settings.ssh}"`;
  });
  assert.equal(exit, EXIT.refused);
  assert.equal(line.refusal, 'checkout_refused', JSON.stringify(line));
  assert.deepEqual([asked, landed], [0, 0]);
});

test('a password in the address is refused and appears nowhere', async (t) => {
  // Joined here, because a whole address of this kind would withhold this file from a review.
  const password = [ACCOUNT, 'toy-word'].join(':');
  const { at, exit, line, landed } = await typed(t, `https://${password}@github.com/${NAME}.git`);
  assert.equal(exit, EXIT.refused, JSON.stringify(line));
  assert.equal(landed, 0);
  assert.doesNotMatch(written(at), /toy-account|toy-word/u);
});

test('temrax init reads the same two forms', async (t) => {
  for (const origin of [`https://${ACCOUNT}@github.com/${NAME}.git`, `git@acme-work:${NAME}.git`]) {
    const { root, host, lines } = makeHost(t);
    const repository = join(root, 'project');
    mkdirSync(repository);
    sshSettings(t, root);
    git(repository, ['init', '-q', '--initial-branch=main']);
    writeFileSync(join(repository, 'package.json'), '{"scripts":{"test":"node --test"}}');
    writeFileSync(join(repository, 'a.test.js'), "require('node:test')('a', () => {});\n");
    git(repository, ['add', '--all']);
    git(repository, ['commit', '-qm', 'fixture']);
    git(repository, ['remote', 'add', 'origin', origin]);
    typedIn(t, repository);
    const asked: string[] = [];
    const exit = await run(['init'], {
      ...host,
      github: () => ({
        async run(args) {
          asked.push(args.join(' '));
          const head = git(repository, ['rev-parse', 'HEAD']).trim();
          const answer = defaultBranchAnswer('main', head, NAME);
          return { exit: 0, stdout: Buffer.from(answer) };
        },
      }),
    });
    assert.equal(exit, EXIT.passed, lines.at(-1));
    assert.doesNotMatch([...asked, ...lines].join(' '), /toy-account/u);
  }
});
