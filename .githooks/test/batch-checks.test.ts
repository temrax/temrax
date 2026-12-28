// V1.255a: batched hook checks keep Git process starts constant across small and large staged
// sets, branch histories, and record stores while preserving every refusal.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import {
  DIFF_TREE_SENTINEL,
  checkHistory,
  checkPush,
  checkStagedChanges,
  parseBatchedDiffEntries,
  parseCatFileBatch,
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

test('parseBatchedDiffEntries blocks truncation, missing commits, out-of-order commits, and bad headers', () => {
  const commitA = 'a'.repeat(40);
  const commitB = 'd'.repeat(40);
  const blob = 'b'.repeat(40);
  const end = `${DIFF_TREE_SENTINEL}\n`;
  const entryA = `:000000 100644 ${ZERO_OID} ${blob} A\0file-a.txt\0`;
  const entryB = `:000000 100644 ${ZERO_OID} ${blob} A\0file-b.txt\0`;
  const valid = `${commitA}\0${entryA}${commitB}\0${entryB}${end}`;
  const parsed = parseBatchedDiffEntries([commitA, commitB], valid);
  assert.deepEqual(parsed.get(commitA), [{ path: 'file-a.txt', mode: '100644', objectId: blob }]);
  assert.deepEqual(parsed.get(commitB), [{ path: 'file-b.txt', mode: '100644', objectId: blob }]);
  // Empty commit still emits its commit header with --always, followed by the completion sentinel.
  const emptyB = parseBatchedDiffEntries(
    [commitA, commitB],
    `${commitA}\0${entryA}${commitB}\0${end}`,
  );
  assert.deepEqual(emptyB.get(commitB), []);
  // Truncation at complete entry/commit boundaries must fail closed.
  assert.throws(
    () => parseBatchedDiffEntries([commitA, commitB], `${commitA}\0${entryA}`),
    HookBlocked,
  );
  assert.throws(
    () => parseBatchedDiffEntries([commitA, commitB], `${commitA}\0${entryA}${end}`),
    HookBlocked,
  );
  assert.throws(
    () => parseBatchedDiffEntries([commitA, commitB], `${commitA}\0${entryA}${commitB}\0`),
    HookBlocked,
  );
  assert.throws(
    () => parseBatchedDiffEntries([commitA, commitB], `${commitA}\0${entryA}${commitB}\0${entryB}`),
    HookBlocked,
  );
  // Out-of-order commits, missing status field, unknown commit, or truncated NUL pair must fail closed.
  assert.throws(
    () => parseBatchedDiffEntries([commitA, commitB], `${commitB}\0${commitA}\0${end}`),
    HookBlocked,
  );
  assert.throws(
    () =>
      parseBatchedDiffEntries(
        [commitA],
        `${commitA}\0:000000 100644 ${ZERO_OID} ${blob}\0file.txt\0${end}`,
      ),
    HookBlocked,
  );
  assert.throws(
    () =>
      parseBatchedDiffEntries(
        [commitA],
        `${'c'.repeat(40)}\0:000000 100644 ${ZERO_OID} ${blob} A\0file.txt\0${end}`,
      ),
    HookBlocked,
  );
  assert.throws(
    () =>
      parseBatchedDiffEntries(
        [commitA],
        `${commitA}\0:000000 100644 ${ZERO_OID} ${blob} A\0${end}`,
      ),
    HookBlocked,
  );
});

test('parseCatFileBatch rejects empty, negative, leading-zero, and malformed size headers', () => {
  const oid = 'a'.repeat(40);
  const valid = parseCatFileBatch([oid], Buffer.from(`${oid} blob 5\nhello\n`, 'utf8'));
  assert.equal(valid.get(oid)?.type, 'blob');
  assert.equal(valid.get(oid)?.body.toString('utf8'), 'hello');
  const zero = parseCatFileBatch([oid], Buffer.from(`${oid} blob 0\n\n`, 'utf8'));
  assert.equal(zero.get(oid)?.body.length, 0);
  for (const malformed of [
    `${oid} blob \n\n`,
    `${oid} blob -1\n\n`,
    `${oid} blob +1\na\n`,
    `${oid} blob 01\na\n`,
    `${oid} blob 1e1\n0123456789\n`,
    `${oid} blob 5\r\nhello\n`,
    `${oid} missing\n`,
    `${oid} blob 5\nhello`,
    `${oid} blob 5\nhello\nextra`,
    `${'b'.repeat(40)} blob 0\n\n`,
  ]) {
    assert.throws(
      () => parseCatFileBatch([oid], Buffer.from(malformed, 'utf8')),
      HookBlocked,
      JSON.stringify(malformed),
    );
  }
});

test('staged and committed 160000 gitlinks pass without blob reads while blocked paths still refuse', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const foreignCommit = '9'.repeat(40);
  // Clean staged gitlink passes without trying to read the gitlink OID as a blob.
  assert.equal(
    sandbox.git(['update-index', '--add', '--cacheinfo', `160000,${foreignCommit},vendor/sub`])
      .status,
    0,
  );
  const stagedClean = inSandbox(sandbox, () => checkStagedChanges(SEARCH_LIST));
  assert.deepEqual(stagedClean, []);
  assert.equal(sandbox.git(['commit', '-qm', 'Add clean gitlink']).status, 0);
  const withCleanLink = revParse(sandbox, 'HEAD');
  const historyClean = inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [withCleanLink]));
  assert.deepEqual(historyClean, []);
  // A blocked private word in a gitlink path still refuses both staged and in commit history.
  assert.equal(
    sandbox.git([
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${foreignCommit},vendor/${CANARY}-sub`,
    ]).status,
    0,
  );
  const stagedBlocked = inSandbox(sandbox, () => checkStagedChanges(SEARCH_LIST));
  assert.ok(stagedBlocked.some((f) => f.list === 'private list'));
  assert.equal(sandbox.git(['commit', '-qm', 'Add blocked gitlink path']).status, 0);
  const withBlockedLink = revParse(sandbox, 'HEAD');
  const historyBlocked = inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [withBlockedLink]));
  assert.ok(historyBlocked.some((f) => f.list === 'private list'));
});

test('commits with embedded NUL block fail-closed while ISO-8859-1 messages and ambiguous authors still refuse', (t) => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const treeResult = sandbox.git(['mktree'], { input: '' });
  assert.equal(treeResult.status, 0, treeResult.stderr);
  const tree = treeResult.stdout.trim();
  const writeRawCommit = (raw: Buffer | string) => {
    const written = child.spawnSync(
      'git',
      ['hash-object', '-t', 'commit', '--literally', '-w', '--stdin'],
      {
        cwd: sandbox.repository,
        input: raw,
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    assert.equal(written.status, 0, written.stderr);
    return written.stdout.trim();
  };
  const headerBase = `tree ${tree}\nauthor ${TEST_AUTHOR} 1700000100 +0000\ncommitter ${TEST_AUTHOR} 1700000100 +0000\n`;
  // Valid twin passes.
  const cleanCommit = writeRawCommit(`${headerBase}\nclean message\n`);
  assert.deepEqual(
    inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [cleanCommit])),
    [],
  );
  // Embedded NUL in commit message blocks fail-closed before git log could truncate at NUL.
  const nulCommit = writeRawCommit(`${headerBase}\nclean prefix\0${CANARY}\n`);
  assert.throws(
    () => inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [nulCommit])),
    HookBlocked,
  );
  // Ambiguous double-address author still refuses via Git's own %ae identity parsing.
  const ambiguousAuthor = writeRawCommit(
    `tree ${tree}\nauthor X <bad@example.invalid> <1+temrax-test@users.noreply.github.com> 1700000100 +0000\ncommitter ${TEST_AUTHOR} 1700000100 +0000\n\nmessage\n`,
  );
  const authorFindings = inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [ambiguousAuthor]));
  assert.ok(authorFindings.some((f) => f.rule === 'rule noreply-address'));
  // Declared ISO-8859-1 commit encoding is recoded to UTF-8 even under non-UTF-8 i18n.logOutputEncoding.
  assert.equal(sandbox.git(['config', 'i18n.logOutputEncoding', 'ISO-8859-1']).status, 0);
  const latin1List: SearchList = {
    rules: [
      {
        list: 'private list',
        line: 1,
        ruleClass: 'S0',
        kind: 'private',
        pattern: /müller/i,
      },
    ],
    exceptions: new Set(),
    privatePartActive: true,
  };
  const latin1Commit = writeRawCommit(
    Buffer.concat([
      Buffer.from(`${headerBase}encoding ISO-8859-1\n\n`, 'utf8'),
      Buffer.from([0x6d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x0a]),
    ]),
  );
  const latin1Findings = inSandbox(sandbox, () => checkHistory(latin1List, [latin1Commit]));
  assert.ok(
    latin1Findings.some((f) => f.list === 'private list' && f.place.startsWith('message of ')),
  );
  // Unsupported or duplicate commit encodings (e.g. UTF-7 that can decode to NUL) fail closed,
  // and repo i18n.commitEncoding=UTF-7 cannot trigger UTF-7 recoding on headerless commits.
  assert.equal(sandbox.git(['config', 'i18n.commitEncoding', 'UTF-7']).status, 0);
  const headerlessPlusAaaCommit = writeRawCommit(`${headerBase}\nclean prefix+AAA-${CANARY}\n`);
  const headerlessFindings = inSandbox(sandbox, () =>
    checkHistory(SEARCH_LIST, [headerlessPlusAaaCommit]),
  );
  assert.ok(headerlessFindings.some((f) => f.place.startsWith('message of ')));
  const utf7Commit = writeRawCommit(`${headerBase}encoding UTF-7\n\nclean prefix+AAA-${CANARY}\n`);
  assert.throws(
    () => inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [utf7Commit])),
    HookBlocked,
  );
  const dupEncodingCommit = writeRawCommit(
    `${headerBase}encoding UTF-8\nencoding UTF-8\n\nclean\n`,
  );
  assert.throws(
    () => inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [dupEncodingCommit])),
    HookBlocked,
  );
  const upperEncodingCommit = writeRawCommit(`${headerBase}ENCODING ISO-8859-1\n\nclean\n`);
  assert.throws(
    () => inSandbox(sandbox, () => checkHistory(SEARCH_LIST, [upperEncodingCommit])),
    HookBlocked,
  );
});
