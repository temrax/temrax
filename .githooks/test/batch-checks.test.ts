// V1.255a: batched hook checks keep Git process starts constant across small and large staged
// sets, branch histories, and record stores while preserving every refusal.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import {
  checkHistory,
  checkPush,
  checkStagedChanges,
  parseBatchedDiffEntries,
} from '../lib/checks.ts';
import { HookBlocked } from '../lib/process.ts';
import type { SearchList } from '../lib/search-list.ts';
import { createSandbox, type Sandbox } from './sandbox.ts';

const CANARY = ['temrax', 'batch', 'canary', 'word'].join('-');
const TEST_AUTHOR = 'temrax-test <1+temrax-test@users.noreply.github.com>';
const BAD_AUTHOR = 'temrax-test <bad@example.invalid>';
const STORE_AUTHOR = 'Temrax verify <verify@temrax.invalid>';
const ZERO_OID = '0'.repeat(40);

const SEARCH_LIST: SearchList = {
  rules: [
    {
      list: 'private list',
      line: 1,
      ruleClass: 'S0',
      kind: 'private',
      pattern: new RegExp(CANARY, 'i'),
    },
  ],
  exceptions: new Set(),
  privatePartActive: true,
};

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function inSandbox<T>(sandbox: Sandbox, fn: () => T): T {
  const prevCwd = process.cwd();
  const prevGlobal = process.env['GIT_CONFIG_GLOBAL'];
  const prevNoSystem = process.env['GIT_CONFIG_NOSYSTEM'];
  process.chdir(sandbox.repository);
  process.env['GIT_CONFIG_GLOBAL'] = path.join(sandbox.root, 'global.gitconfig');
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
  try {
    return fn();
  } finally {
    process.chdir(prevCwd);
    if (prevGlobal === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = prevGlobal;
    if (prevNoSystem === undefined) delete process.env['GIT_CONFIG_NOSYSTEM'];
    else process.env['GIT_CONFIG_NOSYSTEM'] = prevNoSystem;
  }
}

function countGitStarts<T>(fn: () => T): { readonly value: T; readonly gitStarts: number } {
  let gitStarts = 0;
  const original = child.spawnSync;
  child.spawnSync = ((command: string, ...rest: unknown[]) => {
    const exe = path.basename(command).toLowerCase();
    if (exe === 'git' || exe === 'git.exe') gitStarts += 1;
    return (original as (...args: unknown[]) => ReturnType<typeof original>)(command, ...rest);
  }) as typeof child.spawnSync;
  syncBuiltinESMExports();
  try {
    return { value: fn(), gitStarts };
  } finally {
    child.spawnSync = original;
    syncBuiltinESMExports();
  }
}

function fastImport(sandbox: Sandbox, stream: string): void {
  const result = sandbox.git(['fast-import', '--quiet'], { input: stream });
  assert.equal(result.status, 0, `fast-import failed: ${result.stderr}`);
}

function revParse(sandbox: Sandbox, ref: string): string {
  const result = sandbox.git(['rev-parse', '--verify', ref]);
  assert.equal(result.status, 0, `rev-parse ${ref} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function buildBranchHistory(
  sandbox: Sandbox,
  commitCount: number,
  filesPerCommit: number,
  fault?:
    | { readonly kind: 'bad-author'; readonly atCommit: number }
    | { readonly kind: 'file-word'; readonly atCommit: number; readonly atFile: number }
    | { readonly kind: 'message-word'; readonly atCommit: number }
    | { readonly kind: 'merge-word' },
): string {
  const lines: string[] = [];
  const baseTime = 1700000000;
  let mark = 1;
  const rootMark = mark;
  // First commit on main.
  lines.push('commit refs/heads/main');
  lines.push(`mark :${mark}`);
  lines.push(`author ${TEST_AUTHOR} ${baseTime} +0000`);
  lines.push(`committer ${TEST_AUTHOR} ${baseTime} +0000`);
  lines.push('data 4\nroot');
  lines.push('M 100644 inline root.txt');
  lines.push('data 5\nroot\n');
  lines.push('');
  mark += 1;

  for (let c = 1; c <= commitCount; c += 1) {
    const author = fault?.kind === 'bad-author' && fault.atCommit === c ? BAD_AUTHOR : TEST_AUTHOR;
    const msg =
      fault?.kind === 'message-word' && fault.atCommit === c
        ? `commit ${c} ${CANARY}`
        : `commit ${c}`;
    lines.push('commit refs/heads/work');
    lines.push(`mark :${mark}`);
    lines.push(`author ${author} ${baseTime + c} +0000`);
    lines.push(`committer ${author} ${baseTime + c} +0000`);
    lines.push(`data ${Buffer.byteLength(msg)}\n${msg}`);
    lines.push(`from :${c === 1 ? rootMark : mark - 1}`);
    // Include one empty commit on the large run to verify diff-tree empty-commit handling.
    if (!(commitCount > 5 && c === 3)) {
      for (let f = 1; f <= filesPerCommit; f += 1) {
        const body =
          fault?.kind === 'file-word' && fault.atCommit === c && fault.atFile === f
            ? `secret ${CANARY}\n`
            : `commit ${c} file ${f}\n`;
        // Exercise SHA-like paths and paths with spaces inside Git tree objects.
        const name =
          c === 1 && f === 1
            ? 'a'.repeat(40)
            : c === 1 && f === 2
              ? 'dir/file with space.txt'
              : `dir/c${c}-f${f}.txt`;
        lines.push(`M 100644 inline ${name}`);
        lines.push(`data ${Buffer.byteLength(body)}\n${body}`);
      }
    }
    lines.push('');
    mark += 1;
  }

  // Add a side branch and 2-parent merge commit to exercise `-m` diff-tree parsing.
  const mainTipMark = mark - 1;
  const sideMark = mark;
  lines.push('commit refs/heads/side');
  lines.push(`mark :${sideMark}`);
  lines.push(`author ${TEST_AUTHOR} ${baseTime + 500} +0000`);
  lines.push(`committer ${TEST_AUTHOR} ${baseTime + 500} +0000`);
  lines.push('data 4\nside');
  lines.push(`from :${rootMark}`);
  lines.push('M 100644 inline side.txt');
  lines.push('data 5\nside\n');
  lines.push('');
  mark += 1;

  const mergeBody = fault?.kind === 'merge-word' ? `resolved ${CANARY}\n` : 'resolved clean\n';
  lines.push('commit refs/heads/work');
  lines.push(`mark :${mark}`);
  lines.push(`author ${TEST_AUTHOR} ${baseTime + 600} +0000`);
  lines.push(`committer ${TEST_AUTHOR} ${baseTime + 600} +0000`);
  lines.push('data 10\nmerge side');
  lines.push(`from :${mainTipMark}`);
  lines.push(`merge :${sideMark}`);
  lines.push('M 100644 inline merge-res.txt');
  lines.push(`data ${Buffer.byteLength(mergeBody)}\n${mergeBody}`);
  lines.push('');

  fastImport(sandbox, lines.join('\n'));
  return revParse(sandbox, 'refs/heads/work');
}

function buildRecordStore(
  sandbox: Sandbox,
  commitCount: number,
  recordsPerCommit: number,
  fault?: 'bad-digest' | 'subtree' | 'word-in-blob',
): string {
  const lines: string[] = [];
  const baseTime = 1700000000;
  let mark = 1;
  let serial = 0;
  for (let c = 1; c <= commitCount; c += 1) {
    lines.push('commit refs/temrax/verdicts');
    lines.push(`mark :${mark}`);
    lines.push(`author ${STORE_AUTHOR} ${baseTime + c} +0000`);
    lines.push(`committer ${STORE_AUTHOR} ${baseTime + c} +0000`);
    lines.push('data 15\ntemrax verdict\n');
    if (c > 1) lines.push(`from :${mark - 1}`);
    for (let r = 1; r <= recordsPerCommit; r += 1) {
      serial += 1;
      const isLast = c === commitCount && r === recordsPerCommit;
      const content =
        fault === 'word-in-blob' && isLast
          ? `{"note":"${CANARY}","n":${serial}}\n`
          : `{"record":${serial}}\n`;
      const name =
        fault === 'bad-digest' && isLast
          ? sha256('different-content')
          : fault === 'subtree' && isLast
            ? `nested/${sha256(content)}`
            : sha256(content);
      lines.push(`M 100644 inline ${name}`);
      lines.push(`data ${Buffer.byteLength(content)}\n${content}`);
    }
    lines.push('');
    mark += 1;
  }
  fastImport(sandbox, lines.join('\n'));
  return revParse(sandbox, 'refs/temrax/verdicts');
}

test('checkStagedChanges keeps equal Git starts for 1 vs 30 staged files and catches a late hit', (t) => {
  const runCase = (fileCount: number, plantAt?: number) => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    for (let i = 1; i <= fileCount; i += 1) {
      sandbox.write(`f-${i}.txt`, i === plantAt ? `hit ${CANARY}\n` : `clean ${i}\n`);
    }
    assert.equal(sandbox.git(['add', '.']).status, 0);
    return inSandbox(sandbox, () => countGitStarts(() => checkStagedChanges(SEARCH_LIST)));
  };

  const small = runCase(1);
  const large = runCase(30);
  assert.deepEqual(small.value, []);
  assert.deepEqual(large.value, []);
  assert.equal(small.gitStarts, large.gitStarts);

  const refused = runCase(30, 29);
  assert.ok(refused.value.some((f) => f.place === 'file' && f.name === 'f-29.txt'));
});

test('checkHistory keeps equal Git starts for small vs large commit ranges and catches every fault', (t) => {
  const runCase = (
    commits: number,
    filesPerCommit: number,
    fault?: Parameters<typeof buildBranchHistory>[3],
  ) => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const tip = buildBranchHistory(sandbox, commits, filesPerCommit, fault);
    return inSandbox(sandbox, () => countGitStarts(() => checkHistory(SEARCH_LIST, [tip])));
  };

  const small = runCase(1, 1);
  const large = runCase(25, 2);
  assert.deepEqual(small.value, []);
  assert.deepEqual(large.value, []);
  assert.equal(small.gitStarts, large.gitStarts);

  const badAuthor = runCase(25, 2, { kind: 'bad-author', atCommit: 20 });
  assert.ok(badAuthor.value.some((f) => f.rule === 'rule noreply-address'));

  const fileWord = runCase(25, 2, { kind: 'file-word', atCommit: 23, atFile: 2 });
  assert.ok(fileWord.value.some((f) => f.name === 'dir/c23-f2.txt'));

  const msgWord = runCase(25, 2, { kind: 'message-word', atCommit: 15 });
  assert.ok(msgWord.value.some((f) => f.place.startsWith('message of ')));

  const mergeWord = runCase(25, 2, { kind: 'merge-word' });
  assert.ok(mergeWord.value.some((f) => f.name === 'merge-res.txt'));
});

test('checkPush on record refs keeps equal Git starts for 1 vs 40 store blobs and catches faults', (t) => {
  const runCase = (
    commits: number,
    recordsPerCommit: number,
    fault?: Parameters<typeof buildRecordStore>[3],
  ) => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const tip = buildRecordStore(sandbox, commits, recordsPerCommit, fault);
    const update = `refs/temrax/verdicts ${tip} refs/temrax/verdicts ${ZERO_OID}\n`;
    return inSandbox(sandbox, () =>
      countGitStarts(() => checkPush(SEARCH_LIST, sandbox.repository, update)),
    );
  };

  const small = runCase(1, 1);
  const large = runCase(10, 4);
  assert.deepEqual(small.value, []);
  assert.deepEqual(large.value, []);
  assert.equal(small.gitStarts, large.gitStarts);

  const badDigest = runCase(10, 4, 'bad-digest');
  assert.ok(badDigest.value.some((f) => f.rule === 'rule record-commit-form'));

  const subtree = runCase(10, 4, 'subtree');
  assert.ok(subtree.value.some((f) => f.rule === 'rule record-commit-form'));

  const wordInBlob = runCase(10, 4, 'word-in-blob');
  assert.ok(wordInBlob.value.some((f) => f.list === 'private list'));
});

test('parseBatchedDiffEntries blocks missing status field, bad header, unknown commit, or truncated pairs', () => {
  const commit = 'a'.repeat(40);
  const blob = 'b'.repeat(40);
  const valid = `${commit}\0:000000 100644 ${ZERO_OID} ${blob} A\0file.txt\0`;
  assert.deepEqual(parseBatchedDiffEntries([commit], valid).get(commit), [
    { path: 'file.txt', mode: '100644', objectId: blob },
  ]);
  // Missing status field must fail closed.
  assert.throws(
    () =>
      parseBatchedDiffEntries(
        [commit],
        `${commit}\0:000000 100644 ${ZERO_OID} ${blob}\0file.txt\0`,
      ),
    HookBlocked,
  );
  // Unknown commit header, extra field, or truncated NUL pair must fail closed.
  assert.throws(
    () =>
      parseBatchedDiffEntries(
        [commit],
        `${'c'.repeat(40)}\0:000000 100644 ${ZERO_OID} ${blob} A\0file.txt\0`,
      ),
    HookBlocked,
  );
  assert.throws(
    () => parseBatchedDiffEntries([commit], `${commit}\0:000000 100644 ${ZERO_OID} ${blob} A\0`),
    HookBlocked,
  );
});
