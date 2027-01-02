// How a landing's result travels to the project's own Git server and back, with real Git.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sharedAnswers } from '@temrax/observer';
import type { SharedResult } from '@temrax/schema/governance';
import { addSharedResults, readSharedResults, sha256, sharedResultRef } from '@temrax/verify';
import {
  exchangeSharedResults,
  githubServer,
  gitServer,
  notSharedYet,
  sharedSentence,
} from '../src/shared-results.ts';
import type { PushOrigin } from '../src/git-push.ts';
import { git } from './support/gate-world.ts';
import { sharedResult, sharedServer } from './support/shared-server.ts';
import { gitPath, makeHost } from './support/world.ts';

const GIT = gitPath();
const ORIGIN: PushOrigin = {
  url: 'https://git.example/team/app.git',
  protocol: 'https',
  host: 'git.example',
  port: null,
  path: 'team/app',
  displayHost: 'git.example',
};
const byLanded = (results: readonly SharedResult[]) =>
  results.map(({ landed }) => landed[0]).sort();

function world(t: TestContext, step?: Parameters<typeof sharedServer>[1]) {
  const { host, root } = makeHost(t);
  const server = sharedServer(root, step);
  const clone = (name: string) => {
    const repository = join(root, name);
    mkdirSync(repository);
    git(repository, ['init', '--quiet', '--initial-branch', 'main']);
    return { repository, git: GIT };
  };
  const here = { ...host, gitPush: server.gitPush };
  const line = gitServer(here, GIT, ORIGIN);
  const exchange = (repo: ReturnType<typeof clone>, own: readonly SharedResult[] = [], by = line) =>
    exchangeSharedResults(here, repo, by, own, 'sha1');
  const onServer = () => readSharedResults({ repository: server.bare, git: GIT });
  return { root, host: here, server, clone, exchange, onServer };
}

test('a result reaches the server once, and a fresh clone holds it after one fetch', async (t) => {
  const { server, clone, exchange, onServer } = world(t);
  const [lea, eva] = [clone('lea'), clone('eva')];
  assert.equal(await exchange(eva), null, 'nobody has shared anything yet');
  assert.deepEqual(await readSharedResults(eva), { tip: null, results: [], unreadable: false });
  const own = [sharedResult('1'), sharedResult('2')];
  assert.equal(await exchange(lea, own), null);
  assert.equal(await exchange(lea, own), null);
  assert.equal(server.calls.filter((call) => call === 'push').length, 1);
  assert.equal(await exchange(eva), null);
  for (const repo of [lea, eva]) {
    const { tip, results, unreadable } = await readSharedResults(repo);
    assert.deepEqual([tip, unreadable], [(await onServer()).tip, false]);
    assert.deepEqual(byLanded(results), ['1', '2']);
  }
  // No account, no computer and no other ref travels.
  const log = git(server.bare, ['log', '--format=%an <%ae> %cn <%ce> %B', sharedResultRef]);
  const store = 'Temrax verify <verify@temrax.invalid>';
  assert.equal(log.trim(), `${store} ${store} temrax shared-result`);
  assert.equal(git(server.bare, ['for-each-ref', '--format=%(refname)']), sharedResultRef);
  git(server.bare, ['update-ref', '-d', sharedResultRef]);
  assert.equal(await exchange(eva), null);
  assert.equal((await readSharedResults(eva)).tip, null, 'a copy of a ref that is gone');
});

test('two computers that share at the same moment both keep their result', async (t) => {
  let meanwhile: (() => Promise<unknown>) | undefined;
  const { server, clone, exchange, onServer } = world(t, async (call) => {
    const now = call === 'push' ? meanwhile : undefined;
    if (now) meanwhile = undefined;
    await now?.();
  });
  const [lea, nils] = [clone('lea'), clone('nils')];
  meanwhile = () => exchange(nils, [sharedResult('2')]);
  assert.equal(await exchange(lea, [sharedResult('1')]), null);
  assert.deepEqual(byLanded((await onServer()).results), ['1', '2']);
  assert.equal(server.calls.filter((call) => call === 'push').length, 3);
  assert.deepEqual(byLanded((await readSharedResults(lea)).results), ['1', '2']);
});

test('a report that somebody else wrote about a landing never stands in for the own one', async (t) => {
  const { server, clone, exchange, onServer } = world(t);
  const [lea, other] = [clone('lea'), clone('other')];
  const criteria = { ...sharedResult('1').criteria, open: 1 };
  assert.equal(await exchange(other, [sharedResult('1')]), null);
  assert.equal(await exchange(lea, [sharedResult('1', { criteria })]), null);
  const { results } = await onServer();
  assert.deepEqual(results.map((result) => result.criteria.open).sort(), [0, 1]);
  const line = [{ commit: '0'.repeat(40), tree: 'e'.repeat(40) }];
  const landed = { commit: '1'.repeat(40), tree: 'f'.repeat(40) };
  assert.equal(sharedAnswers([...line, landed], results)[0]!.state, 'open');
  // The same report from a newer Temrax is no other one.
  const pushes = server.calls.filter((call) => call === 'push').length;
  assert.equal(await exchange(lea, [sharedResult('1', { criteria, temrax: '2.0.1' })]), null);
  assert.equal(server.calls.filter((call) => call === 'push').length, pushes);
});

test('a server that always moves ends after three attempts and loses nothing', async (t) => {
  let next = 2;
  let inside = false;
  const { server, clone, exchange, onServer } = world(t, async (call) => {
    if (call !== 'push' || inside) return;
    inside = true;
    await exchange(clone(`other-${next}`), [sharedResult(String(next++))]);
    inside = false;
  });
  const lea = clone('lea');
  assert.equal(await exchange(lea, [sharedResult('1')]), 'refused');
  assert.equal(server.calls.filter((call) => call === 'push').length, 6);
  assert.deepEqual(byLanded((await onServer()).results), ['2', '3', '4']);
});

test('a refused ref, a silent server and a missing sign-in leave the clone as it was', async (t) => {
  const own = [sharedResult('1')];
  const refusing = world(t);
  const hook = join(refusing.server.bare, 'hooks', 'update');
  mkdirSync(join(refusing.server.bare, 'hooks'), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/heads/*) exit 0;; esac\nexit 1\n');
  chmodSync(hook, 0o755);
  const lea = refusing.clone('lea');
  assert.equal(await refusing.exchange(lea, own), 'refused');
  assert.equal((await readSharedResults(lea)).tip, null);

  for (const [stderr, exit, trouble] of [
    ['', null, 'no_answer'],
    ["fatal: unable to access 'https://git.example/': Could not resolve host", 128, 'no_answer'],
    ['fatal: unable to access: The requested URL returned error: 403', 128, 'refused'],
    ['remote: Permission to team/app.git denied to somebody.', 128, 'refused'],
    [
      "fatal: could not read Username for 'https://git.example': terminal prompts disabled",
      128,
      'sign_in',
    ],
    ['fatal: Authentication failed for the repository', 128, 'sign_in'],
    ['remote: HTTP Basic: Access denied', 1, 'sign_in'],
  ] as const)
    for (const at of ['fetch', 'push']) {
      const answer = { exit, stdout: '', stderr };
      const silent = world(t, (call) => (call === at ? answer : undefined));
      const repo = silent.clone('lea');
      assert.equal(await silent.exchange(repo, own), trouble, `${at}: ${stderr}`);
      assert.equal(silent.server.calls.filter((call) => call === at).length, 1, 'no second try');
      assert.equal((await readSharedResults(repo)).tip, null);
    }
});

test('a chain of another form is not read and gets nothing on top, a bad record is left out', async (t) => {
  const { server, clone, exchange, onServer } = world(t);
  const lea = clone('lea');
  assert.equal(await exchange(lea, [sharedResult('1')]), null);
  const tip = (await onServer()).tip!;
  const bad = '{"kind":"shared-result","landed":"1","verdict":"Verified"}';
  const digest = sha256(bad);
  const blob = git(server.bare, ['hash-object', '-w', '--stdin'], bad);
  const tree = git(
    server.bare,
    ['mktree'],
    `${git(server.bare, ['ls-tree', tip])}\n100644 blob ${blob}\t${digest}\n`,
  );
  const commit = (who: string) => {
    const by = `${who} 1798900000 +0000`;
    const text = `tree ${tree}\nparent ${tip}\nauthor ${by}\ncommitter ${by}\n\ntemrax shared-result\n`;
    return git(server.bare, ['hash-object', '-t', 'commit', '-w', '--stdin'], text);
  };
  git(server.bare, [
    'update-ref',
    sharedResultRef,
    commit('Temrax verify <verify@temrax.invalid>'),
  ]);
  const eva = clone('eva');
  assert.equal(await exchange(eva), null);
  const read = await readSharedResults(eva);
  assert.deepEqual([byLanded(read.results), read.unreadable], [['1'], true]);

  const stranger = commit('Somebody <somebody@example.invalid>');
  git(server.bare, ['update-ref', sharedResultRef, stranger]);
  assert.equal(await exchange(clone('nils'), [sharedResult('2')]), 'unreadable');
  assert.equal(git(server.bare, ['rev-parse', sharedResultRef]), stranger);
});

test('a checkout whose settings start a program asks no server', async (t) => {
  const { server, clone, exchange } = world(t);
  const lea = clone('lea');
  git(lea.repository, ['config', 'core.sshCommand', 'invented-program']);
  assert.equal(await exchange(lea, [sharedResult('1')]), 'local');
  assert.deepEqual(server.calls, []);
});

test('a ref of that name with something else in it stays as it is, here and on the server', async (t) => {
  const { server, clone, exchange } = world(t);
  const stranger = (folder: string) => {
    const tree = git(folder, ['mktree'], '');
    const who = ['-c', 'user.name=Somebody', '-c', 'user.email=somebody@example.invalid'];
    const commit = git(folder, [...who, 'commit-tree', tree, '-m', 'Our own notes']);
    git(folder, ['update-ref', sharedResultRef, commit]);
    return commit;
  };
  const lea = clone('lea');
  const here = stranger(lea.repository);
  assert.equal(await exchange(lea, [sharedResult('1')]), 'local');
  assert.deepEqual(server.calls, []);
  assert.equal(git(lea.repository, ['rev-parse', sharedResultRef]), here);
  const there = stranger(server.bare);
  const eva = clone('eva');
  assert.equal(await exchange(eva, [sharedResult('1')]), 'unreadable');
  assert.equal(git(server.bare, ['rev-parse', sharedResultRef]), there);
  assert.equal((await readSharedResults(eva)).tip, null);
});

test('a computer that cannot prepare the exchange answers, and nothing is thrown at a delivery', async (t) => {
  const { host, server, clone } = world(t);
  const lea = clone('lea');
  const homeless = { ...host, home: join(host.home, 'missing') };
  const line = gitServer(host, GIT, ORIGIN);
  const own = [sharedResult('1')];
  assert.equal(await exchangeSharedResults(homeless, lea, line, own, 'sha1'), 'local');
  const broken = { ...host, gitPush: () => ({ run: () => Promise.reject(new Error('no Git')) }) };
  assert.equal(await exchangeSharedResults(broken, lea, line, own, 'sha1'), 'local');
  assert.deepEqual(server.calls, []);
});

test('no line to a server ever asks for a sign-in', async (t) => {
  const { root, host } = makeHost(t);
  const asked = join(root, 'asked');
  const program = join(root, 'askpass');
  writeFileSync(program, `#!/bin/sh\necho yes > '${asked.replaceAll('\\', '/')}'\necho secret\n`);
  chmodSync(program, 0o755);
  const askpass = { GIT_ASKPASS: program, SSH_ASKPASS: program, SSH_ASKPASS_REQUIRE: 'force' };
  const environment = { ...host.environment, ...askpass, DISPLAY: ':0' };
  const before = Object.entries(askpass).map(([name]) => [name, process.env[name]] as const);
  Object.assign(process.env, askpass);
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const fill = (args: readonly string[], env: NodeJS.ProcessEnv) =>
    new Promise<unknown>((resolve) => {
      const call = ['-C', root, ...args, 'credential', 'fill'];
      const child = execFile(GIT, call, { env, timeout: 20_000 }, (error) => resolve(error));
      child.stdin!.end('protocol=https\nhost=git.example\n\n');
    });
  for (const line of [
    gitServer({ environment }, GIT, ORIGIN),
    githubServer(undefined, 'example/app', 'github.com'),
  ]) {
    const started = Date.now();
    assert.notEqual(await fill(line.args(root, []), line.env), null);
    assert.ok(Date.now() - started < 15_000, 'it waited for an answer');
    assert.equal(existsSync(asked), false);
  }
  const ssh = gitServer(host, GIT, {
    ...ORIGIN,
    url: 'ssh://git@git.example/app',
    protocol: 'ssh',
  });
  assert.ok(
    ssh.args(root, ['fetch']).some((arg) => /^core\.sshCommand=.*BatchMode=yes/u.test(arg)),
  );
  // The control: the same program does answer a Git that is allowed to ask.
  const allowed = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  await fill([], allowed);
  assert.equal(existsSync(asked), true);
});

test('the sentence says who reported it, and a missing result is no verdict', () => {
  const said = (changes: Partial<SharedResult>, unreadable = false) => {
    const result = sharedResult('1', changes);
    return sharedSentence({ commit: result.landed, state: 'verified', result }, 'main', unreadable);
  };
  const criteria = sharedResult('1').criteria;
  assert.equal(
    said({ criteria: { ...criteria, test: 4, dropped: 1, changed: 2 } }),
    '1111111, the newest change on main, was reported as Verified by the computer that delivered it: 4 of 4 criteria, checked by tests; 1 dropped; 2 expected values changed. It was not checked again here.',
  );
  assert.match(
    said({ criteria: { ...criteria, check: 1, file: 2 }, request: true }),
    /: 4 of 4 criteria, 1 checked by a test, 1 checked by a command, 2 checked by lines in files, reviewed by a second model\. It was/u,
  );
  for (const [changes, why] of [
    [{ criteria: { ...criteria, test: 3, open: 1 } }, '3 of 4 criteria, checked by tests.'],
    [{ criteria: { ...criteria, test: 0, none: true } }, 'it names no criterion.'],
    [{ request: false }, 'the review did not see the request.'],
  ] as const) {
    const sentence = said(changes);
    assert.match(sentence, /^1111111, the newest change on main: checks passed, proof open, as /u);
    assert.ok(sentence.endsWith(why), sentence);
    assert.doesNotMatch(sentence, /Verified/u);
  }
  const none = { commit: '2'.repeat(40), state: 'none' } as const;
  for (const unreadable of [false, true]) {
    const sentence = sharedSentence(none, 'develop', unreadable);
    assert.match(sentence, /^No shared result for 2222222, the newest change on develop/u);
    assert.match(sentence, /That does not say whether it was checked\.$/u);
    assert.equal(sentence.includes('could not be read'), unreadable);
  }
  assert.equal(
    notSharedYet(1, 'sign_in'),
    'The change has landed. Its result is not shared yet: Git could not sign in without asking. To share it, run "temrax observe --fetch".',
  );
});

test('a result that the reader refuses is never written', async (t) => {
  const { clone } = world(t);
  const lea = clone('lea');
  const wrong = { ...sharedResult('1'), path: 'C:/work' } as SharedResult;
  await assert.rejects(addSharedResults(lea, sharedResultRef, [wrong]));
  assert.equal((await readSharedResults(lea)).tip, null);
});
