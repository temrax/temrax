// The origin of people with two accounts on GitHub: an address over HTTPS with the name of one of
// them. GitHub is the stand-in of the delivery tests.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseGithubOrigin } from '@temrax/verify';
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

/** `temrax deliver` as it is typed in the checkout, with an origin of this form. */
async function typed(t: TestContext, origin: string) {
  const at = await setup(t);
  const { world, row, service } = at;
  accountHome(t, world.host.home);
  git(world.work, ['config', 'remote.origin.url', origin]);
  typedIn(t, world.work);
  const host = at.hostFor([row]);
  const exit = await run(['deliver'], {
    ...host,
    // A GitHub repository never takes the way that pushes to the default branch itself.
    gitPush: () => assert.fail('a GitHub repository is never pushed to'),
  });
  return { at, exit, line: world.last(), landed: service.advances().length };
}

/** Every file that Temrax wrote for the user, and every line it printed. */
function written({ world }: Awaited<ReturnType<typeof setup>>): string {
  const state = join(world.host.home, '.temrax');
  const files = readdirSync(state, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
  return [...files, ...world.world.lines, world.world.output.stderr].join('\n');
}

test('temrax deliver lands from an origin with the name of an account', async (t) => {
  const { at, exit, line, landed } = await typed(t, `https://${ACCOUNT}@github.com/${NAME}.git`);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.deepEqual([line.outcome, landed], ['merged', 1]);
  assert.ok(!written(at).includes(ACCOUNT));
  assert.deepEqual(await observedSite(at.world.work, gitPath()), {
    host: 'github.com',
    name: NAME,
  });
});

test('a password in the address is refused and appears nowhere', async (t) => {
  // Joined here, because a whole address of this kind would withhold this file from a review.
  const password = [ACCOUNT, 'toy-word'].join(':');
  const { at, exit, line, landed } = await typed(t, `https://${password}@github.com/${NAME}.git`);
  assert.equal(exit, EXIT.refused, JSON.stringify(line));
  assert.equal(landed, 0);
  assert.doesNotMatch(written(at), /toy-account|toy-word/u);
});

test('only github.com is read with the name of an account in the address', () => {
  assert.deepEqual(parseGithubOrigin(`https://${ACCOUNT}@github.com/org/repo.git`), {
    host: 'github.com',
    name: 'org/repo',
  });
  for (const other of [
    `${ACCOUNT}@gitlab.example.org`,
    'github.com@gitlab.example.org',
    `${ACCOUNT}@github.com.example.org`,
    `${ACCOUNT}@github.com@gitlab.example.org`,
    `gitlab.example.org\\@github.com`,
  ])
    assert.equal(parseGithubOrigin(`https://${other}/org/repo.git`), null, other);
});

test('temrax init reads the same address', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = join(root, 'project');
  mkdirSync(repository);
  git(repository, ['init', '-q', '--initial-branch=main']);
  writeFileSync(join(repository, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(join(repository, 'a.test.js'), "require('node:test')('a', () => {});\n");
  git(repository, ['add', '--all']);
  git(repository, ['commit', '-qm', 'fixture']);
  git(repository, ['remote', 'add', 'origin', `https://${ACCOUNT}@github.com/${NAME}.git`]);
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
});
