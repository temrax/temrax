import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { createPrivateFolder } from '../src/places.ts';
import { namesProject, projectIdentity } from '../src/project-identity.ts';
import { previousShipFile as previous } from '../src/skills.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function checkout(t: TestContext) {
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'cart');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.test.js': "import 'node:test';\n",
  });

  const shown: string[] = [];
  const client = {
    ...host,
    terminal: () => ({ show: (line: string) => shown.push(line), ask: async () => '' }),
    github: () => assert.fail('local setup needs no platform API'),
  };
  const invoke = async (...argv: string[]) => {
    const before = process.cwd();
    try {
      process.chdir(repo);
      const exit = await run(argv, client);
      return { exit, result: JSON.parse(lines.at(-1)!) };
    } finally {
      process.chdir(before);
    }
  };
  const origin = (address: string) => git(repo, ['config', 'remote.origin.url', address]);
  return { repo, root, origin, invoke, shown };
}

test('plain setup on another host says what works and leaves the same files as explicit setup', async (t) => {
  const { repo, origin, invoke, shown } = checkout(t);
  origin('git@forge.example:group/sub/cart.git');
  const { exit, result } = await invoke('init');
  assert.equal(exit, EXIT.passed, JSON.stringify({ result, shown }));
  assert.equal(result.hostChecked, false);
  for (const text of [result.note, shown.join('\n')]) {
    assert.match(text, /setup.*verify run.*observe.*ui.*deliver/iu);
    assert.match(text, /main.*not checked/iu);
    assert.doesNotMatch(text, /merges without another question/u);
  }
  assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /One user: include target branch\./u);
  assert.match(
    readFileSync(join(repo, '.agents/skills/temrax-ship/SKILL.md'), 'utf8'),
    /On GitHub.*--github-repository/su,
  );
  assert.deepEqual((await invoke('init', '--repository', repo)).result.changed, []);
});

test('plain setup checks a readable Git main and refuses a different tip before writing', async (t) => {
  const { repo, root, invoke, origin } = checkout(t);
  const upstream = join(root, 'remote cart');
  git(root, ['clone', '--quiet', repo, upstream]);
  origin(upstream);
  const current = git(upstream, ['rev-parse', 'HEAD']);
  commitAll(upstream, { 'next.txt': 'next' });
  const stale = await invoke('init');
  assert.equal(stale.result.refusal, 'base_changed');
  assert.match(stale.result.message, /origin\/main/u);
  assert.equal(existsSync(join(repo, 'temrax.config.json')), false);
  git(upstream, ['branch', '-m', 'later']);
  git(upstream, ['branch', 'main', current]);
  const fresh = await invoke('init');
  assert.equal(fresh.exit, EXIT.passed);
  assert.equal(fresh.result.hostChecked, true);
  assert.doesNotMatch(fresh.result.note, /not checked/iu);
});

test('the same project path on different hosts or ports has distinct results, journals and pages', async (t) => {
  const { repo, origin, invoke } = checkout(t);
  assert.equal((await invoke('init', '--repository', repo)).exit, EXIT.passed);
  commitAll(repo, {});
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const identities: string[] = [];
  const pages = new Set<string>();
  for (const [host, port, path] of [
    ['github.com', null, 'team/cart'],
    ['forge.example', null, 'team/cart'],
    ['forge.example', '8443', 'team/cart'],
    ['forge.example', '8443', 'group/team/cart'],
  ] as const) {
    const server = host + (port ? ':' + port : '');
    const login = port ? ['name-mark', 'word-mark'].join(':') + '@' : '';
    origin('https://' + login + server + '/' + path + '.git');
    const identity = await projectIdentity(process.platform, repo, path);
    for (const prior of identities) assert.equal(namesProject(prior, identity), false);
    identities.push(JSON.stringify(identity));
    const observation = await invoke('observe');
    assert.equal(observation.exit, EXIT.passed);
    const page = await invoke('ui', '--no-open');
    assert.equal(page.exit, EXIT.passed);
    pages.add(page.result.page);
    const html = readFileSync(page.result.page, 'utf8');
    assert.doesNotMatch(html + JSON.stringify(observation.result), /name-mark|word-mark/u);
    if (host !== 'github.com') {
      assert.deepEqual(observation.result.origin, { host, port, path });
      assert.ok(html.includes(server + '/' + path));
      assert.ok(!html.includes('https://github.com/' + path + '/pull/'));
    }
  }
  assert.equal(pages.size, 4);
  origin('ssh://git@forge.example:8443/group/team/cart.git');
  assert.ok(namesProject(identities.at(-1)!, await projectIdentity(process.platform, repo)));
});

test('setup renews only an unchanged previous SHIP skill and keeps personal edits', async (t) => {
  const { repo, invoke } = checkout(t);
  assert.equal((await invoke('init', '--repository', repo)).exit, EXIT.passed);
  const file = '.agents/skills/temrax-ship/SKILL.md';
  const current = readFileSync(join(repo, file), 'utf8').replaceAll('\r\n', '\n');
  // The complete file at 782c53f9, independently of the new wording.
  assert.equal(
    createHash('sha256').update(previous).digest('hex'),
    '3c05766d4892aa299ab65b172cf2301ad624103f108d6b64e826b976eccc050a',
  );
  assert.notEqual(previous, current);
  commitAll(repo, { [file]: previous });
  assert.equal((await invoke('init', '--repository', repo)).exit, EXIT.passed);
  assert.equal(readFileSync(join(repo, file), 'utf8').replaceAll('\r\n', '\n'), current);
  commitAll(repo, { [file]: previous + 'Keep this.\n' });
  assert.equal((await invoke('init', '--repository', repo)).result.refusal, 'init_conflict');
  assert.match(readFileSync(join(repo, file), 'utf8'), /Keep this\./u);
});

test('explicit init on a clean feature branch without config preserves Enterprise pin on origin/main', async (t) => {
  const enterprise = 'division.ghe.com';
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'ghe-feature');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.test.js': "import 'node:test';\n",
    'temrax.config.json':
      JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
  });
  git(repo, ['remote', 'add', 'origin', `https://${enterprise}/acme/demo.git`]);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  git(repo, ['switch', '--quiet', '-c', 'feature/no-config']);
  git(repo, ['rm', '--quiet', 'temrax.config.json']);
  git(repo, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Remove config in feature branch',
  ]);
  assert.equal(existsSync(join(repo, 'temrax.config.json')), false);

  const shown: string[] = [];
  const exit = await run(['init', '--repository', repo], {
    ...host,
    terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
    github: () => assert.fail('explicit init --repository makes no platform API call'),
  });
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(result));
  assert.equal(result.githubHost, enterprise, JSON.stringify(result));
  assert.equal(result.note, undefined, JSON.stringify(result));
  assert.doesNotMatch(
    shown.join('\n'),
    /deliver is not available yet|single-user deliver here|not available on this host/iu,
  );
  const written = JSON.parse(readFileSync(join(repo, 'temrax.config.json'), 'utf8'));
  assert.equal(written.githubHost, enterprise);
});

test('explicit init recovers fetched Enterprise origin/trunk pin even beside unpinned origin/main', async (t) => {
  const enterprise = 'ghe.multi.example';
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'ghe-trunk-init');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'trunk']);
  commitAll(repo, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.test.js': "import 'node:test';\n",
    'temrax.config.json':
      JSON.stringify({ schemaVersion: 10, githubHost: enterprise }, null, 2) + '\n',
  });
  const trunkBase = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['remote', 'add', 'origin', `https://${enterprise}/acme/app.git`]);
  git(repo, ['update-ref', 'refs/remotes/origin/trunk', trunkBase]);

  git(repo, ['checkout', '--quiet', '--orphan', 'unpinned-main']);
  git(repo, ['rm', '-rf', '--quiet', '.']);
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 10 }, null, 2) + '\n',
  );
  git(repo, ['add', 'package.json', 'temrax.config.json']);
  git(repo, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Unpinned main with committed config',
  ]);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  git(repo, ['switch', '--quiet', '-c', 'feature/work', trunkBase]);
  git(repo, ['rm', '--quiet', 'temrax.config.json']);
  git(repo, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--quiet',
    '-m',
    'Clean feature without config',
  ]);

  const shown: string[] = [];
  const exit = await run(['init', '--repository', repo], {
    ...host,
    terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
    github: () => assert.fail('explicit init makes no platform call'),
  });
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(result));
  assert.equal(result.githubHost, enterprise, JSON.stringify(result));
  assert.equal(result.note, undefined, JSON.stringify(result));
  assert.doesNotMatch(
    shown.join('\n'),
    /deliver is not available yet|single-user deliver here|not available on this host/iu,
  );
  const written = JSON.parse(readFileSync(join(repo, 'temrax.config.json'), 'utf8'));
  assert.equal(written.githubHost, enterprise);
});

test('plain setup on another host names single-user deliver and states that reviews on the request, team mode and a merge queue are unavailable', async (t) => {
  const { origin, invoke, shown } = checkout(t);
  origin('https://gitlab.example/team/app.git');
  const { exit, result } = await invoke('init');
  assert.equal(exit, EXIT.passed, JSON.stringify(result));
  for (const text of [result.note, shown.join('\n')]) {
    assert.match(text, /single-user deliver/u);
    assert.match(text, /reviews on the request/iu);
    assert.match(text, /team mode/iu);
    assert.match(text, /merge queue/iu);
    assert.doesNotMatch(text, /deliver is not available/iu);
  }
});

test('configured GitHub Enterprise repository stays on the GitHub Enterprise path rather than otherSetup', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'ghe-cart');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.test.js': "import 'node:test';\n",
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      githubHost: 'ghe.corp.example',
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });
  git(repo, ['config', 'remote.origin.url', 'https://ghe.corp.example/team/app.git']);
  let githubCalls = 0;
  const gheHost = {
    ...host,
    github: () => ({
      async run() {
        githubCalls += 1;
        return { exit: 4, stdout: new Uint8Array() };
      },
    }),
  };
  const before = process.cwd();
  try {
    process.chdir(repo);
    const exit = await run(['init'], gheHost);
    const result = JSON.parse(lines.at(-1)!);
    assert.equal(exit, EXIT.refused);
    assert.ok(result.refusal === 'github_unavailable' || result.refusal === 'missing_gh');
    assert.ok(result.refusal === 'missing_gh' || githubCalls > 0);
    assert.notEqual(result.note?.includes('Reviews on the request'), true);
  } finally {
    process.chdir(before);
  }
});

test('local path, relative path, and file URL origins say deliver needs HTTPS or SSH, matching deliver refusal', async (t) => {
  const { repo, root, origin, invoke, shown } = checkout(t);
  const upstream = join(root, 'local-upstream.git');
  git(root, ['clone', '--bare', '--quiet', repo, upstream]);
  for (const localOrigin of [upstream, pathToFileURL(upstream).href, '../local-upstream.git']) {
    // Explicit fresh and repeat setup stay local with honest notice and zero GitHub merge wording.
    for (const attempt of [0, 1]) {
      const fresh = checkout(t);
      const sibling = join(fresh.root, 'local-upstream.git');
      git(fresh.root, ['clone', '--bare', '--quiet', fresh.repo, sibling]);
      const addr =
        localOrigin === upstream
          ? sibling
          : localOrigin.startsWith('file://')
            ? pathToFileURL(sibling).href
            : '../local-upstream.git';
      fresh.origin(addr);
      if (attempt === 1)
        assert.equal((await fresh.invoke('init', '--repository', fresh.repo)).exit, EXIT.passed);
      fresh.shown.length = 0;
      const exp = await fresh.invoke('init', '--repository', fresh.repo);
      assert.equal(
        exp.exit,
        EXIT.passed,
        `${addr} explicit ${attempt}: ${JSON.stringify(exp.result)}`,
      );
      assert.equal(exp.result.hostChecked, false);
      for (const text of [exp.result.note, fresh.shown.join('\n')]) {
        assert.match(text, /Single-user deliver requires an HTTPS or SSH origin/u);
        assert.match(text, /reviews on the request/iu);
        assert.match(text, /team mode/iu);
        assert.match(text, /merge queue/iu);
        assert.doesNotMatch(
          text,
          /and single-user deliver here|merges without another question|ask it to deliver a change/u,
        );
      }
    }
    // Plain setup checks local main and gives the matching notice; deliver refuses HTTPS/SSH only.
    shown.length = 0;
    origin(localOrigin);
    const { exit, result } = await invoke('init');
    assert.equal(exit, EXIT.passed, `${localOrigin}: ${JSON.stringify(result)}`);
    assert.equal(result.hostChecked, true);
    for (const text of [result.note, shown.join('\n')]) {
      assert.match(text, /Single-user deliver requires an HTTPS or SSH origin/u);
      assert.match(text, /reviews on the request/iu);
      assert.match(text, /team mode/iu);
      assert.match(text, /merge queue/iu);
      assert.doesNotMatch(
        text,
        /and single-user deliver here|merges without another question|ask it to deliver a change/u,
      );
    }
    const delivered = await invoke('deliver');
    assert.equal(delivered.exit, EXIT.refused);
    assert.equal(delivered.result.refusal, 'checkout_refused');
    assert.match(delivered.result.message, /HTTPS or SSH only/u);
  }
});

test('explicit setup with --repository stays local with honest host notice on two- and three-segment SSH origins', async (t) => {
  for (const remote of [
    'git@forge.example:group/cart.git',
    'git@forge.example:group/sub/cart.git',
  ]) {
    const { repo, origin, invoke, shown } = checkout(t);
    origin(remote);
    // Fresh explicit setup, then repeated explicit setup: both exit 0 with honest notice and no GitHub-only wording.
    for (const attempt of [0, 1]) {
      shown.length = 0;
      const { exit, result } = await invoke('init', '--repository', repo);
      assert.equal(exit, EXIT.passed, `${remote} attempt ${attempt}: ${JSON.stringify(result)}`);
      assert.equal(result.hostChecked, false);
      if (attempt === 1) assert.deepEqual(result.changed, []);
      for (const text of [result.note, shown.join('\n')]) {
        assert.match(text, /single-user deliver/u);
        assert.match(text, /reviews on the request/iu);
        assert.match(text, /team mode/iu);
        assert.match(text, /merge queue/iu);
        assert.doesNotMatch(text, /merges without another question|ask it to deliver a change/u);
      }
    }
    // Plain setup followed by explicit repeat also stays green on a two-component SSH origin.
    shown.length = 0;
    const plain = await invoke('init');
    assert.equal(plain.exit, EXIT.passed, JSON.stringify(plain.result));
    const afterPlain = await invoke('init', '--repository', repo);
    assert.equal(afterPlain.exit, EXIT.passed, JSON.stringify(afterPlain.result));
    assert.deepEqual(afterPlain.result.changed, []);
  }
});

test('short SSH absolute path shares init, project identity, observe and ui with ssh://', async (t) => {
  const { repo, origin, invoke, shown } = checkout(t);
  origin('git@gitbox.local:/srv/git/team/cart.git');
  const setup = await invoke('init');
  assert.equal(setup.exit, EXIT.passed, JSON.stringify(setup.result));
  assert.equal(setup.result.hostChecked, false);
  for (const text of [setup.result.note, shown.join('\n')]) {
    assert.match(text, /setup.*verify run.*observe.*ui.*deliver/iu);
    assert.doesNotMatch(text, /Single-user deliver requires an HTTPS or SSH origin/u);
  }
  commitAll(repo, {});
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  const scpIdentity = await projectIdentity(process.platform, repo);
  const scpObserve = await invoke('observe');
  assert.equal(scpObserve.exit, EXIT.passed);
  assert.deepEqual(scpObserve.result.origin, {
    host: 'gitbox.local',
    port: null,
    path: 'srv/git/team/cart',
  });
  const scpUi = await invoke('ui', '--no-open');
  assert.equal(scpUi.exit, EXIT.passed);
  assert.ok(readFileSync(scpUi.result.page, 'utf8').includes('gitbox.local/srv/git/team/cart'));

  origin('ssh://git@gitbox.local/srv/git/team/cart.git');
  const urlIdentity = await projectIdentity(process.platform, repo);
  assert.deepEqual(urlIdentity, scpIdentity);
  assert.ok(namesProject(JSON.stringify(scpIdentity), urlIdentity));
  const urlObserve = await invoke('observe');
  assert.equal(urlObserve.exit, EXIT.passed);
  assert.deepEqual(urlObserve.result.origin, scpObserve.result.origin);
  const urlUi = await invoke('ui', '--no-open');
  assert.equal(urlUi.exit, EXIT.passed);
  assert.equal(urlUi.result.page, scpUi.result.page);
});

test('plain setup names the real branch and checks reachable SSH and non-main origins before writing', async (t) => {
  const makeBranchRepo = (
    branch: string,
    extraHost?:
      | Partial<ReturnType<typeof makeHost>['host']>
      | ((root: string) => Partial<ReturnType<typeof makeHost>['host']>),
  ) => {
    const { root, host, lines } = makeHost(t);
    const extra = typeof extraHost === 'function' ? extraHost(root) : extraHost;
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '--quiet', '--initial-branch', branch]);
    commitAll(repo, {
      'package.json': '{"scripts":{"test":"node --test"}}',
      'cart.test.js': "import 'node:test';\n",
    });
    const shown: string[] = [];
    const client = {
      ...host,
      ...extra,
      environment: { ...host.environment, ...extra?.environment },
      terminal: () => ({ show: (line: string) => shown.push(line), ask: async () => '' }),
      github: () => assert.fail('local setup needs no platform API'),
    };
    const invoke = async (...argv: string[]) => {
      const before = process.cwd();
      try {
        process.chdir(repo);
        const exit = await run(argv, client);
        return { exit, result: JSON.parse(lines.at(-1)!) };
      } finally {
        process.chdir(before);
      }
    };
    return { repo, root, invoke, shown };
  };

  // 1. Unreachable SSH origin on a non-main branch names that branch, never "main".
  {
    const { repo, invoke, shown } = makeBranchRepo('8.9');
    git(repo, ['config', 'remote.origin.url', 'git@forge.example:group/cart.git']);
    const { exit, result } = await invoke('init');
    assert.equal(exit, EXIT.passed, JSON.stringify(result));
    assert.equal(result.hostChecked, false);
    for (const text of [result.note, shown.join('\n')]) {
      assert.ok(text.includes('Local 8.9 was not checked against origin/8.9.'), text);
      assert.doesNotMatch(text, /\bmain\b/u);
    }
  }

  // 2. Reachable local bare origin on "master": refuses stale master and stays silent when fresh.
  {
    const { repo, root, invoke, shown } = makeBranchRepo('master');
    const upstream = join(root, 'remote-master');
    git(root, ['clone', '--quiet', repo, upstream]);
    git(repo, ['config', 'remote.origin.url', upstream]);
    const current = git(upstream, ['rev-parse', 'HEAD']);
    commitAll(upstream, { 'next.txt': 'next' });
    const stale = await invoke('init');
    assert.equal(stale.result.refusal, 'base_changed');
    assert.match(stale.result.message, /Branch "master".*origin\/master/u);
    assert.doesNotMatch(stale.result.message, /\bmain\b/u);
    assert.equal(existsSync(join(repo, 'temrax.config.json')), false);
    git(upstream, ['branch', '-m', 'later']);
    git(upstream, ['branch', 'master', current]);
    shown.length = 0;
    const fresh = await invoke('init');
    assert.equal(fresh.exit, EXIT.passed, JSON.stringify(fresh.result));
    assert.equal(fresh.result.hostChecked, true);
    for (const text of [fresh.result.note, shown.join('\n')]) {
      assert.doesNotMatch(text, /not checked/iu);
    }
  }

  // 3. Reachable SSH origin with origin/HEAD -> origin/8.9 (even while checked out on a feature branch):
  //    stale refuses naming 8.9, matching sets hostChecked: true with no "not checked" sentence,
  //    unreachable and explicit --repository fall back naming 8.9.
  {
    let response: { exit: number | null; stdout: string; stderr: string } = {
      exit: 0,
      stdout: '',
      stderr: '',
    };
    const seen: {
      readonly args: readonly string[];
      readonly cwd: string;
      readonly ceiling: string | undefined;
      readonly physical: string;
    }[] = [];
    const { repo, invoke, shown } = makeBranchRepo('8.9', {
      gitPush: () => ({
        async run(invocation) {
          seen.push({
            args: invocation.args,
            cwd: invocation.cwd,
            ceiling: invocation.env.GIT_CEILING_DIRECTORIES,
            physical: realpathSync.native(invocation.cwd),
          });
          return response;
        },
      }),
    });
    const tip89 = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['remote', 'add', 'origin', 'ssh://git@git.example:2222/team/cart.git']);
    git(repo, ['update-ref', 'refs/remotes/origin/8.9', tip89]);
    git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/8.9']);
    git(repo, ['switch', '--quiet', '-c', 'feature/note']);

    // Stale SSH tip refuses before writing.
    response = { exit: 0, stdout: `${'b'.repeat(40)}\trefs/heads/8.9\n`, stderr: '' };
    const stale = await invoke('init');
    assert.equal(stale.result.refusal, 'base_changed');
    assert.match(stale.result.message, /Branch "8\.9".*origin\/8\.9/u);
    assert.equal(existsSync(join(repo, 'temrax.config.json')), false);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.args.includes('refs/heads/8.9'));
    assert.ok(seen[0]!.args.some((arg) => arg.includes('BatchMode=yes')));
    assert.equal(basename(seen[0]!.cwd), 'room.git');
    assert.equal(seen[0]!.ceiling, seen[0]!.physical);
    assert.equal(existsSync(resolve(seen[0]!.cwd, '..')), false);

    // Matching SSH tip succeeds with hostChecked: true and no "not checked" sentence.
    response = { exit: 0, stdout: `${tip89}\trefs/heads/8.9\n`, stderr: '' };
    shown.length = 0;
    const fresh = await invoke('init');
    assert.equal(fresh.exit, EXIT.passed, JSON.stringify(fresh.result));
    assert.equal(fresh.result.hostChecked, true);
    for (const text of [fresh.result.note, shown.join('\n')]) {
      assert.doesNotMatch(text, /not checked/iu);
    }

    // Unreachable SSH falls back with hostChecked: false naming 8.9.
    response = { exit: 255, stdout: '', stderr: 'Permission denied' };
    shown.length = 0;
    const offline = await invoke('init');
    assert.equal(offline.exit, EXIT.passed, JSON.stringify(offline.result));
    assert.equal(offline.result.hostChecked, false);
    assert.ok(offline.result.note.includes('Local 8.9 was not checked against origin/8.9.'));

    // Explicit --repository skips remote check completely and still names 8.9.
    const callsBefore = seen.length;
    const explicit = await invoke('init', '--repository', repo);
    assert.equal(explicit.exit, EXIT.passed, JSON.stringify(explicit.result));
    assert.equal(explicit.result.hostChecked, false);
    assert.equal(seen.length, callsBefore);
    assert.ok(explicit.result.note.includes('Local 8.9 was not checked against origin/8.9.'));
  }

  // 4. Reachable HTTPS origin with user HOME / TLS environment: matching and stale cases use
  //    isolated room.git child depth, canonical ceiling, HTTPS protocol settings, and user HOME/TLS.
  {
    let response: { exit: number | null; stdout: string; stderr: string } = {
      exit: 0,
      stdout: '',
      stderr: '',
    };
    const seen: {
      readonly args: readonly string[];
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly physical: string;
    }[] = [];
    let customHome = '';
    let customCa = '';
    const { repo, invoke, shown } = makeBranchRepo('release', (root) => {
      customHome = join(root, 'https-user-home');
      customCa = join(customHome, 'tls-ca.pem');
      return {
        environment: {
          HOME: customHome,
          USERPROFILE: customHome,
          SSL_CERT_FILE: customCa,
          GIT_CONFIG_PARAMETERS: "'core.sshCommand=evil'",
        },
        gitPush: () => ({
          async run(invocation) {
            seen.push({
              args: invocation.args,
              cwd: invocation.cwd,
              env: { ...invocation.env },
              physical: realpathSync.native(invocation.cwd),
            });
            return response;
          },
        }),
      };
    });
    const tipRelease = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['remote', 'add', 'origin', 'https://git.example/team/cart.git']);

    // Stale HTTPS tip refuses before writing.
    response = { exit: 0, stdout: `${'c'.repeat(40)}\trefs/heads/release\n`, stderr: '' };
    const stale = await invoke('init');
    assert.equal(stale.result.refusal, 'base_changed');
    assert.match(stale.result.message, /Branch "release".*origin\/release/u);
    assert.equal(existsSync(join(repo, 'temrax.config.json')), false);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.args.includes('refs/heads/release'));
    assert.ok(seen[0]!.args.includes('protocol.https.allow=always'));
    assert.equal(
      seen[0]!.args.some((arg) => arg.includes('BatchMode=yes')),
      false,
    );
    assert.equal(seen[0]!.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(seen[0]!.env.GIT_ALLOW_PROTOCOL, 'https');
    assert.equal(seen[0]!.env.SSL_CERT_FILE, customCa);
    assert.equal(seen[0]!.env.HOME, customHome);
    assert.equal(seen[0]!.env.GIT_CONFIG_GLOBAL, undefined);
    assert.equal(seen[0]!.env.GIT_CONFIG_PARAMETERS, undefined);
    assert.equal(basename(seen[0]!.cwd), 'room.git');
    assert.equal(seen[0]!.env.GIT_CEILING_DIRECTORIES, seen[0]!.physical);
    assert.equal(existsSync(resolve(seen[0]!.cwd, '..')), false);

    // Matching HTTPS tip succeeds with hostChecked: true and no "not checked" sentence.
    response = { exit: 0, stdout: `${tipRelease}\trefs/heads/release\n`, stderr: '' };
    shown.length = 0;
    const fresh = await invoke('init');
    assert.equal(fresh.exit, EXIT.passed, JSON.stringify(fresh.result));
    assert.equal(fresh.result.hostChecked, true);
    for (const text of [fresh.result.note, shown.join('\n')]) {
      assert.doesNotMatch(text, /not checked/iu);
    }
  }

  // 5. Detached HEAD with no origin/HEAD and no local main does not fabricate "Local main".
  {
    const { repo, invoke } = makeBranchRepo('8.9');
    git(repo, ['checkout', '--quiet', '--detach', 'HEAD']);
    git(repo, ['branch', '-D', '8.9']);
    git(repo, ['config', 'remote.origin.url', 'git@forge.example:group/cart.git']);
    const { exit, result } = await invoke('init');
    assert.equal(exit, EXIT.passed, JSON.stringify(result));
    assert.equal(result.hostChecked, false);
    assert.ok(result.note.includes('The local checkout was not checked against origin.'));
    assert.doesNotMatch(result.note, /Local main/u);
  }
});

test('non-GitHub init names the work folder and says setup can continue when disposableFolder is refused', async (t) => {
  const { root, home, host, lines } = makeHost(t);
  const repo = join(root, 'folder-denied');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.test.js': "import 'node:test';\n",
  });
  const upstream = join(root, 'upstream.git');
  git(root, ['clone', '--bare', '--quiet', repo, upstream]);
  git(repo, ['remote', 'add', 'origin', upstream]);

  const state = join(realpathSync.native(home), '.temrax', 'state');
  const tmp = join(state, 'tmp');
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const icacls =
    process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'icacls.exe') : '';
  if (process.platform === 'win32') {
    execFileSync(icacls, [state, '/grant', '*S-1-1-0:(W)'], { stdio: 'ignore', windowsHide: true });
  } else {
    chmodSync(state, 0o777);
  }

  const shown: string[] = [];
  const invoke = async () => {
    lines.length = 0;
    shown.length = 0;
    const before = process.cwd();
    try {
      process.chdir(repo);
      const exit = await run(['init'], {
        ...host,
        terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
      });
      return { exit, result: JSON.parse(lines.at(-1)!) };
    } finally {
      process.chdir(before);
    }
  };

  try {
    const refused = await invoke();
    assert.equal(refused.exit, EXIT.passed, JSON.stringify(refused.result));
    assert.equal(refused.result.hostChecked, false);
    for (const text of [refused.result.note, shown.join('\n')]) {
      assert.ok(text.includes(`could not secure ${state};`), text);
      assert.ok(!text.includes(tmp), text);
      assert.match(text, /setup finished and you can continue/iu);
      assert.match(text, /temrax doctor/u);
    }
  } finally {
    if (process.platform === 'win32') {
      execFileSync(icacls, [state, '/remove:g', '*S-1-1-0'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      chmodSync(state, 0o700);
    }
    rmSync(join(realpathSync.native(home), '.temrax'), { recursive: true, force: true });
  }

  // Valid twin: once permissions are private again, origin/main is checked and no folder warning appears.
  const valid = await invoke();
  assert.equal(valid.exit, EXIT.passed, JSON.stringify(valid.result));
  assert.equal(valid.result.hostChecked, true);
  assert.doesNotMatch(valid.result.note, /could not secure/iu);
});

test('non-GitHub init names <home>/.temrax when state/tmp is a link and the refused folder path is omitted', async (t) => {
  const { root, home, host, lines } = makeHost(t);
  const repo = join(root, 'folder-link');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'a.test.js': "import 'node:test';\n",
  });
  const upstream = join(root, 'upstream.git');
  git(root, ['clone', '--bare', '--quiet', repo, upstream]);
  git(repo, ['remote', 'add', 'origin', upstream]);

  const temraxRoot = join(realpathSync.native(home), '.temrax');
  const state = join(temraxRoot, 'state');
  const tmp = join(state, 'tmp');
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere, { recursive: true });
  createPrivateFolder(state, process.platform, process.env);
  symlinkSync(elsewhere, tmp, process.platform === 'win32' ? 'junction' : 'dir');

  const shown: string[] = [];
  const invoke = async () => {
    lines.length = 0;
    shown.length = 0;
    const before = process.cwd();
    try {
      process.chdir(repo);
      const exit = await run(['init'], {
        ...host,
        terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
      });
      return { exit, result: JSON.parse(lines.at(-1)!) };
    } finally {
      process.chdir(before);
    }
  };

  try {
    const refused = await invoke();
    assert.equal(refused.exit, EXIT.passed, JSON.stringify(refused.result));
    assert.equal(refused.result.hostChecked, false);
    for (const text of [refused.result.note, shown.join('\n')]) {
      assert.ok(text.includes(`could not secure a folder in ${temraxRoot};`), text);
      assert.doesNotMatch(text, /its temporary work folder/iu);
      assert.match(text, /setup finished and you can continue/iu);
      assert.match(text, /temrax doctor/u);
    }
  } finally {
    rmSync(temraxRoot, { recursive: true, force: true });
  }

  // Valid twin: without the link at state/tmp, origin/main is checked and no folder warning appears.
  const valid = await invoke();
  assert.equal(valid.exit, EXIT.passed, JSON.stringify(valid.result));
  assert.equal(valid.result.hostChecked, true);
  assert.doesNotMatch(valid.result.note, /could not secure/iu);
});

test('plain setup on another host finishes cleanly when SSH exceeds the probe timeout and keeps user helpers alive', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'slow-ssh-cart');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.test.js': "import 'node:test';\n",
  });
  git(repo, ['config', 'remote.origin.url', 'git@forge.example:group/sub/cart.git']);

  // The user's SSH command starts an independent helper with closed stdio (writing after the 5 s
  // probe timeout while holding the disposable probe cwd open) and then outlives the probe.
  const helperStarted = join(root, 'helper-started');
  const helperDone = join(root, 'helper-done');
  const helperScript = join(root, 'ssh-helper.mjs');
  writeFileSync(
    helperScript,
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(helperStarted)}, 'started');
setTimeout(() => {
  writeFileSync(${JSON.stringify(helperDone)}, 'done');
  process.exit(0);
}, 5800);
`,
  );
  const sshScript = join(root, 'slow-ssh.mjs');
  writeFileSync(
    sshScript,
    `import { spawn } from 'node:child_process';
const helper = spawn(process.execPath, [${JSON.stringify(helperScript)}], {
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
helper.unref();
setTimeout(() => process.exit(255), 5400);
`,
  );
  const sshCommand = `"${process.execPath.replaceAll('\\', '/')}" "${sshScript.replaceAll('\\', '/')}"`;
  const shown: string[] = [];
  const before = process.cwd();
  let exit: number;
  try {
    process.chdir(repo);
    exit = await run(['init'], {
      ...host,
      environment: { ...host.environment, GIT_SSH_COMMAND: sshCommand },
      terminal: () => ({ show: (line) => shown.push(line), ask: async () => '' }),
      github: () => assert.fail('local setup needs no platform API'),
    });
  } finally {
    process.chdir(before);
  }
  const result = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify({ result, shown }));
  assert.equal(result.hostChecked, false);
  assert.match(result.note, /main.*not checked/iu);
  assert.equal(existsSync(helperStarted), true);
  // Wait past the independent helper's scheduled completion time: it must not have been killed.
  const deadline = Date.now() + 4000;
  while (!existsSync(helperDone) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(existsSync(helperDone), true);
});

test('gitPushCommand preserves exit 0 and keeps a detached helper alive when it holds stdio past timeout', async (t) => {
  const { root } = makeHost(t);
  const { gitPushCommand } = await import('../src/git-push.ts');
  const helperDone = join(root, 'stdio-helper-done');
  const helperScript = join(root, 'stdio-helper.mjs');
  writeFileSync(
    helperScript,
    `import { writeFileSync } from 'node:fs';
setTimeout(() => {
  writeFileSync(${JSON.stringify(helperDone)}, 'done');
  process.exit(0);
}, 1200);
`,
  );
  const launcher = join(root, 'launcher.mjs');
  writeFileSync(
    launcher,
    `import { spawn } from 'node:child_process';
const helper = spawn(process.execPath, [${JSON.stringify(helperScript)}], {
  detached: true,
  stdio: ['ignore', process.stdout, process.stderr],
  windowsHide: true,
});
helper.unref();
process.exit(0);
`,
  );
  const answer = await gitPushCommand(process.execPath).run({
    args: [launcher],
    cwd: root,
    env: process.env,
    timeoutMs: 400,
  });
  assert.equal(answer.exit, 0);
  const deadline = Date.now() + 3000;
  while (!existsSync(helperDone) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(existsSync(helperDone), true);
});
