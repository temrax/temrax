import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  bindRequest,
  buildView,
  changesText,
  isIntactView,
  LISTING_FILE,
  listingText,
  MAX_ENTRIES,
  openCheckout,
  viewUnits,
  type SecurityRules,
} from '@temrax/router';
import type { Execution } from '@temrax/supervisor/execution';
import { readGitBlobs, readGitMetadata } from '../src/git-objects.ts';
import type { Host } from '../src/host.ts';
import { readView } from '../src/job-run.ts';
import type { Places } from '../src/places.ts';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { gitPath } from './support/world.ts';

const winEnv = (): Readonly<Record<string, string>> =>
  process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {};

function directExecution(onStdoutBytes?: (bytes: number) => void): Execution {
  return async (command) => {
    const result = spawnSync(command.executable, [...command.args], {
      cwd: command.cwd,
      env: { ...command.env },
      input: command.input ?? '',
      encoding: 'utf8',
      maxBuffer: 1 << 26,
      windowsHide: true,
    });
    const stdout = result.stdout ?? '';
    onStdoutBytes?.(Buffer.byteLength(stdout, 'utf8'));
    return {
      started: result.error === undefined,
      code: result.status,
      stdout,
      stderr: result.stderr ?? '',
      aborted: false,
      expired: false,
      confirmedEnd: true,
    };
  };
}

function cleanGitEnv() {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Example Author',
    GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Example Author',
    GIT_COMMITTER_EMAIL: 'author@example.invalid',
  };
}

function smallHistory(repo: string) {
  const run = (args: string[], input?: string) => {
    const result = spawnSync(gitPath(), ['-C', repo, ...args], {
      input,
      env: cleanGitEnv(),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  run(['init', '-q', '--initial-branch=main', '--object-format=sha1']);
  const stream: string[] = [];
  for (let i = 0; i <= 10; i++) {
    stream.push(
      'commit refs/heads/main',
      `committer Author <author@example.invalid> ${1700000000 + i} +0000`,
      'data 4',
      'step',
    );
    for (const [file, text] of [
      ['src/main.ts', `import './lib.ts'; // ${i}`],
      ['src/lib.ts', 'export const value = 1;'],
      ['hidden/nested/data.txt', `revision ${i}`],
    ] as const)
      stream.push('M 100644 inline ' + file, 'data ' + Buffer.byteLength(text), text);
    stream.push('');
  }
  run(['fast-import', '--quiet'], stream.join('\n') + '\n');
  return run(['rev-list', '--reverse', 'HEAD']).split(/\r?\n/u);
}

function fingerprint(view: Parameters<typeof viewUnits>[0]) {
  const paths = ['src/main.ts', 'hidden/'];
  const request = bindRequest(view, { operation: 'review', prompt: 'Review this change.' });
  return createHash('sha256')
    .update(
      JSON.stringify([
        view.manifest,
        view.sha256,
        view.rules,
        changesText(view),
        viewUnits(view, paths, paths),
        request.text,
        request.binding,
      ]),
    )
    .digest('hex');
}

async function buildStreamedGitView(
  repository: string,
  base: string,
  candidate: string,
  security: SecurityRules,
  workingFolder: string,
  onStdoutBytes?: (bytes: number) => void,
) {
  const execution = directExecution(onStdoutBytes);
  const deadline = Date.now() + 60_000;
  const environment = winEnv();
  const metadata = await readGitMetadata({
    execution,
    node: process.execPath,
    git: gitPath(),
    repository,
    workingFolder,
    base,
    candidate,
    environment,
    deadline,
  });
  const view = await buildView({
    streamed: {
      base: metadata.base,
      candidate: metadata.candidate,
      readBlobs: async (ids) => {
        const batch = await readGitBlobs({
          execution,
          node: process.execPath,
          git: gitPath(),
          repository,
          workingFolder,
          ids,
          environment,
          deadline,
        });
        const loaded = new Map<string, Uint8Array>();
        for (const [id, object] of batch.loaded) loaded.set(id, object.bytes);
        return { loaded, oversized: batch.oversized };
      },
    },
    base,
    candidate,
    security,
  });
  return { view, diffSha256: metadata.diffSha256 };
}

test('small views retain the pre-streaming fingerprints including withheld directory identities', async (t) => {
  // Captured with the object reader and router at 19ee3f81, including the content units.
  const expected = [
    '91a77b06f630aaaa0182712e56e178d6f3facf18d65fc9ea848bddf010226c2b',
    'ec354e89a9090aa5a888513b82ec28a12673a00a67c7d1ee21230d28bf54a643',
    '5d6efa24b9a2d2139c40bca4f3f386004dc3ba00779fba6c817102513d957942',
    '230f6aa1e2223ddb96cc97746d9c1e6afad4c4907fb760b41ac1ffe219d2ca95',
    '08888acc3ee80f8e9aac868346bceaabc0cf50af3ec1b58e940674481a68ef65',
    '69e9b82d13ab573d95d380380888caef4e7ec1f399d8ef6daef0b073e45d4cf9',
    'b9f381f6fcd34f250f83df62a6a16dc0b58dc45bcde619842aa20886417d32c7',
    '1037cf6dc07bb6b4289dceb164db37f6f59dbea3159aec00e7287d4ed4bc4ab6',
    '34ddf6977c3977858f6cab6ed3d407b9b90ef2fac6bbfe3456bff50330e3cf5c',
    '1ccfeba630c87d7dacf09f43e3a4b98f201c93cd9eb078dd6b4cc1fbfe0c80ef',
  ];
  const work = mkdtempSync(join(tmpdir(), 'small-view-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const repo = join(work, 'repo');
  mkdirSync(repo);
  const ids = smallHistory(repo);
  assert.equal(ids.length, expected.length + 1);
  for (const [i, hash] of expected.entries()) {
    const { view } = await buildStreamedGitView(
      repo,
      ids[i]!,
      ids[i + 1]!,
      { exclude: ['hidden'], secretPatterns: [] },
      work,
    );
    assert.deepEqual(
      view.changes.map((c) => c.path),
      ['hidden/', 'src/main.ts'],
    );
    assert.equal(view.listingDigest, undefined);
    assert.equal(view.listing, undefined);
    assert.equal(fingerprint(view), hash, 'pair ' + i);
  }
});

test('55,000-file Git repository builds a filled view with listing.txt under the 32 MiB stdout cap', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'v176b-55k-'));
  const repo = join(work, 'repo');
  const checkoutParent = join(work, 'checkouts');
  mkdirSync(repo, { recursive: true });
  mkdirSync(checkoutParent, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const env = cleanGitEnv();

  const init = spawnSync(gitPath(), ['init', '-q', '--initial-branch=main', repo], {
    env,
    windowsHide: true,
  });
  assert.equal(init.status, 0);

  // Build 55,000-file repository via fast-import (~0.5s using a shared 2 KiB blob).
  const noiseBody = `${'n'.repeat(79)}\n`.repeat(25); // 2,000 bytes
  const lines: string[] = [
    'blob',
    'mark :9',
    `data ${Buffer.byteLength(noiseBody)}`,
    noiseBody.slice(0, -1),
    'commit refs/heads/main',
    'mark :1',
    'committer Author <author@example.invalid> 1700000000 +0000',
    'data 4',
    'base',
    'M 100644 inline go.mod',
    'data 23',
    'module example.com/big\n',
    'M 100644 inline pkg/core/app.go',
    'data 56',
    'package core\nimport "example.com/big/pkg/dep"\n// base\n\n\n',
    'M 100644 inline pkg/dep/lib.go',
    'data 21',
    'package dep\n// dep v1',
    'M 100644 inline .env',
    'data 9',
    'SECRET=1\n',
  ];
  const totalNoise = 55_000;
  for (let i = 0; i < totalNoise; i += 1) {
    const dir = String(Math.floor(i / 500)).padStart(3, '0');
    lines.push(`M 100644 :9 zzz/d${dir}/f${String(i).padStart(5, '0')}.txt`);
  }
  lines.push(
    'commit refs/heads/main',
    'mark :2',
    'committer Author <author@example.invalid> 1700000001 +0000',
    'data 4',
    'head',
    'from :1',
    'M 100644 inline pkg/core/app.go',
    'data 56',
    'package core\nimport "example.com/big/pkg/dep"\n// head\n\n\n',
    '',
  );
  const imported = spawnSync(gitPath(), ['-C', repo, 'fast-import', '--quiet'], {
    env,
    input: lines.join('\n'),
    maxBuffer: 1 << 26,
    windowsHide: true,
  });
  assert.equal(imported.status, 0, imported.stderr?.toString('utf8'));

  const base = spawnSync(gitPath(), ['-C', repo, 'rev-parse', 'HEAD~1'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  }).stdout.trim();
  const candidate = spawnSync(gitPath(), ['-C', repo, 'rev-parse', 'HEAD'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  }).stdout.trim();

  let maxStdoutBytes = 0;
  const { view } = await buildStreamedGitView(
    repo,
    base,
    candidate,
    { exclude: [], secretPatterns: [] },
    work,
    (bytes) => {
      if (bytes > maxStdoutBytes) maxStdoutBytes = bytes;
    },
  );
  assert.ok(isIntactView(view));
  assert.ok(maxStdoutBytes < 32 * 1024 * 1024, `maxStdoutBytes=${maxStdoutBytes}`);
  assert.ok(view.files.candidate.length > 0 && view.files.candidate.length <= MAX_ENTRIES);
  assert.ok(view.listing && view.listing.candidate.length > 35_000);
  assert.ok(view.files.candidate.some((f) => f.path === 'pkg/core/app.go'));
  assert.ok(view.files.candidate.some((f) => f.path === 'pkg/dep/lib.go'));
  assert.ok(view.files.candidate.some((f) => f.path === 'go.mod'));
  assert.ok(!view.listing.candidate.includes('.env'));
  assert.ok(listingText(view).includes('candidate:zzz/'));
  void checkoutParent;
  void openCheckout;
  void existsSync;
  void readFileSync;
  void LISTING_FILE;
});

test('readView preserves end_unconfirmed and git_read_failed when Phase 2 readGitBlobs fails (B-07)', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'v176b-phase2-err-'));
  const repo = join(work, 'repo');
  mkdirSync(repo, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const env = cleanGitEnv();
  const runGit = (...args: string[]) =>
    spawnSync(gitPath(), ['-C', repo, ...args], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(runGit('init', '-q', '--initial-branch=main').status, 0);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  assert.equal(runGit('add', '-A').status, 0);
  assert.equal(runGit('commit', '-qm', 'base').status, 0);
  const base = runGit('rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  assert.equal(runGit('add', '-A').status, 0);
  assert.equal(runGit('commit', '-qm', 'head').status, 0);
  const candidate = runGit('rev-parse', 'HEAD').stdout.trim();

  const runWithPhase2Fault = async (fault: () => Promise<never>) => {
    let calls = 0;
    const baseExec = directExecution();
    const host = {
      platform: process.platform,
      home: work,
      node: process.execPath,
      environment: process.env,
      write: () => undefined,
      output: () => undefined,
      execution: (): Execution => async (cmd) => {
        calls += 1;
        if (calls === 2) return fault();
        return baseExec(cmd);
      },
    } as unknown as Host;
    const places = { state: work, gitJobDirectory: work } as unknown as Places;
    return readView(
      host,
      places,
      { repository: repo, base, candidate, git: gitPath() },
      { exclude: [], secretPatterns: [] },
      Date.now() + 30_000,
    );
  };

  const unconfirmed = await runWithPhase2Fault(async () => {
    throw new UnconfirmedEnd();
  });
  assert.ok('cause' in unconfirmed);
  assert.equal(unconfirmed.cause, 'end_unconfirmed');
  assert.equal(unconfirmed.failure.class, 'end_unconfirmed');

  const incomplete = await runWithPhase2Fault(async () => {
    throw new Error('output-incomplete');
  });
  assert.ok('cause' in incomplete);
  assert.equal(incomplete.cause, 'git_read_failed');
  assert.equal(incomplete.failure.class, 'output_incomplete');
});
