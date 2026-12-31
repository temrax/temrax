import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildView, MAX_BLOB_BYTES, type GitObjects, type SecurityRules } from '@temrax/router';
import type { Execution } from '@temrax/supervisor/execution';
import {
  GitReadFailure,
  readGitBlobs,
  readGitMetadata,
  readGitObjects,
} from '../src/git-objects.ts';
import { plainExecution } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const winEnv = (): Readonly<Record<string, string>> =>
  process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {};

/** Direct Node execution without supervisor, capturing stdout byte length for transfer checks. */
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

function referenceRead(folder: string, base: string, candidate: string) {
  const env = cleanGitEnv();
  const run = (args: readonly string[], input?: string) => {
    const res = spawnSync(gitPath(), ['-C', folder, ...args], {
      env,
      input,
      maxBuffer: 1 << 29,
      windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr?.toString('utf8'));
    return res.stdout;
  };
  // Exact old whole-tree protocol (`rev-list --objects` + `cat-file --batch`).
  const ids = run([
    'rev-list',
    '--objects',
    '--no-object-names',
    '--no-walk',
    '--end-of-options',
    base,
    candidate,
  ])
    .toString('latin1')
    .split('\n')
    .filter(Boolean);
  const batch = run(['cat-file', '--batch'], ids.join('\n') + '\n');
  const store = new Map<string, { type: string; bytes: Uint8Array }>();
  let at = 0;
  for (const id of ids) {
    const end = batch.indexOf(10, at);
    const [name, type, size] = batch.subarray(at, end).toString('latin1').split(' ');
    assert.equal(name, id);
    const length = Number(size);
    store.set(id, {
      type: type!,
      bytes: new Uint8Array(batch.subarray(end + 1, end + 1 + length)),
    });
    at = end + 1 + length + 1;
  }
  const objects: GitObjects = {
    read: async (id) => {
      const object = store.get(id);
      if (!object) throw new Error(`missing ${id}`);
      return object;
    },
  };
  const diff = run([
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--binary',
    '--full-index',
    '--no-renames',
    '--end-of-options',
    base,
    candidate,
  ]);
  return { objects, diffSha256: createHash('sha256').update(diff).digest('hex') };
}

function makeRepo(t: test.TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-v176a-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const env = cleanGitEnv();
  const git = (args: readonly string[], input?: string | Buffer) => {
    const res = spawnSync(gitPath(), ['-C', folder, '-c', 'core.autocrlf=false', ...args], {
      env,
      input,
      maxBuffer: 1 << 26,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr?.toString('utf8')}`);
    return res.stdout.toString('utf8').trim();
  };
  git(['init', '--quiet', '--initial-branch=main', `--object-format=${format}`]);
  const write = (rel: string, content: string | Buffer) => {
    const full = join(folder, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  };
  const commit = (message: string) => {
    git(['add', '-A']);
    git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message]);
    return git(['rev-parse', 'HEAD']);
  };
  return { folder, git, write, commit };
}

test('streamed readGitObjects produces byte-identical ReviewView, manifest, sha256 and diffSha256 across 10 commit pairs', async (t) => {
  const security: SecurityRules = { exclude: ['private/**'], secretPatterns: [] };
  const execution = directExecution();

  // 1. Always run 10 diverse synthetic commit pairs (SHA-1 and SHA-256) in CI and locally.
  const repo = makeRepo(t, 'sha1');
  repo.write('package.json', '{"name":"demo"}\n');
  repo.write('temrax.config.json', '{}\n');
  repo.write('pnpm-workspace.yaml', 'packages: [packages/*]\n');
  repo.write('packages/a/package.json', '{"name":"@temrax/a"}\n');
  repo.write('packages/a/src/index.ts', 'export const a = 1;\n');
  repo.write('packages/b/package.json', '{"name":"@temrax/b"}\n');
  repo.write('packages/b/src/index.ts', 'export const b = 2;\n');
  repo.write('docs/guide.md', '# Guide\n');
  repo.write('.env', 'EXAMPLE=1\n');
  repo.write('private/note.txt', 'hidden\n');
  const commits: string[] = [repo.commit('c0')];

  for (let i = 1; i <= 10; i += 1) {
    repo.write('packages/a/src/index.ts', `export const a = ${i};\n`);
    if (i % 2 === 0) repo.write(`packages/a/src/extra-${i}.ts`, `export const e = ${i};\n`);
    if (i === 5) repo.write('packages/a/src/bin.dat', Buffer.from([0, 1, 2, 3, 255]));
    if (i === 7) unlinkSync(join(repo.folder, 'packages/a/src/extra-2.ts'));
    if (i === 9) repo.write('docs/guide.md', `# Guide ${i}\n`);
    commits.push(repo.commit(`c${i}`));
  }

  for (let i = 0; i < 10; i += 1) {
    const base = commits[i]!;
    const candidate = commits[i + 1]!;
    const oldRead = referenceRead(repo.folder, base, candidate);
    const newRead = await readGitObjects({
      execution,
      node: process.execPath,
      git: gitPath(),
      repository: repo.folder,
      workingFolder: repo.folder,
      base,
      candidate,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    });
    assert.equal(newRead.diffSha256, oldRead.diffSha256, `pair ${i} diffSha256`);
    const oldView = await buildView({ objects: oldRead.objects, base, candidate, security });
    const newView = await buildView({ objects: newRead.objects, base, candidate, security });
    assert.equal(newView.manifest, oldView.manifest, `pair ${i} manifest`);
    assert.equal(newView.sha256, oldView.sha256, `pair ${i} sha256`);
  }

  // 2. When historical verdicts from refs/temrax/verdicts are present locally, verify 10 real reviews too.
  const verdictList = spawnSync(
    gitPath(),
    ['-C', repoRoot, 'ls-tree', '-r', '--name-only', 'refs/temrax/verdicts'],
    { env: cleanGitEnv(), encoding: 'utf8', windowsHide: true },
  );
  if (verdictList.status === 0) {
    const names = verdictList.stdout.trim().split(/\r?\n/u).filter(Boolean).slice(-30).reverse();
    const pairs: { base: string; head: string }[] = [];
    const seen = new Set<string>();
    for (const name of names) {
      if (pairs.length >= 10) break;
      const blob = spawnSync(
        gitPath(),
        ['-C', repoRoot, 'cat-file', 'blob', `refs/temrax/verdicts:${name}`],
        { env: cleanGitEnv(), encoding: 'utf8', windowsHide: true },
      );
      if (blob.status !== 0) continue;
      const record = JSON.parse(blob.stdout) as {
        binding?: { base?: string; head?: string };
      };
      const base = record.binding?.base;
      const head = record.binding?.head;
      if (!base || !head || seen.has(`${base}:${head}`)) continue;
      const check = spawnSync(gitPath(), ['-C', repoRoot, 'cat-file', '-e', `${head}^{commit}`], {
        env: cleanGitEnv(),
        windowsHide: true,
      });
      const checkBase = spawnSync(
        gitPath(),
        ['-C', repoRoot, 'cat-file', '-e', `${base}^{commit}`],
        { env: cleanGitEnv(), windowsHide: true },
      );
      if (check.status !== 0 || checkBase.status !== 0) continue;
      seen.add(`${base}:${head}`);
      pairs.push({ base, head });
    }
    const ownSecurity: SecurityRules = { exclude: [], secretPatterns: [] };
    for (const [index, pair] of pairs.entries()) {
      const oldRead = referenceRead(repoRoot, pair.base, pair.head);
      const newRead = await readGitObjects({
        execution,
        node: process.execPath,
        git: gitPath(),
        repository: repoRoot,
        workingFolder: repoRoot,
        base: pair.base,
        candidate: pair.head,
        environment: winEnv(),
        deadline: Date.now() + 60_000,
      });
      assert.equal(newRead.diffSha256, oldRead.diffSha256, `real verdict ${index} diffSha256`);
      const oldView = await buildView({
        objects: oldRead.objects,
        base: pair.base,
        candidate: pair.head,
        security: ownSecurity,
      });
      const newView = await buildView({
        objects: newRead.objects,
        base: pair.base,
        candidate: pair.head,
        security: ownSecurity,
      });
      assert.equal(newView.manifest, oldView.manifest, `real verdict ${index} manifest`);
      assert.equal(newView.sha256, oldView.sha256, `real verdict ${index} sha256`);
    }
  }
});

test('two-phase readGitMetadata and readGitBlobs skip >1 MiB blobs without buffering and enforce transfer limits', async (t) => {
  const repo = makeRepo(t, 'sha1');
  const smallText = 'export const x = 1;\n';
  const bigBuf = Buffer.alloc(MAX_BLOB_BYTES + 256 * 1024, 0x61); // 1.25 MiB
  repo.write('src/small.ts', smallText);
  repo.write('assets/huge.bin', bigBuf);
  repo.write('.env', 'EXAMPLE=1\n');
  const base = repo.commit('base');

  repo.write('src/small.ts', 'export const x = 2;\n');
  repo.write('src/added.ts', 'export const y = 3;\n');
  const candidate = repo.commit('candidate');

  let metaBytes = 0;
  const meta = await readGitMetadata({
    execution: directExecution((n) => {
      metaBytes = n;
    }),
    node: process.execPath,
    git: gitPath(),
    repository: repo.folder,
    workingFolder: repo.folder,
    base,
    candidate,
    environment: winEnv(),
    deadline: Date.now() + 60_000,
  });

  // Phase 1 never transfers the 1.25 MiB blob.
  assert.ok(metaBytes < 8192, `metadata stdout too large: ${metaBytes}`);
  assert.equal(meta.diffSha256, referenceRead(repo.folder, base, candidate).diffSha256);
  assert.equal(meta.diff.length, 2);

  // Phase 2 checks blob size before allocating: huge.bin is streaming-hashed and never transferred.
  const smallEntry = meta.candidate.find(
    (entry) => Buffer.from(entry.rawPath).toString('utf8') === 'src/small.ts',
  )!;
  const hugeEntry = meta.base.find(
    (entry) => Buffer.from(entry.rawPath).toString('utf8') === 'assets/huge.bin',
  )!;
  let blobStdoutBytes = 0;
  const batch = await readGitBlobs({
    execution: directExecution((n) => {
      blobStdoutBytes = n;
    }),
    node: process.execPath,
    git: gitPath(),
    repository: repo.folder,
    workingFolder: repo.folder,
    // Duplicate IDs are deduplicated cleanly.
    ids: [smallEntry.id, hugeEntry.id, smallEntry.id],
    maxTotalBytes: Buffer.byteLength('export const x = 2;\n'),
    environment: winEnv(),
    deadline: Date.now() + 60_000,
    maxBlobBytes: MAX_BLOB_BYTES,
  });

  assert.ok(blobStdoutBytes < 4096, `huge blob leaked into stdout: ${blobStdoutBytes}`);
  assert.equal(batch.loaded.size, 1);
  assert.equal(
    Buffer.from((await batch.objects.read(smallEntry.id)).bytes).toString('utf8'),
    'export const x = 2;\n',
  );
  assert.equal(batch.oversized.get(hugeEntry.id), bigBuf.length);
  await assert.rejects(() => batch.objects.read(hugeEntry.id), /not an object/u);

  // Exactly the same payload no longer fits one byte below its size.
  await assert.rejects(
    readGitBlobs({
      execution: directExecution(),
      node: process.execPath,
      git: gitPath(),
      repository: repo.folder,
      workingFolder: repo.folder,
      ids: [smallEntry.id],
      environment: winEnv(),
      deadline: Date.now() + 60_000,
      maxTotalBytes: Buffer.byteLength('export const x = 2;\n') - 1,
    }),
    (error: unknown) =>
      error instanceof GitReadFailure &&
      error.state === 'exit' &&
      /transfer over size limit/u.test(error.line),
  );

  // Passing a non-commit blob OID to readGitMetadata fails closed.
  await assert.rejects(
    readGitMetadata({
      execution: directExecution(),
      node: process.execPath,
      git: gitPath(),
      repository: repo.folder,
      workingFolder: repo.folder,
      base: smallEntry.id,
      candidate,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    }),
    (error: unknown) => error instanceof GitReadFailure && error.state === 'exit',
  );
});

test('two-phase reader handles a 55,000-file repository well under the 32 MiB stdout cap', async (t) => {
  const repo = makeRepo(t, 'sha1');
  // Build 55,000 tracked files + excluded .env + 2 MiB blob in <2s via git fast-import.
  const lines: string[] = [
    'blob',
    'mark :1',
    'data 12',
    'const x = 1;',
    'blob',
    'mark :2',
    `data ${2 * 1024 * 1024}`,
    'a'.repeat(2 * 1024 * 1024),
    'commit refs/heads/main',
    'mark :3',
    'committer Example <author@example.invalid> 1700000000 +0000',
    'data 4',
    'base',
    'M 100644 :1 .env',
    'M 100644 :2 assets/large.bin',
  ];
  for (let i = 0; i < 55_000; i += 1) {
    const dir = String(Math.floor(i / 500)).padStart(3, '0');
    lines.push(`M 100644 :1 pkg/m${dir}/f${i}.ts`);
  }
  lines.push(
    'blob',
    'mark :4',
    'data 12',
    'const x = 2;',
    'commit refs/heads/main',
    'mark :5',
    'committer Example <author@example.invalid> 1700000001 +0000',
    'data 9',
    'candidate',
    'from :3',
    'M 100644 :4 pkg/m000/f0.ts',
    'done',
    '',
  );
  repo.git(['fast-import', '--quiet'], lines.join('\n'));
  const base = repo.git(['rev-parse', 'HEAD~1']);
  const candidate = repo.git(['rev-parse', 'HEAD']);

  let metaStdoutBytes = 0;
  const meta = await readGitMetadata({
    execution: directExecution((n) => {
      metaStdoutBytes = n;
    }),
    node: process.execPath,
    git: gitPath(),
    repository: repo.folder,
    workingFolder: repo.folder,
    base,
    candidate,
    environment: winEnv(),
    deadline: Date.now() + 120_000,
  });

  assert.equal(meta.base.filter((e) => e.mode !== '040000').length, 55_002);
  assert.equal(meta.candidate.filter((e) => e.mode !== '040000').length, 55_002);
  assert.equal(meta.diff.length, 1);
  // Well below supervisor's 32 MiB stdout limit!
  assert.ok(
    metaStdoutBytes < 4 * 1024 * 1024,
    `55k-file metadata payload exceeded 4 MiB: ${metaStdoutBytes}`,
  );

  // Phase 2 loads ONLY the changed blob (both sides) in <4 KiB stdout.
  const change = meta.diff[0]!;
  let blobStdoutBytes = 0;
  const batch = await readGitBlobs({
    execution: directExecution((n) => {
      blobStdoutBytes = n;
    }),
    node: process.execPath,
    git: gitPath(),
    repository: repo.folder,
    workingFolder: repo.folder,
    ids: [change.baseId!, change.candidateId!],
    environment: winEnv(),
    deadline: Date.now() + 60_000,
  });
  assert.ok(blobStdoutBytes < 4096, `selective blob stdout too large: ${blobStdoutBytes}`);
  assert.equal(
    Buffer.from((await batch.objects.read(change.baseId!)).bytes).toString('utf8'),
    'const x = 1;',
  );
  assert.equal(
    Buffer.from((await batch.objects.read(change.candidateId!)).bytes).toString('utf8'),
    'const x = 2;',
  );
});

test('Git metadata accepts split records and refuses a partial tree or raw delta', async (t) => {
  const repo = makeRepo(t);
  repo.write('café.txt', 'first\r\nlast');
  const base = repo.commit('base');
  repo.write('café.txt', 'second\r\nlast');
  let candidate = repo.commit('change');
  repo.write('café.txt', 'uncommitted');
  const preload = join(repo.folder, 'chunks.cjs');
  const read = (fault: string) => {
    // Keep Git's real output and exit status. Split even the two-byte character in the path.
    writeFileSync(
      preload,
      `const cp = require('node:child_process');
const { Transform } = require('node:stream');
const spawn = cp.spawn;
const fault = ${JSON.stringify(fault)};
cp.spawn = (file, args, options) => {
  const child = spawn(file, args, options);
  if (!args.includes('-z') && !args.includes('cat-file')) return child;
  const chunks = [];
  child.stdout = child.stdout.pipe(new Transform({
    transform(chunk, _, done) { chunks.push(chunk); done(); },
    flush(done) {
      let data = Buffer.concat(chunks);
      if (args.includes('ls-tree') && (fault === 'exact' || fault === 'over')) {
        // Account for both streams using a repeated chunk, without allocating a GiB.
        let left = 2 ** 30 - data.length + Number(fault === 'over');
        const block = Buffer.alloc(65536, 32);
        while (left > 0) {
          child.stderr.emit('data', block.subarray(0, left));
          left -= block.length;
        }
      }
      if (args.includes('cat-file') && fault === 'size') data = data.subarray(0, -1);
      if (args.includes('ls-tree') && fault === 'bad-size')
        data = Buffer.from(data.toString('latin1').replace(/\\d+\\t/u, 'BAD\\t'), 'latin1');
      if (args.includes('--raw') && fault === 'missing-deletion')
        data = Buffer.from(data.toString('latin1').replace(/:[^\\0]+ D\\0[^\\0]+\\0/u, ''), 'latin1');
      if (args.includes('--raw') && fault === 'missing-change') data = Buffer.alloc(0);
      if (args.includes('ls-tree') && fault === 'tree') data = data.subarray(0, -1);
      if (args.includes('--raw') && fault === 'path') data = data.subarray(0, data.indexOf(0) + 1);
      if (args.includes('--raw') && fault === 'delta') data = data.subarray(0, -1);
      for (const b of data) this.push(Buffer.from([b]));
      done();
    }
  }));
  return child;
};`,
    );
    return readGitMetadata({
      execution: (command) =>
        directExecution()({ ...command, args: ['-r', preload, ...command.args] }),
      git: gitPath(),
      node: process.execPath,
      repository: repo.folder,
      workingFolder: repo.folder,
      base,
      candidate,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    });
  };
  const full = await read('none');
  assert.deepEqual(
    full.diff.map((entry) => Buffer.from(entry.rawPath).toString()),
    ['café.txt'],
  );
  assert.equal(full.diffSha256, referenceRead(repo.folder, base, candidate).diffSha256);
  assert.deepEqual(await read('exact'), full);
  for (const fault of ['tree', 'delta', 'path', 'size', 'over', 'missing-change', 'bad-size'])
    await assert.rejects(read(fault), GitReadFailure, fault);

  unlinkSync(preload);
  unlinkSync(join(repo.folder, 'café.txt'));
  repo.write('café.txt/file', 'child');
  candidate = repo.commit('Replace a file with a directory');
  assert.deepEqual((await read('none')).diff.map(({ status }) => status).sort(), ['A', 'D']);
  await assert.rejects(read('missing-deletion'), GitReadFailure);
});

test('raw metadata keeps added, moved and deleted gitlinks despite submodule ignore settings', async (t) => {
  const repo = makeRepo(t);
  repo.write('.gitmodules', '[submodule "dep"]\n\tpath = dep\n\turl = ../dep\n\tignore = all\n');
  const start = repo.commit('start');
  const save = (name: string) => repo.git(['commit-tree', repo.git(['write-tree']), '-m', name]);
  repo.git(['update-index', '--add', '--cacheinfo', `160000,${start},dep`]);
  const added = save('add');
  repo.git(['update-index', '--cacheinfo', `160000,${added},dep`]);
  const moved = save('move');
  const same = save('same tree');
  repo.git(['update-index', '--force-remove', 'dep']);
  repo.git(['update-index', '--add', '--cacheinfo', `160000,${added},other`]);
  const relocated = save('relocate');
  for (const [base, candidate, status, id] of [
    [start, added, 'A', start],
    [moved, same, null, added],
    [added, moved, 'M', added],
    [moved, start, 'D', null],
    [moved, relocated, 'relocated', added],
  ] as const) {
    const meta = await readGitMetadata({
      execution: directExecution(),
      node: process.execPath,
      git: gitPath(),
      repository: repo.folder,
      workingFolder: repo.folder,
      base,
      candidate,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    });
    assert.deepEqual(
      meta.diff.map((d) => [Buffer.from(d.rawPath).toString(), d.status, d.candidateId]),
      status === null
        ? []
        : status === 'relocated'
          ? [
              ['dep', 'D', null],
              ['other', 'A', added],
            ]
          : [['dep', status, id]],
    );
    assert.equal(meta.candidate.find((e) => e.mode === '160000')?.id ?? null, id);
    assert.equal(meta.diffSha256, referenceRead(repo.folder, base, candidate).diffSha256);
  }
});

test('two-phase reconstruction matches independent ls-tree across SHA-256, mode flips, type changes, dir/file swaps, 0-byte files, candidate size transitions, sandwiched oversized blobs, baseOnly and empty batches', async (t) => {
  for (const format of ['sha1', 'sha256'] as const) {
    const repo = makeRepo(t, format);
    const overBuf = Buffer.alloc(MAX_BLOB_BYTES + 1, 0x62);
    const exactBuf = Buffer.alloc(MAX_BLOB_BYTES, 0x63);
    repo.write('empty.txt', '');
    repo.write('mode.sh', '#!/bin/sh\necho hi\n');
    repo.write('swap/item', 'was file\n');
    repo.write('dirswap/a.txt', 'child a\n');
    repo.write('dirswap/b.txt', 'child b\n');
    repo.write('rename-me.txt', 'identical content\n');
    repo.write('grows.bin', 'tiny');
    repo.write('shrinks.bin', overBuf);
    repo.write('exact.bin', exactBuf);
    repo.write('dir with space/café.txt', 'utf8\n');
    repo.write('binary.dat', Buffer.from([0, 1, 2]));
    repo.write('lines.txt', 'first\r\nsecond');
    repo.write('typed-link', 'ordinary');
    const base = repo.commit('base');

    // Candidate exercises: empty file added, mode flip, file->dir, dir->file, identical rename (D+A),
    // size transitions across MAX_BLOB_BYTES, and symlink typechange (T) via update-index.
    repo.write('added-empty.txt', '');
    unlinkSync(join(repo.folder, 'swap/item'));
    repo.write('swap/item/one.ts', '1\n');
    repo.write('swap/item/two.ts', '2\n');
    rmSync(join(repo.folder, 'dirswap'), { recursive: true, force: true });
    repo.write('dirswap', 'now a file\n');
    unlinkSync(join(repo.folder, 'rename-me.txt'));
    repo.write('renamed.txt', 'identical content\n');
    repo.write('grows.bin', overBuf);
    repo.write('added-over.bin', overBuf);
    repo.write('shrinks.bin', 'small now');
    repo.write('binary.dat', Buffer.from([0, 1, 3]));
    repo.write('lines.txt', 'first\r\nlast');
    repo.git(['add', '-A']);
    repo.git(['update-index', '--chmod=+x', 'mode.sh']);
    const linkBlob = repo.git(['hash-object', '-w', '--stdin'], 'empty.txt');
    repo.git(['update-index', '--add', '--cacheinfo', `120000,${linkBlob},typed-link`]);
    const candidate = repo.git([
      'commit-tree',
      repo.git(['write-tree']),
      '-p',
      base,
      '-m',
      'candidate',
    ]);
    const expectedDiff = referenceRead(repo.folder, base, candidate).diffSha256;
    repo.write('lines.txt', 'different working copy');
    repo.git(['replace', candidate, base]);

    const meta = await readGitMetadata({
      execution: directExecution(),
      node: process.execPath,
      git: gitPath(),
      repository: repo.folder,
      workingFolder: repo.folder,
      base,
      candidate,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    });

    assert.equal(meta.diffSha256, expectedDiff);
    assert.ok(meta.diff.some((entry) => entry.status === 'T' && entry.candidateMode === '120000'));
    assert.ok(
      meta.diff.some((entry) => entry.baseMode === '100644' && entry.candidateMode === '100755'),
    );
    // Independent ground-truth ls-tree -r -t -l -z on candidate.
    const truthRaw = spawnSync(
      gitPath(),
      [
        '-C',
        repo.folder,
        '--no-replace-objects',
        'ls-tree',
        '-r',
        '-t',
        '-l',
        '-z',
        '--full-tree',
        candidate,
      ],
      { env: cleanGitEnv(), maxBuffer: 1 << 26, windowsHide: true },
    ).stdout;
    const truth = truthRaw
      .toString('latin1')
      .split('\0')
      .filter(Boolean)
      .map((rec) => {
        const tab = rec.indexOf('\t');
        const [mode, type, id, size] = rec.slice(0, tab).trim().split(/\s+/u);
        return `${rec.slice(tab + 1)}|${mode}|${id}|${type === 'blob' ? Number(size) : 'null'}`;
      })
      .sort();
    const reconstructed = meta.candidate
      .map(
        (e) =>
          `${Buffer.from(e.rawPath).toString('latin1')}|${e.mode}|${e.id}|${e.bytes === null ? 'null' : e.bytes}`,
      )
      .sort();
    assert.deepEqual(reconstructed, truth, `${format}: reconstructed candidate matches ls-tree`);

    // Sandwiched oversized blob [normalA, oversized, normalB] + 0-byte blob in one batch.
    const emptyId = meta.candidate.find(
      (e) => Buffer.from(e.rawPath).toString('utf8') === 'empty.txt',
    )!.id;
    const shrinksId = meta.candidate.find(
      (e) => Buffer.from(e.rawPath).toString('utf8') === 'shrinks.bin',
    )!.id;
    const growsId = meta.candidate.find(
      (e) => Buffer.from(e.rawPath).toString('utf8') === 'grows.bin',
    )!.id;
    const exactId = meta.candidate.find(
      (e) => Buffer.from(e.rawPath).toString('utf8') === 'exact.bin',
    )!.id;
    const batch = await readGitBlobs({
      execution: directExecution(),
      node: process.execPath,
      git: gitPath(),
      repository: repo.folder,
      workingFolder: repo.folder,
      ids: [emptyId, growsId, shrinksId, exactId],
      environment: winEnv(),
      deadline: Date.now() + 60_000,
      maxBlobBytes: MAX_BLOB_BYTES,
    });
    assert.equal((await batch.objects.read(emptyId)).bytes.length, 0);
    assert.equal(
      Buffer.from((await batch.objects.read(shrinksId)).bytes).toString('utf8'),
      'small now',
    );
    assert.equal((await batch.objects.read(exactId)).bytes.length, MAX_BLOB_BYTES);
    assert.equal(batch.oversized.get(growsId), MAX_BLOB_BYTES + 1);

    // baseOnly: true reads only base with empty candidate & diff.
    const baseOnlyMeta = await readGitMetadata({
      execution: directExecution(),
      node: process.execPath,
      git: gitPath(),
      repository: repo.folder,
      workingFolder: repo.folder,
      base,
      candidate: base,
      baseOnly: true,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    });
    assert.equal(baseOnlyMeta.base.length, meta.base.length);
    assert.deepEqual(baseOnlyMeta.candidate, []);
    assert.deepEqual(baseOnlyMeta.diff, []);
    assert.equal(baseOnlyMeta.diffSha256, createHash('sha256').digest('hex'));

    // Wrong object type (commit OID passed to readGitBlobs) fails closed.
    await assert.rejects(
      readGitBlobs({
        execution: directExecution(),
        node: process.execPath,
        git: gitPath(),
        repository: repo.folder,
        workingFolder: repo.folder,
        ids: [candidate],
        environment: winEnv(),
        deadline: Date.now() + 60_000,
      }),
      (error: unknown) =>
        error instanceof GitReadFailure &&
        error.state === 'exit' &&
        /expected blob object/u.test(error.line),
    );
  }

  // Empty OID list spawns zero processes.
  let calls = 0;
  const emptyBatch = await readGitBlobs({
    execution: async () => {
      calls += 1;
      throw new Error('must not execute');
    },
    node: process.execPath,
    git: gitPath(),
    repository: tmpdir(),
    workingFolder: tmpdir(),
    ids: [],
    environment: winEnv(),
    deadline: Date.now() + 60_000,
  });
  assert.equal(calls, 0);
  assert.equal(emptyBatch.loaded.size, 0);
  assert.equal(emptyBatch.oversized.size, 0);

  // Flag-like OID injection fails closed before running Git.
  await assert.rejects(
    readGitMetadata({
      execution: async () => {
        throw new Error('must not execute');
      },
      node: process.execPath,
      git: gitPath(),
      repository: tmpdir(),
      workingFolder: tmpdir(),
      base: '--all',
      candidate: 'a'.repeat(40),
      environment: winEnv(),
      deadline: Date.now() + 60_000,
    }),
    (error: unknown) => error instanceof GitReadFailure && error.state === 'exit',
  );
});

test('readGitBlobs fails closed on forged normal and oversized blob hashes and malformed batch streams', async (t) => {
  // Preload script stubs child_process.spawn inside the worker so crafted cat-file --batch bytes
  // are delivered in adversarial 7-byte chunks across Windows and POSIX without shell shims.
  const dir = mkdtempSync(join(tmpdir(), 'temrax-hostile-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payloadFile = join(dir, 'batch-output.bin');
  const preloadJs = join(dir, 'stub-spawn.cjs');
  writeFileSync(
    preloadJs,
    `const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
cp.spawn = () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const data = fs.readFileSync(${JSON.stringify(payloadFile)});
  let offset = 0;
  function pump() {
    if (offset >= data.length) {
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0));
      return;
    }
    child.stdout.write(data.subarray(offset, offset + 7));
    offset += 7;
    setImmediate(pump);
  }
  setImmediate(pump);
  return child;
};
`,
  );
  const hostileExecution: Execution = async (command) => {
    const result = spawnSync(command.executable, ['-r', preloadJs, ...command.args], {
      cwd: command.cwd,
      env: { ...command.env },
      input: command.input ?? '',
      encoding: 'utf8',
      maxBuffer: 1 << 26,
      windowsHide: true,
    });
    return {
      started: result.error === undefined,
      code: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      aborted: false,
      expired: false,
      confirmedEnd: true,
    };
  };

  const realBlob = Buffer.from('hello world\n');
  const realId = createHash('sha1')
    .update(`blob ${realBlob.length}\0`)
    .update(realBlob)
    .digest('hex');

  const bigReal = Buffer.alloc(4096, 0x78); // oversized when maxBlobBytes = 1024
  const bigId = createHash('sha1').update(`blob ${bigReal.length}\0`).update(bigReal).digest('hex');
  const bigTampered = Buffer.from(bigReal);
  bigTampered[bigTampered.length - 1] = (bigTampered.at(-1) ?? 0) ^ 1; // 1-bit flip in the final byte!

  const runWith = (bytes: Buffer, ids: string[], maxBlobBytes = 1024) => {
    writeFileSync(payloadFile, bytes);
    return readGitBlobs({
      execution: hostileExecution,
      node: process.execPath,
      git: gitPath(),
      repository: dir,
      workingFolder: dir,
      ids,
      environment: winEnv(),
      deadline: Date.now() + 60_000,
      maxBlobBytes,
    });
  };

  // Control: untampered small + untampered oversized succeeds even under 7-byte chunk splitting!
  const goodStream = Buffer.concat([
    Buffer.from(`${realId} blob ${realBlob.length}\n`),
    realBlob,
    Buffer.from('\n'),
    Buffer.from(`${bigId} blob ${bigReal.length}\n`),
    bigReal,
    Buffer.from('\n'),
  ]);
  const ok = await runWith(goodStream, [realId, bigId], 1024);
  assert.equal(
    Buffer.from((await ok.objects.read(realId)).bytes).toString('utf8'),
    'hello world\n',
  );
  assert.equal(ok.oversized.get(bigId), bigReal.length);

  await assert.rejects(
    runWith(Buffer.concat([goodStream, Buffer.from('x')]), [realId, bigId], 1024),
    GitReadFailure,
  );

  const emptyId = createHash('sha1').update('blob 0\0').digest('hex');
  const emptyStream = (size: string) =>
    runWith(Buffer.from(emptyId + ' blob ' + size + '\n\n'), [emptyId]);
  assert.equal((await emptyStream('0')).loaded.get(emptyId)?.bytes.length, 0);
  await assert.rejects(emptyStream(''), GitReadFailure);

  // 1. Forged normal blob (1-bit flip) -> fails closed.
  const badSmall = Buffer.from(realBlob);
  badSmall[0] = (badSmall[0] ?? 0) ^ 1;
  await assert.rejects(
    runWith(
      Buffer.concat([
        Buffer.from(`${realId} blob ${badSmall.length}\n`),
        badSmall,
        Buffer.from('\n'),
      ]),
      [realId],
    ),
    GitReadFailure,
  );

  // 2. Forged oversized blob (1-bit flip in final byte) -> fails closed!
  await assert.rejects(
    runWith(
      Buffer.concat([
        Buffer.from(`${bigId} blob ${bigTampered.length}\n`),
        bigTampered,
        Buffer.from('\n'),
      ]),
      [bigId],
      1024,
    ),
    (error: unknown) =>
      error instanceof GitReadFailure &&
      error.state === 'exit' &&
      /object hash mismatch/u.test(error.line),
  );

  // 3. Missing object, premature EOF, wrong trailer byte -> all fail closed.
  for (const hostile of [
    Buffer.from(`${realId} missing\n`),
    Buffer.from(`${realId} blob ${realBlob.length}\nhello`), // truncated payload
    Buffer.concat([Buffer.from(`${realId} blob ${realBlob.length}\n`), realBlob]), // missing trailing LF
    Buffer.concat([Buffer.from(`${realId} blob ${realBlob.length}\n`), realBlob, Buffer.from('X')]), // bad trailer
  ]) {
    await assert.rejects(runWith(hostile, [realId]), GitReadFailure);
  }
});

test('the reader inside a test process answers and ends as the started program does', async (t) => {
  const repo = makeRepo(t);
  repo.write('a.txt', 'one\n');
  const base = repo.commit('base');
  repo.write('a.txt', 'two\n');
  const candidate = repo.commit('candidate');
  const input = {
    node: process.execPath,
    git: gitPath(),
    repository: repo.folder,
    workingFolder: repo.folder,
    environment: winEnv(),
    deadline: Date.now() + 60_000,
  };
  const { spawn } = childProcess;
  let gitStarts = 0;
  childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
    gitStarts += 1;
    return spawn(...args);
  }) as typeof spawn;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  const both: Execution = async (command) => {
    const answer = await plainExecution(command);
    assert.deepEqual(answer, await directExecution()(command));
    return answer;
  };
  const metadata = (from: string) =>
    readGitMetadata({ ...input, execution: both, base: from, candidate });
  const blobs = (id: string) => readGitBlobs({ ...input, execution: both, ids: [id] });

  const [change] = (await metadata(base)).diff;
  const { loaded } = await blobs(change!.candidateId!);
  assert.equal(Buffer.from(loaded.get(change!.candidateId!)!.bytes).toString('utf8'), 'two\n');

  // The first Git program finds the fault. No other one starts behind the answer, and a late error
  // of the reader would fail this test.
  const missing = '1'.repeat(40);
  for (const [read, line] of [
    [metadata, /bad object/u],
    [blobs, /object missing/u],
  ] as const) {
    gitStarts = 0;
    await assert.rejects(
      read(missing),
      (error: unknown) => error instanceof GitReadFailure && line.test(error.line),
    );
    await nextTurn();
    assert.equal(gitStarts, 1);
  }
});
