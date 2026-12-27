import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  linkSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  checkRestrictedAccess,
  collectAccessEvidence,
  decideRestrictedAccess,
  nativePathFileSystem,
} from '../src/index.ts';
import type {
  AccessEvidence,
  AccessPolicy,
  AccessRequest,
  FileFacts,
  PathFileSystem,
} from '../src/index.ts';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-access-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ['notes', 'notes-copy', 'outside', '.git', 'metadata', 'credentials'])
    mkdirSync(join(root, directory));
  for (const file of [
    'notes/old.md',
    'notes/plain.txt',
    'outside/other.md',
    'notes-copy/other.md',
    '.git/HEAD',
    'metadata/HEAD',
    'credentials/material',
    'notes/.ENV.test',
    'notes/ID_FIXTURE',
    'notes/toy.key',
    'notes/toy.pem',
  ])
    writeFileSync(join(root, file), 'invented fixture');
  const policy: AccessPolicy = {
    writeDirectories: [join(root, 'notes')],
    keyFiles: [join(root, 'credentials/material')],
    gitMetadata: [join(root, 'metadata')],
  };
  const check = (path: string, operation: 'read' | 'write' = 'write', selected = policy) =>
    checkRestrictedAccess({ operation, path: join(root, path) }, selected);
  return { root, policy, check };
}

test('native path classes have an allowed twin and a structured refusal', async (t) => {
  const { root, check } = fixture(t);
  const allowed = ['notes/old.md', 'notes/new.md', 'notes/NEW.MD'];
  for (const path of allowed) assert.deepEqual(await check(path), { allowed: true }, path);
  const cases = [
    ['outside/other.md', 'outside_write_directories'],
    ['notes-copy/other.md', 'outside_write_directories'],
    ['notes/plain.txt', 'not_markdown'],
    ['notes', 'not_regular_file'],
    ['notes/missing/new.md', 'path_unresolved'],
    ['notes/.ENV.test', 'key_file'],
    ['notes/ID_FIXTURE', 'key_file'],
    ['notes/toy.key', 'key_file'],
    ['notes/toy.pem', 'key_file'],
    ['credentials/material', 'key_file'],
    ['.git/HEAD', 'git_metadata'],
    ['metadata/HEAD', 'git_metadata'],
  ] as const;
  for (const [path, reason] of cases)
    assert.deepEqual(await check(path), { allowed: false, reason }, path);
  assert.deepEqual(await check('outside/other.md', 'read'), { allowed: true });
  for (const path of ['notes/.ENV.test', 'notes/ID_FIXTURE', 'credentials/material'])
    assert.deepEqual(await check(path, 'read'), { allowed: false, reason: 'key_file' });
  for (const path of ['.git/HEAD', 'metadata/HEAD'])
    assert.deepEqual(await check(path, 'read'), { allowed: false, reason: 'git_metadata' });
  assert.deepEqual(await check('outside/absent.md', 'read'), {
    allowed: false,
    reason: 'path_unresolved',
  });
  assert.deepEqual(
    await check('notes/new.md', 'write', { writeDirectories: [], keyFiles: [], gitMetadata: [] }),
    { allowed: false, reason: 'outside_write_directories' },
  );
  assert.deepEqual(
    await check('notes/new.md', 'write', {
      writeDirectories: [join(root, 'absent')],
      keyFiles: [],
      gitMetadata: [],
    }),
    { allowed: false, reason: 'policy_unresolved' },
  );
});

test('native directory links use target identities for allowlists and exclusions', async (t) => {
  const { root, policy, check } = fixture(t);
  symlinkSync(join(root, 'notes'), join(root, 'alias'), 'junction');
  symlinkSync(join(root, 'outside'), join(root, 'notes/escape'), 'junction');
  symlinkSync(join(root, '.git'), join(root, 'notes/history'), 'junction');
  symlinkSync(join(root, 'metadata'), join(root, 'notes/records'), 'junction');
  assert.deepEqual(await check('alias/new.md'), { allowed: true });
  assert.deepEqual(await check('notes/escape/other.md'), {
    allowed: false,
    reason: 'outside_write_directories',
  });
  assert.deepEqual(await check('notes/history/HEAD', 'read'), {
    allowed: false,
    reason: 'git_metadata',
  });
  assert.deepEqual(await check('notes/records/HEAD', 'read'), {
    allowed: false,
    reason: 'git_metadata',
  });
  assert.deepEqual(
    await check('notes/new.md', 'write', { ...policy, writeDirectories: [join(root, 'alias')] }),
    { allowed: true },
  );
  const collected = await collectAccessEvidence(
    { operation: 'write', path: join(root, 'alias/new.md') },
    policy,
  );
  assert.equal(collected.resolved, true);
  if (collected.resolved) {
    const replay: AccessEvidence = JSON.parse(JSON.stringify(collected.evidence));
    assert.deepEqual(decideRestrictedAccess(replay), { allowed: true });
  }
});

test('hard links cannot turn a configured credential into a readable file or a writable alias', async (t) => {
  const { root, check } = fixture(t);
  linkSync(join(root, 'credentials/material'), join(root, 'notes/credential.md'));
  linkSync(join(root, 'outside/other.md'), join(root, 'notes/shared.md'));
  assert.deepEqual(await check('notes/credential.md', 'read'), {
    allowed: false,
    reason: 'key_file',
  });
  assert.deepEqual(await check('notes/shared.md'), { allowed: false, reason: 'multiple_links' });
  assert.deepEqual(await check('notes/old.md'), { allowed: true });
});

test(
  'native file links and dangling links are not treated as newly created Markdown',
  {
    skip:
      process.platform === 'win32'
        ? 'File symlink privilege is not assumed; native directory junctions are covered on Windows.'
        : false,
  },
  async (t) => {
    const { root, check } = fixture(t);
    symlinkSync(join(root, 'notes/plain.txt'), join(root, 'notes/disguised.md'));
    symlinkSync(join(root, 'notes/absent.md'), join(root, 'notes/dangling.md'));
    symlinkSync(join(root, 'notes/old.md'), join(root, 'notes/link.md'));
    symlinkSync(join(root, 'notes/old.md'), join(root, 'outside/link.md'));
    assert.deepEqual(await check('notes/disguised.md'), { allowed: false, reason: 'not_markdown' });
    assert.deepEqual(await check('notes/dangling.md'), {
      allowed: false,
      reason: 'path_unresolved',
    });
    assert.deepEqual(await check('notes/link.md'), { allowed: true });
    assert.deepEqual(await check('outside/link.md'), {
      allowed: false,
      reason: 'outside_write_directories',
    });
  },
);

test('a failed lstat is never interpreted as a missing final leaf', async (t) => {
  const { root, policy } = fixture(t);
  const path = join(root, 'notes/new.md');
  const failing: PathFileSystem = {
    ...nativePathFileSystem,
    lstat: async () => ({ status: 'failed' }),
  };
  assert.deepEqual(await checkRestrictedAccess({ operation: 'write', path }, policy, failing), {
    allowed: false,
    reason: 'path_unresolved',
  });
  assert.deepEqual(await checkRestrictedAccess({ operation: 'write', path }, policy), {
    allowed: true,
  });
  const dangling: PathFileSystem = {
    ...nativePathFileSystem,
    lstat: async () => ({
      status: 'found',
      value: { device: '1', inode: '2', links: '1', kind: 'link' },
    }),
  };
  assert.deepEqual(await checkRestrictedAccess({ operation: 'write', path }, policy, dangling), {
    allowed: false,
    reason: 'path_unresolved',
  });
});

const directory: FileFacts = {
  device: '7',
  inode: '9007199254740993',
  links: '1',
  kind: 'directory',
};
function windowsEvidence(): AccessEvidence {
  return {
    flavour: 'win32',
    request: { operation: 'write', path: 'T:\\allowed\\new.md' },
    target: {
      path: 'T:\\canonical\\new.md',
      entryPath: 'T:\\canonical\\new.md',
      facts: null,
      ancestors: [directory],
      entryAncestors: [directory],
    },
    writeDirectories: [directory],
    keyFiles: [],
    gitMetadata: [],
  };
}

test('pure replay preserves large identities and Windows semantics on every host', () => {
  const evidence = windowsEvidence();
  assert.deepEqual(decideRestrictedAccess(evidence), { allowed: true });
  assert.deepEqual(
    decideRestrictedAccess({
      ...evidence,
      writeDirectories: [{ device: '7', inode: '9007199254740992' }],
    }),
    { allowed: false, reason: 'outside_write_directories' },
  );
  assert.deepEqual(
    decideRestrictedAccess({ ...evidence, writeDirectories: [{ ...directory, device: '8' }] }),
    { allowed: false, reason: 'outside_write_directories' },
  );
  assert.deepEqual(
    decideRestrictedAccess({ ...evidence, request: { operation: 'read', path: 'T:\\.GIT\\HEAD' } }),
    { allowed: false, reason: 'git_metadata' },
  );
  assert.deepEqual(
    decideRestrictedAccess({
      ...evidence,
      request: { operation: 'read', path: 'T:\\allowed\\.ENV' },
    }),
    { allowed: false, reason: 'key_file' },
  );
});

test('Windows path forms refuse ambient drives, device namespaces and ambiguous names before lookup', async () => {
  let calls = 0;
  const filesystem: PathFileSystem = {
    flavour: 'win32',
    realpath: async () => {
      calls++;
      return { status: 'failed' };
    },
    stat: async () => {
      calls++;
      return { status: 'failed' };
    },
    lstat: async () => {
      calls++;
      return { status: 'failed' };
    },
  };
  const policy: AccessPolicy = { writeDirectories: [], keyFiles: [], gitMetadata: [] };
  for (const path of [
    'notes.md',
    '\\notes.md',
    'T:notes.md',
    '\\\\?\\T:\\notes.md',
    '\\\\.\\notes.md',
    'T:\\notes\\NUL.md',
    'T:\\notes\\COM1.md',
    'T:\\notes\\new.md.',
    'T:\\notes\\new.md ',
    'T:\\notes\\new.md:stream',
    'T:\\notes\\..\\new.md',
  ]) {
    assert.deepEqual(
      await checkRestrictedAccess({ operation: 'write', path }, policy, filesystem),
      { allowed: false, reason: 'invalid_path' },
      path,
    );
  }
  assert.equal(calls, 0);
  assert.deepEqual(
    await checkRestrictedAccess(
      { operation: 'delete', path: 'T:\\new.md' } as unknown as AccessRequest,
      policy,
      filesystem,
    ),
    { allowed: false, reason: 'invalid_request' },
  );
  assert.deepEqual(
    await checkRestrictedAccess({ operation: 'write', path: 'T:\\new.md' }, policy, filesystem),
    { allowed: false, reason: 'path_unresolved' },
  );
  assert.ok(calls > 0);
});

test('zero inode observations fail closed', async (t) => {
  const { root, policy } = fixture(t);
  const filesystem: PathFileSystem = {
    ...nativePathFileSystem,
    stat: async () => ({ status: 'found', value: { ...directory, inode: '0' } }),
  };
  assert.deepEqual(
    await checkRestrictedAccess(
      { operation: 'write', path: join(root, 'notes/new.md') },
      policy,
      filesystem,
    ),
    { allowed: false, reason: 'policy_unresolved' },
  );
});

test('collection snapshots the request before any asynchronous observation', async (t) => {
  const { root, policy } = fixture(t);
  const originalPath = join(root, 'notes/old.md');
  const request = { operation: 'write' as const, path: originalPath };
  const pending = collectAccessEvidence(request, policy);
  request.path = join(root, 'outside/other.md');
  const collected = await pending;
  assert.equal(collected.resolved, true);
  if (!collected.resolved) return;
  assert.equal(collected.evidence.request.path, originalPath);
  assert.deepEqual(decideRestrictedAccess(collected.evidence), { allowed: true });
  assert.deepEqual(await checkRestrictedAccess(request, policy), {
    allowed: false,
    reason: 'outside_write_directories',
  });
  request.path = join(root, 'notes/plain.txt');
  assert.equal(collected.evidence.request.path, originalPath);
  assert.deepEqual(decideRestrictedAccess(collected.evidence), { allowed: true });
});

test('a write requires both the resolved target and the requested entry parent to be allowed', () => {
  const evidence = windowsEvidence();
  assert.deepEqual(decideRestrictedAccess(evidence), { allowed: true });
  assert.deepEqual(
    decideRestrictedAccess({
      ...evidence,
      target: { ...evidence.target, entryAncestors: [{ ...directory, inode: '800' }] },
    }),
    { allowed: false, reason: 'outside_write_directories' },
  );
  assert.deepEqual(
    decideRestrictedAccess({
      ...evidence,
      target: { ...evidence.target, ancestors: [{ ...directory, inode: '800' }] },
    }),
    { allowed: false, reason: 'outside_write_directories' },
  );
});

test('an allowed target does not bypass exclusions on the resolved entry parent', () => {
  const evidence = windowsEvidence();
  assert.deepEqual(
    decideRestrictedAccess({
      ...evidence,
      target: { ...evidence.target, entryPath: 'T:\\canonical\\.git\\link.md' },
    }),
    { allowed: false, reason: 'git_metadata' },
  );
  const metadata = { device: '7', inode: '700' };
  assert.deepEqual(
    decideRestrictedAccess({
      ...evidence,
      gitMetadata: [metadata],
      target: { ...evidence.target, entryAncestors: [metadata, directory] },
    }),
    { allowed: false, reason: 'git_metadata' },
  );
});

test(
  'non-UTF-8 native paths cannot substitute the identity of a replacement-character directory',
  {
    skip:
      process.platform === 'win32'
        ? 'Raw POSIX filename bytes are not a Windows path representation.'
        : process.platform === 'darwin'
          ? 'The file system of macOS takes no name that is not UTF-8.'
          : false,
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'temrax-path-bytes-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const rawDirectory = Buffer.concat([Buffer.from(root + '/'), Buffer.from([0xff])]);
    const replacementDirectory = join(root, '\uFFFD');
    mkdirSync(rawDirectory);
    mkdirSync(replacementDirectory);
    const alias = join(root, 'alias');
    symlinkSync(rawDirectory, alias);
    const policy: AccessPolicy = { writeDirectories: [alias], keyFiles: [], gitMetadata: [] };
    assert.deepEqual(await nativePathFileSystem.realpath(alias), { status: 'failed' });
    assert.deepEqual(
      await checkRestrictedAccess(
        { operation: 'write', path: join(replacementDirectory, 'new.md') },
        policy,
      ),
      { allowed: false, reason: 'policy_unresolved' },
    );
    const representablePolicy = { ...policy, writeDirectories: [replacementDirectory] };
    assert.deepEqual(
      await checkRestrictedAccess(
        { operation: 'write', path: join(replacementDirectory, 'new.md') },
        representablePolicy,
      ),
      { allowed: true },
    );
    assert.deepEqual(
      await checkRestrictedAccess(
        { operation: 'write', path: join(alias, 'new.md') },
        representablePolicy,
      ),
      { allowed: false, reason: 'path_unresolved' },
    );
  },
);

test('ill-formed request and policy strings cannot select a replacement-character directory', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-input-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const permitted = join(root, '\uFFFD');
  mkdirSync(permitted);
  const policy: AccessPolicy = { writeDirectories: [permitted], keyFiles: [], gitMetadata: [] };
  const permittedRequest: AccessRequest = { operation: 'write', path: join(permitted, 'new.md') };
  assert.deepEqual(await checkRestrictedAccess(permittedRequest, policy), { allowed: true });
  for (const malformedName of ['\uD800', '\uDFFF']) {
    const malformed = join(root, malformedName);
    assert.deepEqual(
      await checkRestrictedAccess({ operation: 'write', path: join(malformed, 'new.md') }, policy),
      { allowed: false, reason: 'invalid_path' },
    );
    assert.deepEqual(
      await checkRestrictedAccess(permittedRequest, { ...policy, writeDirectories: [malformed] }),
      { allowed: false, reason: 'policy_unresolved' },
    );
    assert.deepEqual(
      await checkRestrictedAccess(permittedRequest, { ...policy, keyFiles: [malformed] }),
      { allowed: false, reason: 'policy_unresolved' },
    );
    assert.deepEqual(
      await checkRestrictedAccess(permittedRequest, { ...policy, gitMetadata: [malformed] }),
      { allowed: false, reason: 'policy_unresolved' },
    );
  }
});
