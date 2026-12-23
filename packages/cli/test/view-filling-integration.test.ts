import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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
import { readGitBlobs, readGitMetadata, readGitObjects } from '../src/git-objects.ts';
import type { Host } from '../src/host.ts';
import { readView } from '../src/job-run.ts';
import type { Places } from '../src/places.ts';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { gitPath } from './support/world.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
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

function historicalVerdictPairs(
  limit: number,
): { readonly base: string; readonly candidate: string }[] {
  const env = cleanGitEnv();
  const list = spawnSync(
    gitPath(),
    ['-C', repoRoot, 'ls-tree', '--full-tree', 'refs/temrax/verdicts'],
    {
      env,
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  if (list.status !== 0 || !list.stdout.trim()) return [];
  const blobIds = list.stdout
    .trim()
    .split('\n')
    .map((line) => line.split(/\s+/u)[2])
    .filter((id): id is string => Boolean(id))
    .slice(0, limit * 4);
  if (blobIds.length === 0) return [];
  const batch = spawnSync(gitPath(), ['-C', repoRoot, 'cat-file', '--batch'], {
    env,
    input: `${blobIds.join('\n')}\n`,
    maxBuffer: 1 << 26,
    windowsHide: true,
  });
  if (batch.status !== 0) return [];
  const pairs: { readonly base: string; readonly candidate: string }[] = [];
  const seen = new Set<string>();
  let at = 0;
  for (const id of blobIds) {
    const nl = batch.stdout.indexOf(10, at);
    if (nl === -1) break;
    const header = batch.stdout.subarray(at, nl).toString('utf8').split(' ');
    at = nl + 1;
    const size = Number(header[2]);
    if (header[0] !== id || !Number.isSafeInteger(size)) break;
    const text = batch.stdout.subarray(at, at + size).toString('utf8');
    at += size + 1;
    try {
      const rec = JSON.parse(text) as { binding?: { base?: string; head?: string } };
      const base = rec.binding?.base;
      const candidate = rec.binding?.head;
      if (!base || !candidate || seen.has(`${base}:${candidate}`)) continue;
      const check = spawnSync(
        gitPath(),
        ['-C', repoRoot, 'rev-list', '--no-walk', base, candidate],
        {
          env,
          encoding: 'utf8',
          windowsHide: true,
        },
      );
      if (check.status !== 0) continue;
      seen.add(`${base}:${candidate}`);
      pairs.push({ base, candidate });
      if (pairs.length >= limit) break;
    } catch {
      continue;
    }
  }
  return pairs;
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

test('ten of our own reviews produce byte-for-byte identical views, manifests, hashes, and content keys old vs new', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'v176b-verdicts-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const pairs = historicalVerdictPairs(10);
  // In shallow CI clones without refs/temrax/verdicts, fall back to recent history pairs.
  const targets =
    pairs.length > 0
      ? pairs
      : (() => {
          const log = spawnSync(gitPath(), ['-C', repoRoot, 'rev-list', '-n', '6', 'HEAD'], {
            env: cleanGitEnv(),
            encoding: 'utf8',
            windowsHide: true,
          });
          const commits = (log.stdout ?? '').trim().split('\n').filter(Boolean);
          return commits.slice(1).map((base, idx) => ({ base, candidate: commits[idx]! }));
        })();
  assert.ok(targets.length > 0);
  const security: SecurityRules = { exclude: [], secretPatterns: [] };
  for (const { base, candidate } of targets) {
    const oldRead = await readGitObjects({
      execution: directExecution(),
      node: process.execPath,
      git: gitPath(),
      repository: repoRoot,
      workingFolder: work,
      base,
      candidate,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    });
    const oldView = await buildView({ objects: oldRead.objects, base, candidate, security });
    const newResult = await buildStreamedGitView(repoRoot, base, candidate, security, work);
    const newView = newResult.view;

    assert.equal(newResult.diffSha256, oldRead.diffSha256, `${base}..${candidate} diffSha256`);
    assert.equal(newView.manifest, oldView.manifest, `${base}..${candidate} manifest`);
    assert.equal(newView.sha256, oldView.sha256, `${base}..${candidate} sha256`);
    assert.equal(newView.rules, oldView.rules, `${base}..${candidate} rules`);
    assert.equal(newView.listing, undefined);
    assert.equal(newView.listingDigest, undefined);
    assert.equal(changesText(newView), changesText(oldView));

    const changedPaths = oldView.changes.map((c) => c.path);
    assert.deepEqual(
      viewUnits(newView, changedPaths, changedPaths),
      viewUnits(oldView, changedPaths, changedPaths),
      `${base}..${candidate} viewUnits`,
    );
    const oldReq = bindRequest(oldView, { operation: 'review', prompt: 'Review this change.' });
    const newReq = bindRequest(newView, { operation: 'review', prompt: 'Review this change.' });
    assert.equal(newReq.text, oldReq.text);
    assert.deepEqual(newReq.binding, oldReq.binding);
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
