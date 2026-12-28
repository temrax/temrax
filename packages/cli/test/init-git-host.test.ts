import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { namesProject, projectIdentity } from '../src/project-identity.ts';
import { previousShipFile as previous } from '../src/skills.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function checkout(t: TestContext, extraEnv: Readonly<Record<string, string>> = {}) {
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
    environment: { ...host.environment, ...extraEnv },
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
  assert.equal(exit, EXIT.passed);
  assert.equal(result.hostChecked, false);
  for (const text of [result.note, shown.join('\n')]) {
    assert.match(text, /setup.*verify run.*observe.*ui.*deliver/iu);
    assert.match(text, /main.*not checked/iu);
    assert.doesNotMatch(text, /merges without another question/u);
  }
  assert.match(
    readFileSync(join(repo, 'AGENTS.md'), 'utf8'),
    /For one user, include the current target branch/u,
  );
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

// Minimal DER/PEM self-signed X.509 v3 CA certificate for 127.0.0.1 using pure node:crypto.
function ephemeralLoopbackCert(): { readonly key: string; readonly cert: string } {
  const derLen = (n: number): Buffer =>
    n < 128
      ? Buffer.from([n])
      : n < 256
        ? Buffer.from([0x81, n])
        : Buffer.from([0x82, (n >> 8) & 0xff, n & 0xff]);
  const tlv = (tag: number, ...parts: readonly Buffer[]): Buffer => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  };
  const seq = (...parts: readonly Buffer[]) => tlv(0x30, ...parts);
  const oid = (bytes: readonly number[]) => tlv(0x06, Buffer.from(bytes));
  const bitString = (bytes: Buffer) => tlv(0x03, Buffer.from([0x00]), bytes);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const ecdsaSha256 = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = seq(
    tlv(0x31, seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from('127.0.0.1', 'ascii')))),
  );
  const validity = seq(
    tlv(0x17, Buffer.from('250101000000Z', 'ascii')),
    tlv(0x17, Buffer.from('350101000000Z', 'ascii')),
  );
  const basicConstraints = seq(
    oid([0x55, 0x1d, 0x13]),
    tlv(0x01, Buffer.from([0xff])),
    tlv(0x04, seq(tlv(0x01, Buffer.from([0xff])))),
  );
  const keyUsage = seq(
    oid([0x55, 0x1d, 0x0f]),
    tlv(0x01, Buffer.from([0xff])),
    tlv(0x04, tlv(0x03, Buffer.from([0x02, 0x84]))),
  );
  const san = seq(oid([0x55, 0x1d, 0x11]), tlv(0x04, seq(tlv(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    tlv(0x02, Buffer.from([0x01, 0x02, 0x03, 0x04])),
    ecdsaSha256,
    name,
    validity,
    name,
    spki,
    tlv(0xa3, seq(basicConstraints, keyUsage, san)),
  );
  const sig = sign('sha256', tbs, privateKey);
  const der = seq(tbs, ecdsaSha256, bitString(sig));
  const b64 = der.toString('base64').replace(/.{1,64}/gu, '$&\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`,
  };
}

function pktLine(line: string): string {
  const bytes = Buffer.byteLength(line, 'utf8') + 4;
  return bytes.toString(16).padStart(4, '0') + line;
}

test('plain setup on an HTTPS server with a custom CA honors Git certificate settings or explains why main was not checked', async (t) => {
  const { key, cert } = ephemeralLoopbackCert();
  let advertisedTip = 'a'.repeat(40);
  let requireAuth = false;
  const server = createServer({ key, cert }, (req, res) => {
    if (requireAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
      res.end();
      return;
    }
    if (req.url === '/team/cart.git/info/refs?service=git-upload-pack') {
      const body =
        pktLine('# service=git-upload-pack\n') +
        '0000' +
        pktLine(`${advertisedTip} refs/heads/main\0symref=HEAD:refs/heads/main\n`) +
        '0000';
      res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  const remoteUrl = `https://127.0.0.1:${port}/team/cart.git`;

  // 1. User global Git certificate settings (http.sslCAInfo): stale main refuses base_changed, matching main passes with hostChecked: true.
  {
    const { repo, root, origin, invoke } = checkout(t);
    const caPath = join(root, 'custom-ca.pem');
    writeFileSync(caPath, cert, 'utf8');
    const gitconfig = join(root, 'home', '.gitconfig');
    const caGitPath = caPath.replaceAll('\\', '/');
    writeFileSync(
      gitconfig,
      `[http]\n\tsslBackend = openssl\n\tsslCAInfo = ${caGitPath}\n`,
      'utf8',
    );
    origin(remoteUrl);
    const localMain = git(repo, ['rev-parse', 'HEAD']);
    advertisedTip = localMain === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40);

    const stale = await invoke('init');
    assert.equal(stale.exit, EXIT.refused, JSON.stringify(stale.result));
    assert.equal(stale.result.refusal, 'base_changed');
    assert.equal(existsSync(join(repo, 'temrax.config.json')), false);

    advertisedTip = localMain;
    const fresh = await invoke('init');
    assert.equal(fresh.exit, EXIT.passed, JSON.stringify(fresh.result));
    assert.equal(fresh.result.hostChecked, true);
    assert.doesNotMatch(fresh.result.note, /not checked/iu);
  }

  // 2a. Repo-local project-scoped relative http.<url>.sslCAInfo overrides a less-specific global host CA
  //     and resolves relative paths against the repository root.
  {
    const { cert: wrongCert } = ephemeralLoopbackCert();
    const { repo, root, origin, invoke } = checkout(t);
    const wrongCa = join(root, 'wrong-global-ca.pem');
    writeFileSync(wrongCa, wrongCert, 'utf8');
    writeFileSync(
      join(root, 'home', '.gitconfig'),
      `[http]\n\tsslBackend = openssl\n[http "https://127.0.0.1:${port}"]\n\tsslCAInfo = ${wrongCa.replaceAll('\\', '/')}\n`,
      'utf8',
    );
    mkdirSync(join(repo, 'certs'));
    writeFileSync(join(repo, 'certs', 'local-ca.pem'), cert, 'utf8');
    git(repo, ['config', `http.${remoteUrl}.sslCAInfo`, 'certs/local-ca.pem']);
    origin(remoteUrl);
    const localMain = git(repo, ['rev-parse', 'HEAD']);
    advertisedTip = localMain === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40);
    const stale = await invoke('init');
    assert.equal(stale.exit, EXIT.refused, JSON.stringify(stale.result));
    assert.equal(stale.result.refusal, 'base_changed');
    assert.equal(existsSync(join(repo, 'temrax.config.json')), false);

    advertisedTip = localMain;
    const fresh = await invoke('init');
    assert.equal(fresh.exit, EXIT.passed, JSON.stringify(fresh.result));
    assert.equal(fresh.result.hostChecked, true);
    assert.doesNotMatch(fresh.result.note, /not checked/iu);
  }

  // 2b. A more-specific global host-scoped CA still beats an unscoped repo-local http.sslCAInfo.
  {
    const { cert: wrongCert } = ephemeralLoopbackCert();
    const { repo, root, origin, invoke } = checkout(t);
    const goodCa = join(root, 'good-global-ca.pem');
    writeFileSync(goodCa, cert, 'utf8');
    writeFileSync(
      join(root, 'home', '.gitconfig'),
      `[http]\n\tsslBackend = openssl\n[http "https://127.0.0.1:${port}"]\n\tsslCAInfo = ${goodCa.replaceAll('\\', '/')}\n`,
      'utf8',
    );
    const wrongLocal = join(repo, 'wrong-local.pem');
    writeFileSync(wrongLocal, wrongCert, 'utf8');
    git(repo, ['config', 'http.sslCAInfo', 'wrong-local.pem']);
    origin(remoteUrl);
    advertisedTip = git(repo, ['rev-parse', 'HEAD']);
    const fresh = await invoke('init');
    assert.equal(fresh.exit, EXIT.passed, JSON.stringify(fresh.result));
    assert.equal(fresh.result.hostChecked, true);
    assert.doesNotMatch(fresh.result.note, /not checked/iu);
  }

  // 2c. Environment-only trust via CURL_CA_BUNDLE (no .gitconfig CA, no repo CA) enforces base_changed and passes when fresh.
  {
    const caHost = checkout(t);
    const caPath = join(caHost.root, 'env-curl-ca.pem');
    writeFileSync(caPath, cert, 'utf8');
    const envCase = checkout(t, { CURL_CA_BUNDLE: caPath });
    envCase.origin(remoteUrl);
    const localMain = git(envCase.repo, ['rev-parse', 'HEAD']);
    advertisedTip = localMain === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40);
    const stale = await envCase.invoke('init');
    assert.equal(stale.exit, EXIT.refused, JSON.stringify(stale.result));
    assert.equal(stale.result.refusal, 'base_changed');
    assert.equal(existsSync(join(envCase.repo, 'temrax.config.json')), false);

    advertisedTip = localMain;
    const fresh = await envCase.invoke('init');
    assert.equal(fresh.exit, EXIT.passed, JSON.stringify(fresh.result));
    assert.equal(fresh.result.hostChecked, true);
    assert.doesNotMatch(fresh.result.note, /not checked/iu);
  }

  // 3. Untrusted custom CA (no CA configured) says how to inspect the failure,
  //    and repo-local http.sslVerify=false or repo-local credential.helper must never be honored.
  {
    const { repo, root, origin, invoke, shown } = checkout(t);
    const witness = join(root, 'helper-ran');
    git(repo, ['config', 'http.sslVerify', 'false']);
    git(repo, ['config', 'credential.helper', `!echo ran > "${witness.replaceAll('\\', '/')}"`]);
    origin(remoteUrl);
    advertisedTip = git(repo, ['rev-parse', 'HEAD']);
    const untrusted = await invoke('init');
    assert.equal(untrusted.exit, EXIT.passed, JSON.stringify(untrusted.result));
    assert.equal(untrusted.result.hostChecked, false);
    assert.equal(existsSync(witness), false, 'repo-local credential.helper must never run');
    for (const text of [untrusted.result.note, shown.join('\n')]) {
      assert.match(
        text,
        /Local main was not checked against origin\/main\. To see why, run "git ls-remote origin refs\/heads\/main"\./u,
      );
    }
  }

  // 4. Auth-required HTTPS server prints the same honest inspection hint without guessing stderr text.
  {
    const { root, origin, invoke, shown } = checkout(t);
    const caPath = join(root, 'auth-ca.pem');
    writeFileSync(caPath, cert, 'utf8');
    writeFileSync(
      join(root, 'home', '.gitconfig'),
      `[http]\n\tsslBackend = openssl\n\tsslCAInfo = ${caPath.replaceAll('\\', '/')}\n`,
      'utf8',
    );
    origin(remoteUrl);
    requireAuth = true;
    const auth = await invoke('init');
    assert.equal(auth.exit, EXIT.passed, JSON.stringify(auth.result));
    assert.equal(auth.result.hostChecked, false);
    for (const text of [auth.result.note, shown.join('\n')]) {
      assert.match(
        text,
        /Local main was not checked against origin\/main\. To see why, run "git ls-remote origin refs\/heads\/main"\./u,
      );
    }
  }
});
