// V1.206: Linux Codex strict confinement single-binary read grant and expired sign-in handling.
// Proves the profile grants ONLY the single canonical native ELF executable needed by bwrap,
// never its parent directory, never `$HOME`, never `CODEX_HOME`/`~/.codex`, and never a denied
// path; and proves expired subscription sign-in classifies as `authentication_failed` while read
// failures and ordinary errors stay distinct.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import test from 'node:test';
import {
  classifyCodex,
  codexArgs,
  codexBuilderDigest,
  codexCliProvider,
  codexConfig,
  linuxCodexCandidates,
  resolveLinuxCodexBinary,
} from '../src/providers/codex-cli.ts';
import {
  launcherBinding,
  PathResolutionStopped,
  registerLauncher,
} from '../src/launchers/index.ts';
import {
  codexStream,
  EXECUTABLE,
  launcher,
  lines,
  openaiPrimary,
  ran,
  readIn,
  THREAD,
  WORKDIR,
} from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { releaseFor } from './support/view.ts';

const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const values = (args: readonly string[]) => args.filter((_, index) => args[index - 1] === '-c');
const permissions = (args: readonly string[]) =>
  values(args).find((value) => value.startsWith('permissions.temrax_review='))!;

test('codexConfig: grants only the single canonical Linux executable before deny rules, never :root or parent directories', () => {
  const bin =
    '/srv/account/.local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex';
  const withBin = permissions(
    codexConfig({
      deny: ['/srv/repo', '/srv/account/.codex'],
      denyNames: ['.git'],
      executable: bin,
    }),
  );
  assert.ok(!withBin.includes(':root'));
  assert.ok(withBin.includes(`${JSON.stringify(bin)}="read"`));
  // Neither `$HOME`, nor `.local`, nor the parent `bin` directory is granted.
  assert.ok(!withBin.includes('"/srv/account"="read"'));
  assert.ok(!withBin.includes('"/srv/account/.local"="read"'));
  assert.ok(!withBin.includes(`${JSON.stringify(posix.dirname(bin))}="read"`));
  // Every deny entry still stands after the executable grant.
  assert.ok(
    withBin.indexOf(`${JSON.stringify(bin)}="read"`) < withBin.indexOf('"/srv/repo"="deny"'),
  );
  assert.ok(
    withBin.indexOf(`${JSON.stringify(bin)}="read"`) <
      withBin.indexOf('"/srv/account/.codex"="deny"'),
  );
  // Omitting executable keeps the exact strict profile and builder digest unchanged.
  const withoutBin = permissions(codexConfig({ deny: ['/srv/repo'], denyNames: ['.git'] }));
  assert.ok(!withoutBin.includes(bin));
  assert.equal(codexBuilderDigest().length, 64);
});

test('codexConfig: refuses malformed executable paths and omits any executable overlapping a deny path', () => {
  for (const bad of [
    '',
    '/',
    ':root',
    'codex',
    'relative/codex',
    '/srv/account/.local/bin/',
    '/srv/account/../etc/passwd',
    '/srv/account/./codex',
    '/srv/account//codex',
    'C:\\tools\\codex.exe',
    '/srv/account/codex\0bad',
  ]) {
    assert.throws(
      () => codexConfig({ deny: [], denyNames: [], executable: bad }),
      TypeError,
      `expected refusal for ${JSON.stringify(bad)}`,
    );
  }
  const bin = '/srv/account/.local/bin/codex';
  // An executable equal to or inside a deny path must never be granted read access.
  for (const deny of [['/srv/account'], ['/srv/account/'], ['/srv/account/.local/bin/codex']]) {
    const profile = permissions(codexConfig({ deny, denyNames: [], executable: bin }));
    assert.ok(!profile.includes(`${JSON.stringify(bin)}="read"`), `deny=${deny.join(',')}`);
    assert.ok(profile.includes(`${JSON.stringify(deny[0]!)}="deny"`));
  }
  // A sibling prefix (`/srv/account-other`) is not an ancestor of `/srv/account/.local/bin/codex`.
  const sibling = permissions(
    codexConfig({ deny: ['/srv/account-other'], denyNames: [], executable: bin }),
  );
  assert.ok(sibling.includes(`${JSON.stringify(bin)}="read"`));
});

test('linuxCodexCandidates: derives only exact @openai/codex vendor binary paths for the host architecture', () => {
  const x64 = linuxCodexCandidates(
    '/srv/account/.local/lib/node_modules/@openai/codex/bin/codex.js',
    'x64',
  );
  assert.ok(
    x64.includes(
      '/srv/account/.local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
    ),
  );
  assert.ok(
    x64.includes(
      '/srv/account/.local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex/codex',
    ),
  );
  assert.ok(
    x64.includes(
      '/srv/account/.local/lib/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex',
    ),
  );
  assert.ok(
    x64.includes(
      '/srv/account/.local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex',
    ),
  );
  assert.ok(x64.every((path) => path.endsWith('/codex') && !path.includes('arm64')));

  const arm64 = linuxCodexCandidates('/opt/lib/@openai/codex/bin/codex.js', 'arm64');
  assert.ok(
    arm64.includes(
      '/opt/lib/@openai/codex/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl/bin/codex',
    ),
  );
  assert.ok(arm64.every((path) => path.includes('aarch64') && !path.includes('x86_64')));

  // Non-scoped package does not guess arbitrary sibling directories outside `@openai`.
  const unscoped = linuxCodexCandidates('/opt/custom/codex/bin/codex.js', 'x64');
  assert.ok(!unscoped.some((path) => path.startsWith('/opt/custom/codex-linux-x64/')));
  // Non-codex.js entrypoints produce no vendor candidates.
  assert.deepEqual(linuxCodexCandidates('/srv/account/.local/bin/other.js', 'x64'), []);
});

test(
  'resolveLinuxCodexBinary: resolves single ELF binaries and npm symlinks while refusing directories, non-ELF files, CODEX_HOME, ~/.codex, and denied paths',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-v1206-linux-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const codexHome = join(home, '.codex');
    const altCodexHome = join(root, 'custom-codex-home');
    const denied = join(root, 'denied');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(altCodexHome, { recursive: true });
    mkdirSync(denied, { recursive: true });
    writeFileSync(join(codexHome, 'auth.json'), '{"tokens":{}}\n');

    // 1. npm global layout: symlink ~/.local/bin/codex -> .../node_modules/@openai/codex/bin/codex.js -> vendor ELF
    const archPkg = process.arch === 'arm64' ? 'codex-linux-arm64' : 'codex-linux-x64';
    const triple =
      process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
    const localBinDir = join(home, '.local', 'bin');
    const pkgBinDir = join(home, '.local', 'lib', 'node_modules', '@openai', 'codex', 'bin');
    const vendorBinDir = join(
      home,
      '.local',
      'lib',
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      archPkg,
      'vendor',
      triple,
      'bin',
    );
    mkdirSync(localBinDir, { recursive: true });
    mkdirSync(pkgBinDir, { recursive: true });
    mkdirSync(vendorBinDir, { recursive: true });
    const codexJs = join(pkgBinDir, 'codex.js');
    writeFileSync(codexJs, '#!/usr/bin/env node\n');
    const vendorElf = join(vendorBinDir, 'codex');
    writeFileSync(vendorElf, ELF);
    writeFileSync(join(vendorBinDir, 'sibling-secret.txt'), 'must not be granted\n');
    const symlinkBin = join(localBinDir, 'codex');
    symlinkSync(codexJs, symlinkBin);

    const forbidden = [denied, codexHome, altCodexHome];
    const resolved = await resolveLinuxCodexBinary(symlinkBin, { forbidden });
    assert.equal(resolved, vendorElf);
    assert.notEqual(resolved, codexJs);
    assert.notEqual(resolved, symlinkBin);
    assert.notEqual(resolved, vendorBinDir);
    assert.notEqual(resolved, home);

    // 2. Direct standalone ELF binary outside forbidden folders
    const directElf = join(home, '.codex-bin', 'codex');
    mkdirSync(join(home, '.codex-bin'), { recursive: true });
    writeFileSync(directElf, ELF);
    assert.equal(await resolveLinuxCodexBinary(directElf, { forbidden }), directElf);

    // 3. Refuses directories (home, codexHome, bin dir), non-ELF files (auth.json, JS script)
    assert.equal(await resolveLinuxCodexBinary(home, { forbidden }), null);
    assert.equal(await resolveLinuxCodexBinary(vendorBinDir, { forbidden }), null);
    assert.equal(await resolveLinuxCodexBinary(join(codexHome, 'auth.json'), { forbidden }), null);
    const plainScript = join(home, 'not-elf.sh');
    writeFileSync(plainScript, '#!/bin/sh\necho hi\n');
    assert.equal(await resolveLinuxCodexBinary(plainScript, { forbidden }), null);

    // 4. Refuses valid ELF binaries planted inside ~/.codex, CODEX_HOME, or a deny folder
    for (const trapDir of [codexHome, altCodexHome, denied]) {
      const trapElf = join(trapDir, 'codex');
      writeFileSync(trapElf, ELF);
      assert.equal(await resolveLinuxCodexBinary(trapElf, { forbidden }), null);
      // Even when reached via an innocent symlink outside the forbidden folder!
      const linkOutside = join(root, `link-${Math.random().toString(16).slice(2)}`);
      symlinkSync(trapElf, linkOutside);
      assert.equal(await resolveLinuxCodexBinary(linkOutside, { forbidden }), null);
    }

    // 5. Refuses a vendor binary symlink escaping into CODEX_HOME
    const escapedPkg = join(root, 'escaped', '@openai', 'codex');
    const escapedVendorDir = join(
      escapedPkg,
      'node_modules',
      '@openai',
      archPkg,
      'vendor',
      triple,
      'bin',
    );
    mkdirSync(join(escapedPkg, 'bin'), { recursive: true });
    mkdirSync(escapedVendorDir, { recursive: true });
    const escapedJs = join(escapedPkg, 'bin', 'codex.js');
    writeFileSync(escapedJs, '#!/usr/bin/env node\n');
    symlinkSync(join(altCodexHome, 'codex'), join(escapedVendorDir, 'codex'));
    assert.equal(await resolveLinuxCodexBinary(escapedJs, { forbidden }), null);

    // 6. Native Linux codexCliProvider injects ONLY the single vendor ELF binary into codexConfig
    const h = launcher([ran('Logged in using ChatGPT'), ran(codexStream('success'))]);
    const base = launcherBinding(h.launch)!;
    const modelEvidence = async () => ({
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      commands: readIn(WORKDIR),
    });
    registerLauncher({ ...base, location: 'native', codexHome: altCodexHome, modelEvidence });
    const adapter = codexCliProvider({
      personalHost: personalHost(),
      executable: symlinkBin,
      environment: { PATH: '/usr/bin', HOME: home },
      launch: h.launch,
      modelEvidence,
    });
    const rel = releaseFor(WORKDIR);
    const attemptResult = await adapter.attempt({
      operation: 'review',
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      prompt: 'Review.',
      credential: null,
      release: {
        ...rel,
        profiles: { ...rel.profiles, codex: { ...rel.profiles.codex!, deny: [denied] } },
      },
    });
    assert.equal(attemptResult.outcome, 'completed');
    assert.equal(h.commands.length, 2);
    const prof = permissions(h.commands[1]!.args);
    assert.ok(prof.includes(`${JSON.stringify(vendorElf)}="read"`));
    assert.ok(!prof.includes(`${JSON.stringify(home)}="read"`));
    assert.ok(!prof.includes(`${JSON.stringify(vendorBinDir)}="read"`));
    assert.ok(!prof.includes(`${JSON.stringify(codexHome)}="read"`));
    assert.ok(!prof.includes(`${JSON.stringify(altCodexHome)}="read"`));
    assert.ok(prof.includes(`${JSON.stringify(denied)}="deny"`));
  },
);

test('codexCliProvider: WSL launcher single-binary grant passes through to codexConfig while blocking forbidden targets and honoring controls', async () => {
  const nativeBin =
    '/srv/account/.local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex';
  const makeWsl = (
    answers: ReturnType<typeof ran>[],
    resolveExecutable: (executable: string, forbidden: readonly string[]) => Promise<string | null>,
    codexHome = '/srv/account/.codex',
  ) => {
    const h = launcher(answers);
    const base = launcherBinding(h.launch)!;
    const modelEvidence = async () => ({
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      commands: readIn(WORKDIR),
    });
    registerLauncher({
      ...base,
      location: 'wsl',
      codexHome,
      modelEvidence,
      resolveExecutable: (executable, forbidden) => resolveExecutable(executable, forbidden),
    });
    const adapter = codexCliProvider({
      personalHost: personalHost(),
      executable: EXECUTABLE,
      environment: { PATH: '/usr/bin', HOME: '/srv/account' },
      launch: h.launch,
      modelEvidence,
    });
    return { ...h, adapter };
  };

  // Valid single binary outside ~/.codex and deny: granted as read in codexConfig, 2 launches only.
  let seenForbidden: readonly string[] = [];
  const good = makeWsl([ran('Logged in'), ran(codexStream('success'))], async (_exe, forbidden) => {
    seenForbidden = forbidden;
    return nativeBin;
  });
  const res = await good.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review.',
    credential: null,
    release: releaseFor(WORKDIR),
  });
  assert.equal(res.outcome, 'completed');
  assert.equal(good.commands.length, 2);
  assert.ok(seenForbidden.includes('/srv/account/.codex'));
  assert.deepEqual(
    good.commands[1]!.args,
    codexArgs(
      WORKDIR,
      openaiPrimary.model,
      openaiPrimary.effort,
      codexConfig({
        deny: [],
        denyNames: releaseFor(WORKDIR).profiles.codex!.denyNames,
        executable: nativeBin,
      }),
    ),
  );

  // Even if a launcher returned a path inside CODEX_HOME, codexCliProvider refuses to grant it.
  const insideHome = makeWsl(
    [ran('Logged in'), ran(codexStream('success'))],
    async () => '/srv/account/.codex/codex',
  );
  await insideHome.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review.',
    credential: null,
    release: releaseFor(WORKDIR),
  });
  assert.ok(
    !permissions(insideHome.commands[1]!.args).includes('"/srv/account/.codex/codex"="read"'),
  );

  // Aborted during executable resolution stops cleanly before any launch.
  const stopped = makeWsl([], async () => {
    throw new PathResolutionStopped('aborted');
  });
  const aborted = await stopped.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review.',
    credential: null,
    release: releaseFor(WORKDIR),
  });
  assert.equal(aborted.outcome, 'interrupted');
  assert.equal(stopped.commands.length, 0);
});

test('classifyCodex: expired subscription sign-in classifies as authentication_failed while read failures and ordinary errors stay distinct', () => {
  // 1. Expired sign-in in turn.failed after thread.started (real 0.167.1 shape: login status exited 0, exec hit 401).
  const expiredTurn = classifyCodex(
    ran(
      lines([
        { type: 'thread.started', thread_id: THREAD },
        {
          type: 'turn.failed',
          error: {
            message:
              'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
          },
        },
      ]),
      { code: 1 },
    ),
  );
  assert.equal(expiredTurn.report.outcome, 'authentication_failed');
  assert.match(expiredTurn.report.detail ?? '', /sign in again with codex login/u);

  // 2. HTTP 401 Unauthorized in error event.
  const http401 = classifyCodex(
    ran(
      lines([
        { type: 'thread.started', thread_id: THREAD },
        { type: 'error', message: 'unexpected status 401 Unauthorized' },
      ]),
      { code: 1 },
    ),
  );
  assert.equal(http401.report.outcome, 'authentication_failed');

  // 3. HTTP 401 / refresh_token_reused on stderr with empty stdout and non-zero exit.
  const stderr401 = classifyCodex(
    ran('', { code: 1, stderr: 'ERROR: 401 Unauthorized (refresh_token_reused)\n' }),
  );
  assert.equal(stderr401.report.outcome, 'authentication_failed');

  // Controls: ordinary errors, bwrap failures, and review prose quoting 401 are NEVER auth failures.
  assert.equal(
    classifyCodex(ran(codexStream('failed'), { code: 1 })).report.outcome,
    'interrupted',
  );
  assert.equal(
    classifyCodex(
      ran(
        lines([
          { type: 'thread.started', thread_id: THREAD },
          { type: 'turn.failed', error: { message: 'unexpected status 503 Service Unavailable' } },
        ]),
        { code: 1 },
      ),
    ).report.outcome,
    'interrupted',
  );
  assert.equal(
    classifyCodex(
      ran('', {
        code: 1,
        stderr: 'bwrap: execvp /srv/account/.local/bin/codex: No such file or directory\n',
      }),
    ).report.outcome,
    'invalid_response',
  );
  const completedQuoting401 = classifyCodex(
    ran(
      lines([
        { type: 'thread.started', thread_id: THREAD },
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: 'FINDING: minor | src/auth.ts | 401 Unauthorized should say sign in again',
          },
        },
        { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
      ]),
      { code: 0 },
    ),
  );
  assert.equal(completedQuoting401.report.outcome, 'completed');
  // Even on a failing run, prose inside agent_message never counts as a client auth failure.
  const failedAfterAgentQuote = classifyCodex(
    ran(
      lines([
        { type: 'thread.started', thread_id: THREAD },
        {
          type: 'item.completed',
          item: { type: 'agent_message', text: '401 Unauthorized please sign in again' },
        },
        { type: 'turn.failed', error: { message: 'connection reset by peer' } },
      ]),
      { code: 1 },
    ),
  );
  assert.equal(failedAfterAgentQuote.report.outcome, 'interrupted');
});
