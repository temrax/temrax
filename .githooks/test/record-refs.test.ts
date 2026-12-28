// End-to-end: the pre-push hook on the record refs (`docs/design/published-records.md`). Real
// `git push` from a sandbox repository whose core.hooksPath is this folder; gitleaks must be on
// PATH. Only the five record refs take a push below `refs/temrax/`, never a deletion, only fast
// forward, and their commits only in the store form; every record blob is scanned like any file.
// Each refusal has its twin. Records and texts are invented.
import assert from 'node:assert/strict';
import child from 'node:child_process';
import { createHash } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { checkPush, parseCatFileBatch } from '../lib/checks.ts';
import { HookBlocked } from '../lib/process.ts';
import { RECORD_REFS } from '../lib/record-refs.ts';
import type { SearchList } from '../lib/search-list.ts';
import {
  HOOKS_FOLDER,
  PRIVATE_WORD,
  createSandbox,
  fakeGithubToken,
  writePrivateList,
  type Sandbox,
} from './sandbox.ts';

const VERDICTS = 'refs/temrax/verdicts';
const STORE_ENVIRONMENT = {
  GIT_AUTHOR_NAME: 'Temrax verify',
  GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax verify',
  GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
};

function hookedSandbox(t: TestContext): { sandbox: Sandbox; remote: string } {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  const remote = path.join(sandbox.root, 'remote.git');
  sandbox.git(['init', '-q', '--bare', remote], { cwd: sandbox.root });
  return { sandbox, remote };
}

function output(sandbox: Sandbox, args: readonly string[], input?: string, env = {}): string {
  const result = sandbox.git(args, { input, env: { ...sandbox.env, ...env } });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A tree of record blobs, each named by the SHA-256 of its text, as the stores write it. */
function storeTree(sandbox: Sandbox, texts: readonly string[]): string {
  const entries = texts.map(
    (text) =>
      `100644 blob ${output(sandbox, ['hash-object', '-w', '--stdin'], text)}\t${digest(text)}`,
  );
  return output(sandbox, ['mktree'], entries.length === 0 ? '' : entries.join('\n') + '\n');
}

/** A commit of `tree` on `parents` with `message`, by the stores' identity unless `env` says. */
function storeCommit(
  sandbox: Sandbox,
  tree: string,
  parents: readonly string[],
  message: string,
  env: Readonly<Record<string, string>> = STORE_ENVIRONMENT,
): string {
  return output(
    sandbox,
    ['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', message],
    undefined,
    env,
  );
}

const record = (round: number) =>
  JSON.stringify({ kind: 'verdict', round, verdictLine: 'VERDICT: APPROVE' });

function push(sandbox: Sandbox, remote: string, ...specs: string[]) {
  return sandbox.git(['push', '-q', remote, ...specs]);
}

test('record refs: the five listed refs take a store chain; a ref outside the list is refused', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  assert.deepEqual(
    [...RECORD_REFS.keys()],
    [
      'refs/temrax/approvals',
      'refs/temrax/choices',
      'refs/temrax/contracts',
      'refs/temrax/results',
      'refs/temrax/verdicts',
    ],
  );
  const pushed: string[] = [];
  for (const [ref, message] of RECORD_REFS) {
    const commit = storeCommit(sandbox, storeTree(sandbox, [record(1)]), [], message);
    const result = push(sandbox, remote, `${commit}:${ref}`);
    assert.equal(result.status, 0, `${ref}: ${result.stderr}`);
    pushed.push(ref);
  }
  const verdict = storeCommit(sandbox, storeTree(sandbox, [record(2)]), [], 'temrax verdict');
  for (const ref of [
    'refs/temrax/acceptances',
    'refs/temrax/decisions',
    'refs/temrax/approvals/old',
    'refs/temrax/approval',
    'refs/temrax/reports/7',
    'refs/temrax/verdicts/old',
    'refs/temrax/observation',
  ]) {
    const result = push(sandbox, remote, `${verdict}:${ref}`);
    assert.notEqual(result.status, 0, ref);
    assert.match(result.stderr, /push rule record-ref-unlisted/, ref);
  }
  const listed = output(sandbox, ['for-each-ref', '--format=%(refname)'], undefined, {});
  assert.equal(listed, '');
  const remoteRefs = sandbox.git(['for-each-ref', '--format=%(refname)'], { cwd: remote });
  assert.deepEqual(remoteRefs.stdout.trim().split('\n').sort(), pushed.sort());
});

test('record refs: a deletion and a rewrite are refused; a fast-forward passes', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const first = storeCommit(sandbox, storeTree(sandbox, [record(1)]), [], 'temrax verdict');
  assert.equal(push(sandbox, remote, `${first}:${VERDICTS}`).status, 0);
  // The store grows: a fast-forward.
  const second = storeCommit(
    sandbox,
    storeTree(sandbox, [record(1), record(2)]),
    [first],
    'temrax verdict',
  );
  const grown = push(sandbox, remote, `${second}:${VERDICTS}`);
  assert.equal(grown.status, 0, grown.stderr);
  // A rewrite to an unrelated chain, forced.
  const other = storeCommit(sandbox, storeTree(sandbox, [record(3)]), [], 'temrax verdict');
  const rewritten = push(sandbox, remote, '--force', `${other}:${VERDICTS}`);
  assert.notEqual(rewritten.status, 0);
  assert.match(rewritten.stderr, /push rule non-fast-forward/);
  // A deletion.
  const deleted = push(sandbox, remote, `:${VERDICTS}`);
  assert.notEqual(deleted.status, 0);
  assert.match(deleted.stderr, /push rule record-ref-deletion/);
  const tip = sandbox.git(['rev-parse', VERDICTS], { cwd: remote });
  assert.equal(tip.stdout.trim(), second);
  // Twin: deleting a branch is no record rule's business.
  const branchCommit = storeCommit(sandbox, storeTree(sandbox, []), [], 'Plain', {
    GIT_AUTHOR_NAME: 'temrax-test',
    GIT_AUTHOR_EMAIL: '1+temrax-test@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'temrax-test',
    GIT_COMMITTER_EMAIL: '1+temrax-test@users.noreply.github.com',
  });
  assert.equal(push(sandbox, remote, `${branchCommit}:refs/heads/topic`).status, 0);
  assert.equal(push(sandbox, remote, ':refs/heads/topic').status, 0);
});

test('record refs: a commit outside the store form is refused; the store form passes', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const tree = storeTree(sandbox, [record(1)]);
  const noreply = {
    GIT_AUTHOR_NAME: 'temrax-test',
    GIT_AUTHOR_EMAIL: '1+temrax-test@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'temrax-test',
    GIT_COMMITTER_EMAIL: '1+temrax-test@users.noreply.github.com',
  };
  const root = storeCommit(sandbox, tree, [], 'temrax verdict');
  const bot = '12345678+example-app[bot]@users.noreply.github.com';
  const nested = output(sandbox, ['mktree'], `040000 tree ${tree}\tfolder\n`);
  const signature = 'Temrax verify <verify@temrax.invalid> 1765000000 +0100';
  const raw = (headers: string, message: string) =>
    output(
      sandbox,
      ['hash-object', '-t', 'commit', '-w', '--stdin'],
      `tree ${tree}\nauthor ${signature}\ncommitter ${signature}\n${headers}\n${message}`,
    );
  const cases: readonly [string, string][] = [
    ['a noreply identity', storeCommit(sandbox, tree, [], 'temrax verdict', noreply)],
    [
      'an app bot as author',
      storeCommit(sandbox, tree, [], 'temrax verdict', {
        ...STORE_ENVIRONMENT,
        GIT_AUTHOR_EMAIL: bot,
      }),
    ],
    [
      'an app bot as committer',
      storeCommit(sandbox, tree, [], 'temrax verdict', {
        ...STORE_ENVIRONMENT,
        GIT_COMMITTER_EMAIL: bot,
      }),
    ],
    ['another message', storeCommit(sandbox, tree, [], 'temrax verdicts')],
    ['the message of another store', storeCommit(sandbox, tree, [], 'temrax role-result')],
    ['a message with a body', storeCommit(sandbox, tree, [], 'temrax verdict\n\nmore')],
    [
      'a merge',
      storeCommit(
        sandbox,
        tree,
        [root, storeCommit(sandbox, storeTree(sandbox, [record(5)]), [], 'temrax verdict')],
        'temrax verdict',
      ),
    ],
    ['a folder in the tree', storeCommit(sandbox, nested, [], 'temrax verdict')],
    ['an encoding header', raw('encoding ISO-8859-1\n', 'temrax verdict\n')],
    ['no line end after the message', raw('', 'temrax verdict')],
  ];
  for (const [label, commit] of cases) {
    const result = push(sandbox, remote, `${commit}:${VERDICTS}`);
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, /push rule record-commit-form/, label);
  }
  // Twins: the store form, by Git and by hand.
  assert.equal(push(sandbox, remote, `${raw('', 'temrax verdict\n')}:${VERDICTS}`).status, 0);
  const next = storeCommit(
    sandbox,
    storeTree(sandbox, [record(1), record(2)]),
    [raw('', 'temrax verdict\n')],
    'temrax verdict',
  );
  assert.equal(push(sandbox, remote, `${next}:${VERDICTS}`).status, 0);
});

test('the stores identity stays refused on a branch', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const commit = storeCommit(sandbox, storeTree(sandbox, [record(1)]), [], 'temrax verdict');
  const result = push(sandbox, remote, `${commit}:refs/heads/records`);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /identity rule noreply-address \[S0\]/);
});

test('every record blob is scanned: a private word and a secret block; a clean record passes', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const privateFile = writePrivateList(path.join(sandbox.root, 'private'));
  sandbox.git(['config', 'temrax.privateCheck', privateFile]);
  const withWord = JSON.stringify({ kind: 'verdict', path: `src/${PRIVATE_WORD}.ts` });
  const word = storeCommit(sandbox, storeTree(sandbox, [withWord]), [], 'temrax verdict');
  const named = push(sandbox, remote, `${word}:${VERDICTS}`);
  assert.notEqual(named.status, 0);
  assert.match(named.stderr, /\[Z3\]/);
  const withSecret = JSON.stringify({ kind: 'verdict', note: `token = ${fakeGithubToken()}` });
  const secret = storeCommit(sandbox, storeTree(sandbox, [withSecret]), [], 'temrax verdict');
  const found = push(sandbox, remote, `${secret}:${VERDICTS}`);
  assert.notEqual(found.status, 0);
  assert.match(found.stderr, /\[Z0\]/);
  // Twin: a clean record.
  const clean = storeCommit(sandbox, storeTree(sandbox, [record(1)]), [], 'temrax verdict');
  const passed = push(sandbox, remote, `${clean}:${VERDICTS}`);
  assert.equal(passed.status, 0, passed.stderr);
});

test('a ref to a blob or a tree is refused; a record ref takes a commit only', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const blob = output(sandbox, ['hash-object', '-w', '--stdin'], record(1));
  const tree = storeTree(sandbox, [record(1)]);
  for (const [object, ref, rule] of [
    [blob, VERDICTS, 'record-commit-form'],
    [tree, VERDICTS, 'record-commit-form'],
    [blob, 'refs/heads/blob', 'object-not-commit'],
    [tree, 'refs/tags/tree', 'object-not-commit'],
  ] as const) {
    const result = push(sandbox, remote, `${object}:${ref}`);
    assert.notEqual(result.status, 0, ref);
    assert.match(result.stderr, new RegExp(`push rule ${rule}`), ref);
  }
  assert.equal(sandbox.git(['for-each-ref'], { cwd: remote }).stdout.trim(), '');
  // Twin: the commit of that tree, in the store form.
  const commit = storeCommit(sandbox, tree, [], 'temrax verdict');
  assert.equal(push(sandbox, remote, `${commit}:${VERDICTS}`).status, 0);
});

test('known commits: a new record ref checks its whole chain, a new branch every record commit', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const noreply = {
    GIT_AUTHOR_NAME: 'temrax-test',
    GIT_AUTHOR_EMAIL: '1+temrax-test@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'temrax-test',
    GIT_COMMITTER_EMAIL: '1+temrax-test@users.noreply.github.com',
  };
  // A branch commit the destination holds: as a new record ref it is no store commit.
  const branch = storeCommit(sandbox, storeTree(sandbox, []), [], 'Plain', noreply);
  assert.equal(push(sandbox, remote, `${branch}:refs/heads/main`).status, 0);
  const asRecord = push(sandbox, remote, `${branch}:${VERDICTS}`);
  assert.notEqual(asRecord.status, 0);
  assert.match(asRecord.stderr, /push rule record-commit-form/);
  // A record commit the destination holds: as a new branch it meets the noreply rule.
  const stored = storeCommit(sandbox, storeTree(sandbox, [record(1)]), [], 'temrax verdict');
  assert.equal(push(sandbox, remote, `${stored}:${VERDICTS}`).status, 0);
  const asBranch = push(sandbox, remote, `${stored}:refs/heads/records`);
  assert.notEqual(asBranch.status, 0);
  assert.match(asBranch.stderr, /identity rule noreply-address \[S0\]/);
  // Twin: a new branch from the known branch commit passes.
  assert.equal(push(sandbox, remote, `${branch}:refs/heads/topic`).status, 0);
});

test('a record chain is whole by its raw parents: a shallow boundary does not hide a commit', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const noreply = {
    GIT_AUTHOR_NAME: 'temrax-test',
    GIT_AUTHOR_EMAIL: '1+temrax-test@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'temrax-test',
    GIT_COMMITTER_EMAIL: '1+temrax-test@users.noreply.github.com',
  };
  const tree = storeTree(sandbox, [record(1)]);
  const foreign = storeCommit(sandbox, tree, [], 'temrax verdict', noreply);
  const tip = storeCommit(sandbox, tree, [foreign], 'temrax verdict');
  const shallow = path.join(sandbox.repository, '.git', 'shallow');
  writeFileSync(shallow, `${tip}\n`);
  const hidden = push(sandbox, remote, `${tip}:${VERDICTS}`);
  assert.notEqual(hidden.status, 0);
  assert.match(hidden.stderr, /push rule record-commit-form/);
  rmSync(shallow);
  // Twin: a store-form parent and no shallow boundary.
  const parent = storeCommit(sandbox, tree, [], 'temrax verdict');
  const whole = storeCommit(
    sandbox,
    storeTree(sandbox, [record(1), record(2)]),
    [parent],
    'temrax verdict',
  );
  assert.equal(push(sandbox, remote, `${whole}:${VERDICTS}`).status, 0);
});

test('an update of a record ref checks every commit after its old tip, also one held on a branch', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const noreply = {
    GIT_AUTHOR_NAME: 'temrax-test',
    GIT_AUTHOR_EMAIL: '1+temrax-test@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'temrax-test',
    GIT_COMMITTER_EMAIL: '1+temrax-test@users.noreply.github.com',
  };
  const first = storeCommit(sandbox, storeTree(sandbox, [record(1)]), [], 'temrax verdict');
  assert.equal(push(sandbox, remote, `${first}:${VERDICTS}`).status, 0);
  // An out-of-form commit on top of the store, already held by the destination on a branch: the
  // remote fetches it itself, so no hook of this sandbox judges that.
  const plain = storeCommit(sandbox, storeTree(sandbox, [record(1)]), [first], 'Plain', noreply);
  const seeded = sandbox.git(['fetch', '-q', sandbox.repository, `${plain}:refs/heads/held`], {
    cwd: remote,
  });
  assert.equal(seeded.status, 0, seeded.stderr);
  const moved = push(sandbox, remote, `${plain}:${VERDICTS}`);
  assert.notEqual(moved.status, 0);
  assert.match(moved.stderr, /push rule record-commit-form/);
  // Twin: a store-form commit on top.
  const next = storeCommit(
    sandbox,
    storeTree(sandbox, [record(1), record(2)]),
    [first],
    'temrax verdict',
  );
  assert.equal(push(sandbox, remote, `${next}:${VERDICTS}`).status, 0);
});

test('record refs: the approval store takes its own chain; another message or identity and a deletion are refused', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const APPROVALS = 'refs/temrax/approvals';
  const approval = JSON.stringify({ kind: 'plan-approval', schemaVersion: 2, mode: 'single-user' });
  const tree = storeTree(sandbox, [approval]);
  // Another store's message on the approval ref.
  const foreign = storeCommit(sandbox, tree, [], 'temrax verdict');
  const refusedMessage = push(sandbox, remote, `${foreign}:${APPROVALS}`);
  assert.notEqual(refusedMessage.status, 0);
  assert.match(refusedMessage.stderr, /record-commit-form/);
  // The store's message by another identity.
  const person = storeCommit(sandbox, tree, [], 'temrax plan approval', {
    GIT_AUTHOR_NAME: 'temrax-test',
    GIT_AUTHOR_EMAIL: '1+temrax-test@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'temrax-test',
    GIT_COMMITTER_EMAIL: '1+temrax-test@users.noreply.github.com',
  });
  const refusedIdentity = push(sandbox, remote, `${person}:${APPROVALS}`);
  assert.notEqual(refusedIdentity.status, 0);
  assert.match(refusedIdentity.stderr, /record-commit-form/);
  // The twin: the store's message and identity, as the approval store writes it.
  const first = storeCommit(sandbox, tree, [], 'temrax plan approval');
  const passed = push(sandbox, remote, `${first}:${APPROVALS}`);
  assert.equal(passed.status, 0, passed.stderr);
  // The store grows: a second approval on top passes too.
  const second = storeCommit(
    sandbox,
    storeTree(sandbox, [approval, JSON.stringify({ kind: 'plan-approval', schemaVersion: 1 })]),
    [first],
    'temrax plan approval',
  );
  const grown = push(sandbox, remote, `${second}:${APPROVALS}`);
  assert.equal(grown.status, 0, grown.stderr);
  // Deleting it is refused, and the remote keeps the grown tip.
  const deleted = push(sandbox, remote, `:${APPROVALS}`);
  assert.notEqual(deleted.status, 0);
  assert.match(deleted.stderr, /push rule record-ref-deletion/);
  assert.equal(sandbox.git(['rev-parse', APPROVALS], { cwd: remote }).stdout.trim(), second);
});

const BATCH_CANARY = ['temrax', 'store', 'canary', 'word'].join('-');
const BATCH_STORE_AUTHOR = 'Temrax verify <verify@temrax.invalid>';
const BATCH_SEARCH_LIST: SearchList = {
  rules: [
    {
      list: 'private list',
      line: 1,
      ruleClass: 'S0',
      kind: 'private',
      pattern: new RegExp(BATCH_CANARY, 'i'),
    },
  ],
  exceptions: new Set(),
  privatePartActive: true,
};

function inBatchSandbox<T>(sandbox: Sandbox, fn: () => T): T {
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

function countBatchGitStarts<T>(fn: () => T): { readonly value: T; readonly gitStarts: number } {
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
  lines.push(`author ${BATCH_STORE_AUTHOR} ${baseTime + 1} +0000`);
  lines.push(`committer ${BATCH_STORE_AUTHOR} ${baseTime + 1} +0000`);
  lines.push('data 15\ntemrax verdict\n');
  for (let r = 1; r <= existingRecords; r += 1) {
    const content = `{"record":${r}}\n`;
    lines.push(`M 100644 inline ${digest(content)}`);
    lines.push(`data ${Buffer.byteLength(content)}\n${content}`);
  }
  lines.push('');
  lines.push('commit refs/temrax/verdicts');
  lines.push('mark :2');
  lines.push(`author ${BATCH_STORE_AUTHOR} ${baseTime + 2} +0000`);
  lines.push(`committer ${BATCH_STORE_AUTHOR} ${baseTime + 2} +0000`);
  lines.push('data 15\ntemrax verdict\n');
  lines.push('from :1');
  const added =
    fault === 'word-in-blob'
      ? `{"note":"${BATCH_CANARY}","record":${existingRecords + 1}}\n`
      : `{"record":${existingRecords + 1}}\n`;
  const name =
    fault === 'bad-digest'
      ? digest('mismatch')
      : fault === 'subtree'
        ? `nested/${digest(added)}`
        : digest(added);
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
    return inBatchSandbox(sandbox, () =>
      countBatchGitStarts(() => checkPush(BATCH_SEARCH_LIST, sandbox.repository, update)),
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

function measureCatFileBatch<T>(fn: () => T): {
  readonly value: T;
  readonly batchCalls: number;
  readonly openedOids: number;
  readonly openedBytes: number;
} {
  let batchCalls = 0;
  let openedOids = 0;
  let openedBytes = 0;
  const original = child.spawnSync;
  child.spawnSync = ((
    command: string,
    args: readonly string[] = [],
    options?: { input?: unknown },
  ) => {
    const res = (original as (...a: unknown[]) => ReturnType<typeof original>)(
      command,
      args,
      options,
    );
    const exe = path.basename(command).toLowerCase();
    if ((exe === 'git' || exe === 'git.exe') && args[0] === 'cat-file' && args[1] === '--batch') {
      batchCalls += 1;
      const input = typeof options?.input === 'string' ? options.input : '';
      openedOids += input.split(/\r?\n/).filter(Boolean).length;
      if (res.stdout)
        openedBytes += Buffer.isBuffer(res.stdout)
          ? res.stdout.length
          : Buffer.byteLength(res.stdout);
    }
    return res;
  }) as typeof child.spawnSync;
  syncBuiltinESMExports();
  try {
    return { value: fn(), batchCalls, openedOids, openedBytes };
  } finally {
    child.spawnSync = original;
    syncBuiltinESMExports();
  }
}

test('V1.281b: record push opens only newly added blobs and rejects overwrites, forged names, and malformed trees', (t) => {
  const runSize = (existingRecords: number) => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const { oldTip, newTip } = buildIncrementalStore(sandbox, existingRecords);
    const update = `refs/temrax/verdicts ${newTip} refs/temrax/verdicts ${oldTip}\n`;
    return inBatchSandbox(sandbox, () =>
      measureCatFileBatch(() => checkPush(BATCH_SEARCH_LIST, sandbox.repository, update)),
    );
  };

  const small = runSize(50);
  const large = runSize(500);
  assert.deepEqual(small.value, []);
  assert.deepEqual(large.value, []);
  assert.equal(small.openedOids, 1, `small opened ${small.openedOids} blobs instead of 1`);
  assert.equal(large.openedOids, 1, `large opened ${large.openedOids} blobs instead of 1`);
  assert.ok(
    Math.abs(large.openedBytes - small.openedBytes) <= 16,
    `opened bytes grew: ${small.openedBytes} vs ${large.openedBytes}`,
  );

  // Overwrite, forged digest reusing an existing blob, multi-commit update, and brand-new ref.
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const r1 = JSON.stringify({ record: 1 }) + '\n';
  const r2 = JSON.stringify({ record: 2 }) + '\n';
  const r3 = JSON.stringify({ record: 3 }) + '\n';
  const r4 = JSON.stringify({ record: 4 }) + '\n';
  const oldTip = storeCommit(sandbox, storeTree(sandbox, [r1, r2]), [], 'temrax verdict');
  const goodC1 = storeCommit(sandbox, storeTree(sandbox, [r1, r2, r3]), [oldTip], 'temrax verdict');
  const goodC2 = storeCommit(
    sandbox,
    storeTree(sandbox, [r1, r2, r3, r4]),
    [goodC1],
    'temrax verdict',
  );
  // Overwrite r1's digest with r3's blob OID (same digest name, different blob).
  const r1Blob = output(sandbox, ['hash-object', '-w', '--stdin'], r1);
  const r2Blob = output(sandbox, ['hash-object', '-w', '--stdin'], r2);
  const r3Blob = output(sandbox, ['hash-object', '-w', '--stdin'], r3);
  const sortEntries = (rows: readonly string[]) =>
    [...rows]
      .sort((a, b) => a.slice(a.indexOf('\t')).localeCompare(b.slice(b.indexOf('\t'))))
      .join('\n') + '\n';
  const overwriteTree = output(
    sandbox,
    ['mktree'],
    sortEntries([`100644 blob ${r3Blob}\t${digest(r1)}`, `100644 blob ${r2Blob}\t${digest(r2)}`]),
  );
  const overwriteTip = storeCommit(sandbox, overwriteTree, [oldTip], 'temrax verdict');
  // Reuse an already-existing valid blob OID (r1Blob) under a forged digest name (digest(r3)).
  const forgedReuseTree = output(
    sandbox,
    ['mktree'],
    sortEntries([
      `100644 blob ${r1Blob}\t${digest(r1)}`,
      `100644 blob ${r2Blob}\t${digest(r2)}`,
      `100644 blob ${r1Blob}\t${digest(r3)}`,
    ]),
  );
  const forgedReuseTip = storeCommit(sandbox, forgedReuseTree, [oldTip], 'temrax verdict');
  // Brand-new multi-commit ref where older commit carries a bad digest must still be rejected.
  const badOlderTree = output(sandbox, ['mktree'], `100644 blob ${r3Blob}\t${digest(r1)}\n`);
  const badOlder = storeCommit(sandbox, badOlderTree, [], 'temrax verdict');
  const goodChildOverBadOlder = storeCommit(
    sandbox,
    storeTree(sandbox, [r2]),
    [badOlder],
    'temrax verdict',
  );

  inBatchSandbox(sandbox, () => {
    const overwriteFindings = checkPush(
      BATCH_SEARCH_LIST,
      sandbox.repository,
      `refs/temrax/verdicts ${overwriteTip} refs/temrax/verdicts ${oldTip}\n`,
    );
    assert.ok(overwriteFindings.some((f) => f.rule === 'rule record-commit-form'));

    const forgedReuseFindings = checkPush(
      BATCH_SEARCH_LIST,
      sandbox.repository,
      `refs/temrax/verdicts ${forgedReuseTip} refs/temrax/verdicts ${oldTip}\n`,
    );
    assert.ok(forgedReuseFindings.some((f) => f.rule === 'rule record-commit-form'));

    const badOlderFindings = checkPush(
      BATCH_SEARCH_LIST,
      sandbox.repository,
      `refs/temrax/verdicts ${goodChildOverBadOlder} refs/temrax/verdicts ${'0'.repeat(40)}\n`,
    );
    assert.ok(badOlderFindings.some((f) => f.rule === 'rule record-commit-form'));

    const twoCommit = measureCatFileBatch(() =>
      checkPush(
        BATCH_SEARCH_LIST,
        sandbox.repository,
        `refs/temrax/verdicts ${goodC2} refs/temrax/verdicts ${oldTip}\n`,
      ),
    );
    assert.deepEqual(twoCommit.value, []);
    assert.equal(twoCommit.openedOids, 2);

    // Brand-new ref (ZERO_OBJECT_ID) trusts no prior tree and verifies all root blobs.
    const freshRef = measureCatFileBatch(() =>
      checkPush(
        BATCH_SEARCH_LIST,
        sandbox.repository,
        `refs/temrax/verdicts ${oldTip} refs/temrax/verdicts ${'0'.repeat(40)}\n`,
      ),
    );
    assert.deepEqual(freshRef.value, []);
    assert.equal(freshRef.openedOids, 2);

    // Malformed oldTip (extra non-store entry) or duplicate-name oldTip trusts zero pairs and
    // forces all carried blobs to be re-verified; duplicate names in a pushed tree are refused.
    const rawTree = (items: readonly (readonly [string, string])[]) => {
      const raw = Buffer.concat(
        items.map(([name, oid]) =>
          Buffer.concat([
            Buffer.from(`100644 ${name}`, 'utf8'),
            Buffer.from([0]),
            Buffer.from(oid, 'hex'),
          ]),
        ),
      );
      const res = child.spawnSync(
        'git',
        ['hash-object', '-t', 'tree', '-w', '--literally', '--stdin'],
        {
          cwd: sandbox.repository,
          env: sandbox.env,
          input: raw,
          encoding: 'utf8',
          windowsHide: true,
        },
      );
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    const malformedOldTree = output(
      sandbox,
      ['mktree'],
      sortEntries([`100644 blob ${r1Blob}\t${digest(r1)}`, `100644 blob ${r2Blob}\tnote.txt`]),
    );
    const malformedOldTip = storeCommit(sandbox, malformedOldTree, [], 'temrax verdict');
    const cleanOverMalformed = storeCommit(
      sandbox,
      storeTree(sandbox, [r1, r2]),
      [malformedOldTip],
      'temrax verdict',
    );
    const overMalformed = measureCatFileBatch(() =>
      checkPush(
        BATCH_SEARCH_LIST,
        sandbox.repository,
        `refs/temrax/verdicts ${cleanOverMalformed} refs/temrax/verdicts ${malformedOldTip}\n`,
      ),
    );
    assert.deepEqual(overMalformed.value, []);
    assert.equal(overMalformed.openedOids, 2);

    const dupTree = rawTree([
      [digest(r1), r1Blob],
      [digest(r1), r2Blob],
    ]);
    const dupOldTip = storeCommit(sandbox, dupTree, [], 'temrax verdict');
    const cleanOverDup = storeCommit(
      sandbox,
      storeTree(sandbox, [r1, r2]),
      [dupOldTip],
      'temrax verdict',
    );
    const overDup = measureCatFileBatch(() =>
      checkPush(
        BATCH_SEARCH_LIST,
        sandbox.repository,
        `refs/temrax/verdicts ${cleanOverDup} refs/temrax/verdicts ${dupOldTip}\n`,
      ),
    );
    assert.deepEqual(overDup.value, []);
    assert.equal(overDup.openedOids, 2);

    const dupPushed = storeCommit(sandbox, dupTree, [oldTip], 'temrax verdict');
    const dupPushedFindings = checkPush(
      BATCH_SEARCH_LIST,
      sandbox.repository,
      `refs/temrax/verdicts ${dupPushed} refs/temrax/verdicts ${oldTip}\n`,
    );
    assert.ok(dupPushedFindings.some((f) => f.rule === 'rule record-commit-form'));
  });
});
