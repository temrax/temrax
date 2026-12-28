// V1.255c: batched record-store blob verification keeps Git starts constant across store size
// while preserving every refusal and fail-closed cat-file --batch parsing.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import { checkPush, parseCatFileBatch } from '../lib/checks.ts';
import { HookBlocked } from '../lib/process.ts';
import type { SearchList } from '../lib/search-list.ts';
import { createSandbox, type Sandbox } from './sandbox.ts';

const CANARY = ['temrax', 'store', 'canary', 'word'].join('-');
const STORE_AUTHOR = 'Temrax verify <verify@temrax.invalid>';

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

function buildIncrementalStore(
  sandbox: Sandbox,
  existingRecords: number,
  fault?: 'bad-digest' | 'subtree' | 'word-in-blob',
): { readonly oldTip: string; readonly newTip: string } {
  const lines: string[] = [];
  const baseTime = 1700000000;
  lines.push('commit refs/temrax/verdicts');
  lines.push('mark :1');
  lines.push(`author ${STORE_AUTHOR} ${baseTime + 1} +0000`);
  lines.push(`committer ${STORE_AUTHOR} ${baseTime + 1} +0000`);
  lines.push('data 15\ntemrax verdict\n');
  for (let r = 1; r <= existingRecords; r += 1) {
    const content = `{"record":${r}}\n`;
    lines.push(`M 100644 inline ${sha256(content)}`);
    lines.push(`data ${Buffer.byteLength(content)}\n${content}`);
  }
  lines.push('');
  lines.push('commit refs/temrax/verdicts');
  lines.push('mark :2');
  lines.push(`author ${STORE_AUTHOR} ${baseTime + 2} +0000`);
  lines.push(`committer ${STORE_AUTHOR} ${baseTime + 2} +0000`);
  lines.push('data 15\ntemrax verdict\n');
  lines.push('from :1');
  const added =
    fault === 'word-in-blob'
      ? `{"note":"${CANARY}","record":${existingRecords + 1}}\n`
      : `{"record":${existingRecords + 1}}\n`;
  const name =
    fault === 'bad-digest'
      ? sha256('mismatch')
      : fault === 'subtree'
        ? `nested/${sha256(added)}`
        : sha256(added);
  lines.push(`M 100644 inline ${name}`);
  lines.push(`data ${Buffer.byteLength(added)}\n${added}`);
  lines.push('');
  const imported = sandbox.git(['fast-import', '--quiet'], { input: lines.join('\n') });
  assert.equal(imported.status, 0, imported.stderr);
  const newTip = sandbox.git(['rev-parse', '--verify', 'refs/temrax/verdicts']).stdout.trim();
  const oldTip = sandbox.git(['rev-parse', '--verify', 'refs/temrax/verdicts^']).stdout.trim();
  return { oldTip, newTip };
}

test('pushing one record into a 5 vs 50 record store keeps equal Git starts and catches faults', (t) => {
  const runCase = (existingRecords: number, fault?: 'bad-digest' | 'subtree' | 'word-in-blob') => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const { oldTip, newTip } = buildIncrementalStore(sandbox, existingRecords, fault);
    const update = `refs/temrax/verdicts ${newTip} refs/temrax/verdicts ${oldTip}\n`;
    return inSandbox(sandbox, () =>
      countGitStarts(() => checkPush(SEARCH_LIST, sandbox.repository, update)),
    );
  };

  const small = runCase(5);
  const large = runCase(50);
  assert.deepEqual(small.value, []);
  assert.deepEqual(large.value, []);
  assert.equal(small.gitStarts, large.gitStarts);

  const badDigest = runCase(50, 'bad-digest');
  assert.ok(badDigest.value.some((f) => f.rule === 'rule record-commit-form'));

  const subtree = runCase(50, 'subtree');
  assert.ok(subtree.value.some((f) => f.rule === 'rule record-commit-form'));

  const wordInBlob = runCase(50, 'word-in-blob');
  assert.ok(wordInBlob.value.some((f) => f.list === 'private list'));
});

test('parseCatFileBatch rejects malformed, missing, truncated, and trailing output', () => {
  const oid = 'a'.repeat(40);
  const valid = parseCatFileBatch([oid], Buffer.from(`${oid} blob 5\nhello\n`, 'utf8'));
  assert.equal(valid.get(oid)?.type, 'blob');
  assert.equal(valid.get(oid)?.body.toString('utf8'), 'hello');
  for (const malformed of [
    `${oid} blob \n\n`,
    `${oid} blob -1\n\n`,
    `${oid} blob 01\na\n`,
    `${oid} tree 0\n\n`,
    `${oid} commit 0\n\n`,
    `${oid} missing\n`,
    `${oid} blob 5\nhello`,
    `${oid} blob 5\nhello\nextra`,
    `${'b'.repeat(40)} blob 0\n\n`,
  ]) {
    assert.throws(() => parseCatFileBatch([oid], Buffer.from(malformed, 'utf8')), HookBlocked);
  }
});
