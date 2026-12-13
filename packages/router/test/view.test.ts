// The review view, its release rules, read functions, read profiles and the CLI checkout.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import {
  bindRequest,
  buildView,
  carriesRawDiff,
  changedItems,
  claudeRules,
  openCheckout,
  readFunctions,
  readProfiles,
  releaseRules,
  RouterRefusal,
  ViewRefusal,
} from '../src/index.ts';
import type { GitObjects, ReviewView } from '../src/index.ts';
import { memoryObjects } from './support/objects.ts';
import type { FileSpec } from './support/objects.ts';
import { checkoutRoot, security } from './support/view.ts';

const configured = (fields: Partial<typeof security> = {}) => ({ ...security, ...fields });

async function pair(
  base: Record<string, FileSpec>,
  candidate: Record<string, FileSpec>,
  fields: Partial<typeof security> = {},
): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit(base),
    candidate: objects.commit(candidate),
    security: configured(fields),
  });
}

const omissionsOf = (view: ReviewView) =>
  view.omissions.map((omission) => `${omission.item} ${omission.reason}`);

// ---- Git objects ----

test('the view reads Git objects only and refuses an object whose content does not match its id', async () => {
  const objects = memoryObjects();
  const base = objects.commit({ 'a.txt': 'one\n' });
  const candidate = objects.commit({ 'a.txt': 'two\n' });
  await buildView({ objects, base, candidate, security });
  const blob = [...objects.store].find(([, object]) => object.type === 'blob')![0];
  const forged: GitObjects = {
    read: async (id) =>
      id === blob ? { type: 'blob', bytes: Buffer.from('forged\n') } : objects.read(id),
  };
  await assert.rejects(
    buildView({ objects: forged, base, candidate, security }),
    /does not match/u,
  );
  const retyped: GitObjects = {
    read: async (id) =>
      id === candidate ? { type: 'tree', bytes: new Uint8Array() } : objects.read(id),
  };
  await assert.rejects(buildView({ objects: retyped, base, candidate, security }), ViewRefusal);
  await assert.rejects(buildView({ objects, base: 'HEAD', candidate, security }), ViewRefusal);
});

function gitRepository(t: test.TestContext, format: 'sha1' | 'sha256') {
  const dir = mkdtempSync(join(tmpdir(), 'router-view-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(dir, 'no-global'),
    GIT_AUTHOR_NAME: 'Example',
    GIT_AUTHOR_EMAIL: 'example@example.com',
    GIT_COMMITTER_NAME: 'Example',
    GIT_COMMITTER_EMAIL: 'example@example.com',
  };
  const git = (...args: string[]) =>
    execFileSync(testGit, ['-C', join(dir, 'repo'), '-c', 'core.autocrlf=false', ...args], { env });
  execFileSync(testGit, ['init', '-q', `--object-format=${format}`, join(dir, 'repo')], { env });
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(dir, 'repo', path, '..'), { recursive: true });
      writeFileSync(join(dir, 'repo', path), text);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'invented');
    return git('rev-parse', 'HEAD').toString().trim();
  };
  const objects: GitObjects = {
    read: async (id) => ({
      type: git('cat-file', '-t', id).toString().trim(),
      bytes: new Uint8Array(git('cat-file', git('cat-file', '-t', id).toString().trim(), id)),
    }),
  };
  return { commit, objects };
}

for (const format of ['sha1', 'sha256'] as const)
  test(`a real Git repository (${format}) reads the same as Git checks it out`, async (t) => {
    const repo = gitRepository(t, format);
    const base = repo.commit({
      'src/a.ts': 'one\r\ntwo\n',
      '.env': 'EXAMPLE=1\n',
      'docs/b.md': 'b',
    });
    const candidate = repo.commit({ 'src/a.ts': 'one\r\nthree\n', 'src/c.ts': 'new\n' });
    const view = await buildView({ objects: repo.objects, base, candidate, security });
    assert.equal(view.base.length, format === 'sha1' ? 40 : 64);
    assert.deepEqual(
      view.files.candidate.map((file) => [file.path, file.text]),
      [
        ['docs/b.md', 'b'],
        ['src/a.ts', 'one\r\nthree\n'],
        ['src/c.ts', 'new\n'],
      ],
    );
    assert.deepEqual(omissionsOf(view), ['base:.env excluded', 'candidate:.env excluded']);
    assert.deepEqual(
      view.changes.map((change) => `${change.status} ${change.path}`),
      ['modified src/a.ts', 'added src/c.ts'],
    );
  });

// ---- Release rules ----

test('exclusion patterns: names at any depth, anchored paths, ** and directories, ASCII case folding, dot files', () => {
  const rules = releaseRules({
    exclude: ['build', 'docs/private/**', 'data/*.csv', '**/tmp?/x'],
    secretPatterns: [],
  });
  for (const path of [
    '.git',
    'a/.git/config',
    '.env',
    'deep/.env.local',
    'KEYS/server.PEM',
    'x/.hidden.pem',
    'id_rsa',
    'ops/ID_ED25519.pub',
    'build/out.js',
    'src/build/x',
    'docs/private/a/b',
    'docs/private',
    'data/report.csv',
    'a/tmp1/x',
  ])
    assert.ok(rules.excluded(path), path);
  for (const path of [
    'src/app.ts',
    'git/x',
    'docs/public/a',
    'data/sub/report.csv',
    'environment.ts',
    'a/tmp12/x',
  ])
    assert.ok(!rules.excluded(path), path);
  assert.throws(
    () => releaseRules({ exclude: ['a/../b'], secretPatterns: [] }),
    /invalid exclusion/u,
  );
});

test('withheld entries are visible omissions with their reason; nothing below a withheld directory is listed', async () => {
  const view = await pair(
    { 'keep.txt': 'kept\n' },
    {
      'keep.txt': 'kept\n',
      'vendor/.git/config': 'x',
      link: { link: 'keep.txt' },
      module: { submodule: '0'.repeat(40) },
      'binary.bin': new Uint8Array([1, 0, 2]),
      'latin.txt': new Uint8Array([0xe9, 0x0a]),
      'big.txt': 'x'.repeat(1024 * 1024 + 1),
      'wide.txt': `${'y'.repeat(64 * 1024 + 1)}\n`,
      'aux.txt': 'device',
      'trailing.': 'dot',
      'Same.md': 'one',
      'same.md': 'two',
      'secret.txt': `token ${'sk-'}${'a'.repeat(20)}\n`,
      'custom.txt': 'EXAMPLE_TOKEN_12345678\n',
    },
    { secretPatterns: ['EXAMPLE_TOKEN_[0-9]{8}'] },
  );
  assert.deepEqual(omissionsOf(view).sort(), [
    'candidate:Same.md unreadable',
    'candidate:aux.txt unreadable',
    'candidate:big.txt unreadable',
    'candidate:binary.bin unreadable',
    'candidate:custom.txt redacted',
    'candidate:latin.txt unreadable',
    'candidate:link unreadable',
    'candidate:module unreadable',
    'candidate:same.md unreadable',
    'candidate:secret.txt redacted',
    'candidate:trailing. unreadable',
    'candidate:vendor/.git/ excluded',
    'candidate:wide.txt unreadable',
  ]);
  assert.deepEqual(
    view.files.candidate.map((file) => file.path),
    ['keep.txt'],
  );
});

test('a secret-like or non-UTF-8 name is never shown; only a digest label', async () => {
  const objects = memoryObjects();
  const view = await buildView({
    objects,
    base: objects.commit({}),
    candidate: objects.commit({ [`notes/sk-${'b'.repeat(20)}.txt`]: 'x' }),
    security,
  });
  assert.match(view.omissions[0]!.item, /^candidate:notes\/\[secret-like name [0-9a-f]{16}\]$/u);
  assert.ok(!view.manifest.includes('bbbbbbbbbbbbbbbbbbbb'));
});

test('the view hash covers the released bytes; the view is frozen and a copy is not a view', async () => {
  const one = await pair({ 'a.txt': 'a\n' }, { 'a.txt': 'b\n' });
  const same = await pair({ 'a.txt': 'a\n' }, { 'a.txt': 'b\n' });
  const other = await pair({ 'a.txt': 'a\n' }, { 'a.txt': 'c\n' });
  assert.equal(one.sha256, same.sha256);
  assert.notEqual(one.sha256, other.sha256);
  assert.throws(() => {
    (one.files.candidate[0] as { text: string }).text = 'changed';
  }, TypeError);
  assert.throws(() => bindRequest({ ...one }, { operation: 'review', prompt: 'x' }), RouterRefusal);
  assert.deepEqual(changedItems(one), ['base:a.txt', 'candidate:a.txt']);
});

test('diffs are rendered from released bytes with context, newline markers and added or deleted files', async () => {
  const before = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
  const after = before
    .replace('line 2\n', 'line two\n')
    .replace('line 19\n', 'line nineteen\n')
    .replace(/\n$/u, '');
  const view = await pair(
    { 'a.txt': before, 'gone.txt': 'old\n' },
    { 'a.txt': after, 'new.txt': 'fresh\n' },
  );
  const diff = (path: string) => view.changes.find((change) => change.path === path)!.diff;
  assert.equal(
    diff('a.txt'),
    [
      'diff a.txt',
      '--- base/a.txt',
      '+++ candidate/a.txt',
      '@@ -1,5 +1,5 @@',
      ' line 1',
      '-line 2',
      '+line two',
      ' line 3',
      ' line 4',
      ' line 5',
      '@@ -16,5 +16,5 @@',
      ' line 16',
      ' line 17',
      ' line 18',
      '-line 19',
      '-line 20',
      '+line nineteen',
      '+line 20',
      '\\ No newline at end of file',
      '',
    ].join('\n'),
  );
  assert.equal(
    diff('new.txt'),
    'diff new.txt\n--- /dev/null\n+++ candidate/new.txt\n@@ -0,0 +1 @@\n+fresh\n',
  );
  assert.equal(
    diff('gone.txt'),
    'diff gone.txt\n--- base/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n',
  );
});

// ---- Request binding ----

test('a request binds its exact bytes, refuses raw diffs, secrets and withheld content, and a withheld required item', async () => {
  const view = await pair(
    { '.env': 'EXAMPLE_VALUE=withheld-value-of-the-base\n', 'a.txt': 'a\n' },
    { 'a.txt': 'b\n' },
  );
  const bound = bindRequest(view, {
    operation: 'review',
    prompt: 'Review it.',
    attachments: [{ name: 'notes.md', text: 'Mind the edge case.' }],
    required: ['candidate:a.txt'],
  });
  assert.equal(bound.binding.requestSha256.length, 64);
  assert.equal(bound.binding.attachments.length, 1);
  assert.ok(bound.text.startsWith('Review it.\n\nAttachment 1 (notes.md):\nMind the edge case.'));
  assert.ok(bound.text.includes(view.sha256));
  for (const prompt of [
    'diff --git a/x b/x',
    'index 1234567..89abcde 100644',
    '@@ -1 +1 @@',
    '+++ b/src/x.ts',
    'GIT binary patch',
    `key sk-${'c'.repeat(20)}`,
    'paste: EXAMPLE_VALUE=withheld-value-of-the-base',
    'only withheld-value-of-the-base',
  ])
    assert.throws(
      () => bindRequest(view, { operation: 'review', prompt }),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
      prompt,
    );
  assert.ok(!carriesRawDiff('The --- separator and a + sign are fine.'));
  assert.throws(
    () => bindRequest(view, { operation: 'review', prompt: 'x', required: ['base:.env'] }),
    (error: unknown) =>
      error instanceof RouterRefusal &&
      error.code === 'view_incomplete' &&
      JSON.stringify(error.binding).includes('"requiredForOperation":true'),
  );
  assert.throws(
    () => bindRequest(view, { operation: 'review', prompt: 'x', required: ['candidate:nothing'] }),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'invalid_request',
  );
});

test('a prompt may quote an unselected file but is refused for a file excluded by release rules', async () => {
  const files = { 'notes.txt': 'ordinary review notes', 'private.txt': 'private review notes' };
  const candidate = { ...files, 'docs/change.md': 'new content' };
  const view = await pair(files, candidate, { exclude: ['private.txt'] });
  const bind = (prompt: string) => bindRequest(view, { operation: 'review', prompt });
  assert.equal(bind(files['notes.txt']).operation, 'review');
  assert.throws(() => bind(files['private.txt']), /the request holds content of a withheld file/u);
});

test('a withheld fragment refuses a request only when the bound view does not release it too', async () => {
  const withheld = [
    'see src/release-check-adapter.ts',
    'name shared-released-token-value',
    'export const shared = 1; // shared released line',
    'token withheld-only-token-value-0001',
    'a line only the withheld file holds',
    'child private/inner-withheld-name.txt',
    'joined notes/joined-nametail-of-text-piece',
    'candidate:private/ (excluded)',
    'base side base-only-released-value',
    '',
  ].join('\n');
  // Unchanged files, so their paths and texts are released only as files, not in the change list.
  const files = {
    'src/release-check-adapter.ts':
      'export const name = "shared-released-token-value";\nexport const shared = 1; // shared released line\n',
    'notes/joined-name': 'tail-of-text-piece\n',
    'private/inner-withheld-name.txt': 'withheld below a directory\n',
  };
  const view = await pair(
    { ...files, 'a.txt': 'a\n', 'rotated.txt': 'base-only-released-value\n' },
    // The candidate side of rotated.txt is redacted, so its base text is released on that side only.
    { ...files, 'a.txt': 'b\n', 'rotated.txt': `token sk-${'d'.repeat(20)}\n`, '.env': withheld },
    { exclude: ['private'] },
  );
  const bind = (prompt: string, attachments = [] as { name: string; text: string }[]) =>
    bindRequest(view, { operation: 'review', prompt, attachments });
  // Released: a path, a token of a released text, a whole released line, an omission line.
  for (const prompt of [
    'Review src/release-check-adapter.ts.',
    'The name is shared-released-token-value.',
    'Quoted: export const shared = 1; // shared released line',
    'The omission candidate:private/ (excluded) is expected.',
    'The base had base-only-released-value.',
  ])
    assert.equal(bind(prompt).operation, 'review', prompt);
  assert.equal(
    bind('Review.', [{ name: 'notes.md', text: 'Start with src/release-check-adapter.ts.' }])
      .operation,
    'review',
  );
  // Withheld only: a token, a line, a path below a withheld directory, a token that only spans two
  // released pieces, and the same next to released fragments or in an attachment.
  for (const [prompt, attachments] of [
    ['Is withheld-only-token-value-0001 used?', []],
    ['Quoted: a line only the withheld file holds', []],
    ['Look at private/inner-withheld-name.txt.', []],
    ['Look at notes/joined-nametail-of-text-piece.', []],
    ['Review src/release-check-adapter.ts and withheld-only-token-value-0001.', []],
    ['Review.', [{ name: 'notes.md', text: 'a line only the withheld file holds' }]],
  ] as const)
    assert.throws(
      () => bind(prompt, [...attachments]),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
      prompt,
    );
  // Released in another view does not count for this one.
  const other = await pair({ 'a.txt': 'a\n' }, { 'b.txt': 'withheld-only-token-value-0001\n' });
  assert.equal(
    bindRequest(other, { operation: 'review', prompt: 'withheld-only-token-value-0001' }).operation,
    'review',
  );
  assert.throws(
    () => bind('withheld-only-token-value-0001'),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'request_refused',
  );
});

// ---- Read functions ----

test('read functions answer from the view only: exact paths, no Git metadata, no traversal, fixed refusals', async () => {
  const view = await pair(
    { 'src/a.ts': 'one\ntwo\n' },
    { 'src/a.ts': 'one\nthree\n', '.git/config': 'x', 'b.md': '' },
  );
  const { call, definitions } = readFunctions(view);
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    ['list_files', 'read_file', 'search_code', 'read_diff'],
  );
  assert.equal(call('list_files', '{"prefix":""}'), 'b.md\nsrc/a.ts');
  assert.equal(call('read_file', '{"path":"src/a.ts"}'), '1: one\n2: three');
  assert.equal(call('read_file', '{"path":"src/a.ts","commit":"base","start_line":2}'), '2: two');
  assert.equal(call('read_file', '{"path":"b.md"}'), '(empty file)');
  for (const path of [
    '.git/config',
    './src/a.ts',
    'src/../src/a.ts',
    '/src/a.ts',
    'SRC/A.TS',
    'src\\a.ts',
  ])
    assert.equal(
      call('read_file', JSON.stringify({ path })),
      'refused: not a released file of this side',
      path,
    );
  assert.equal(
    call('read_file', '{"path":"src/a.ts","start_line":9}'),
    'refused: invalid line range',
  );
  assert.equal(call('search_code', '{"query":"thr"}'), 'src/a.ts:2: three');
  assert.equal(call('search_code', '{"query":"thr","commit":"base"}'), '(no hits)');
  assert.match(
    call('read_diff', '{}'),
    /changes:\nA \.git\/ \(withheld: candidate excluded\)\nA b\.md\nM src\/a\.ts\n\nomissions:\ncandidate:\.git\/ \(excluded\)/u,
  );
  assert.match(call('read_diff', '{"path":"src/a.ts"}'), /-two\n\+three/u);
  assert.equal(call('shell', '{}'), 'refused: unknown function');
  assert.equal(call('read_file', 'not json'), 'refused: invalid arguments');
  assert.equal(
    readFunctions(view, ['read_file']).call('list_files', '{}'),
    'refused: unknown function',
  );
});

test('a long answer stops at a whole line and names how to continue; every line stays reachable', async () => {
  const lines = Array.from({ length: 6000 }, (_, index) => `${index}:${'z'.repeat(80)}`);
  const view = await pair({}, { 'long.txt': `${lines.join('\n')}\n` });
  const { call } = readFunctions(view);
  let start = 1;
  const seen: string[] = [];
  for (;;) {
    const answer = call('read_file', JSON.stringify({ path: 'long.txt', start_line: start }));
    assert.ok(Buffer.byteLength(answer) <= 256 * 1024);
    const next = /\[continues: call again with start_line=(\d+)\]$/u.exec(answer);
    seen.push(...answer.split('\n').filter((line) => !line.startsWith('[continues')));
    if (!next) break;
    start = Number(next[1]);
  }
  assert.equal(seen.length, 6000);
  assert.equal(seen.at(-1), `6000: 5999:${'z'.repeat(80)}`);
});

// ---- Read profiles (REQ-CLIENT-009) ----

test('both clients and the API functions come from the one read profile', () => {
  const all = readProfiles(
    { denyPaths: ['/srv/keys/example', 'D:\\keys\\example'], allowedTools: [] },
    ['/work/live-repository'],
  );
  assert.deepEqual(all.functions, ['read_file', 'read_diff', 'list_files', 'search_code']);
  assert.deepEqual(all.claude.tools, ['Read', 'Glob', 'Grep']);
  // Codex: an allow-list in the adapter; the profile names what is denied in addition.
  assert.deepEqual(all.codex, {
    deny: ['/srv/keys/example', 'D:\\keys\\example', '/work/live-repository'],
    denyNames: ['.git', '.env*', '*.pem', '*.key', 'id_*'],
  });
  for (const rule of [
    'Read(//srv/keys/example/**)',
    'Read(//d/keys/example/**)',
    'Read(//work/live-repository/**)',
    'Read(**/.git/**)',
    'Read(**/.env*)',
  ])
    assert.ok(all.claude.deny.includes(rule), rule);
  const narrowed = readProfiles({ denyPaths: [], allowedTools: ['read'] }, []);
  assert.deepEqual(narrowed.functions, ['read_file', 'read_diff']);
  assert.deepEqual(narrowed.claude.tools, ['Read']);
  assert.equal(narrowed.codex, null, 'Codex cannot narrow its tools and is refused');
  for (const profile of [
    { denyPaths: [], allowedTools: ['bash'] },
    { denyPaths: ['relative/path'], allowedTools: [] },
    { denyPaths: ['/a/../b'], allowedTools: [] },
    { denyPaths: ['/a/*'], allowedTools: [] },
  ])
    assert.throws(() => readProfiles(profile, []), /read profile/u, JSON.stringify(profile));
  assert.deepEqual(claudeRules(all, '/tmp/view-1').allow, ['Read(//tmp/view-1/**)']);
});

test('the documented example configuration generates its read profiles', () => {
  const example = JSON.parse(
    readFileSync(new URL('../../../docs/examples/temrax.config.json', import.meta.url), 'utf8'),
  ) as { security: { readProfile: { denyPaths: string[]; allowedTools: string[] } } };
  const profiles = readProfiles(example.security.readProfile, []);
  assert.deepEqual(profiles.denyPaths, example.security.readProfile.denyPaths);
});

// ---- CLI checkout ----

test('a checkout holds exactly the released files, is read-only, and any change is detected', async (t) => {
  const view = await pair({ 'src/a.ts': 'one\n', '.env': 'X=1\n' }, { 'src/a.ts': 'two\n' });
  const checkout = await openCheckout(view, checkoutRoot());
  t.after(() => checkout.remove());
  assert.equal(readFileSync(join(checkout.path, 'candidate', 'src', 'a.ts'), 'utf8'), 'two\n');
  assert.equal(readFileSync(join(checkout.path, 'base', 'src', 'a.ts'), 'utf8'), 'one\n');
  assert.match(
    readFileSync(join(checkout.path, 'changes.txt'), 'utf8'),
    /base:\.env \(excluded\)/u,
  );
  assert.throws(() => writeFileSync(join(checkout.path, 'candidate', 'src', 'a.ts'), 'x'));
  assert.equal(await checkout.intact(), true);
  readFileSync(join(checkout.path, 'base', 'src', 'a.ts'));
  assert.equal(await checkout.intact(), true, 'a read changes nothing');
  chmodSync(join(checkout.path, 'base', 'src', 'a.ts'), 0o644);
  chmodSync(join(checkout.path, 'base', 'src', 'a.ts'), 0o444);
  assert.equal(await checkout.intact(), false, 'a mode change and its revert are detected');
});

test('a checkout moved away and back during the call is detected', async (t) => {
  const view = await pair({}, { 'a.txt': 'a\n' });
  const checkout = await openCheckout(view, checkoutRoot());
  t.after(() => checkout.remove());
  renameSync(checkout.path, `${checkout.path}-moved`);
  renameSync(`${checkout.path}-moved`, checkout.path);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await checkout.intact(), false);
});

test('a checkout root that is not canonical is refused; a removed checkout leaves nothing', async (t) => {
  const view = await pair({}, { 'a.txt': 'a\n' });
  await assert.rejects(openCheckout(view, 'relative'), /canonical/u);
  const checkout = await openCheckout(view, realpathSync.native(checkoutRoot()));
  await checkout.remove();
  assert.equal(await checkout.intact(), false);
  assert.throws(() => readFileSync(join(checkout.path, 'changes.txt')));
  t.diagnostic('removed');
});

test('an ancestor of the checkout moved away and back during the call is detected', async (t) => {
  const view = await pair({}, { 'a.txt': 'a\n' });
  const outer = join(checkoutRoot(), `outer-${process.pid}`);
  mkdirSync(join(outer, 'inner'), { recursive: true });
  const checkout = await openCheckout(view, join(outer, 'inner'));
  t.after(async () => {
    await checkout.remove();
    rmSync(outer, { recursive: true, force: true });
  });
  // Some hosts refuse to move a folder below which a watch is open; that refusal protects the
  // checkout as well. Where the move happens, it must be detected even after the restore.
  try {
    renameSync(outer, `${outer}-moved`);
  } catch (error) {
    assert.ok(['EPERM', 'EBUSY', 'EACCES'].includes((error as { code?: string }).code ?? ''));
    assert.equal(process.platform, 'win32');
    return;
  }
  renameSync(`${outer}-moved`, outer);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await checkout.intact(), false);
});
