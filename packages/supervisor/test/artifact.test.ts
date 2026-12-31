// The helper as one versioned artifact per user and platform variant: provisioning, the job's
// artifact record, recovery by the recorded version and pruning. Store logic runs with an invented
// builder on every platform; the real supervisor cases run on Windows and Linux. Paths are the
// test's own.
import { freshHelperStore, privateTestFolder } from './support/helper-store.ts';
import { injected } from './support/inject.ts';
import assert from 'node:assert/strict';
import { plantLink } from '../../core/test/support/link-target.ts';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { inCommand } from '@temrax/core';
import {
  checkedHelper,
  helperStore,
  manifestDigest,
  provisionHelper,
  pruneHelpers,
  readArtifactRecord,
  recordedArtifact,
  releaseArtifact,
  useArtifact,
  variantFolder,
  versionKey,
  writeArtifactRecord,
} from '../src/artifact.ts';
import type { HelperBuilder } from '../src/artifact.ts';
import { nativeExecution } from '../src/execution.ts';
import { HelperFailure, recordFirstCause } from '../src/helper.ts';
import { hostSupervisor, identityProbe, jobArtifact, provisionCurrentHelper } from '../src/host.ts';
import { checkOwnedFolder, createOwnedFolder, ownFolder } from '../src/windows/folders.ts';
import { windowsBuilder } from '../src/windows/provision.ts';
import { checkPrivateFolder, posixBuilder } from '../src/posix/compiler.ts';

const windows = process.platform === 'win32';
const supported = { skip: !(windows || process.platform === 'linux') };
const realCheck = windows ? checkOwnedFolder : checkPrivateFolder;
const realCreate = windows ? createOwnedFolder : posixBuilder.createFolder;
const realOwn = windows ? ownFolder : posixBuilder.ownFolder;

const failure = (call: string) =>
  new HelperFailure({
    outcome: 'helper_start_failed',
    cause: {
      call,
      executable: 'invented-compiler',
      code: null,
      errno: null,
      status: 1,
      signal: null,
      detail: 'invented failure',
    },
    evidence: 'not_queried',
    policy: null,
  });

// An invented builder: its "helper" is random bytes; it counts builds and verifications.
function invented(
  identity = 'invented source 1',
  behaviour: { build?: 'fail' | 'partial'; verify?: 'fail' } = {},
) {
  const counts = { build: 0, verify: 0 };
  const builder: HelperBuilder = {
    variant: 'invented-x64',
    executable: 'helper.bin',
    identity: () => identity,
    createFolder: realCreate,
    ownFolder: realOwn,
    checkFolder: realCheck,
    build(temporary) {
      counts.build++;
      const file = join(temporary, 'helper.bin');
      writeFileSync(file, randomBytes(64));
      if (behaviour.build === 'partial') {
        writeFileSync(join(temporary, 'half-written'), 'x');
        throw failure('compile');
      }
      if (behaviour.build === 'fail') throw failure('compile');
      return file;
    },
    verify() {
      counts.verify++;
      if (behaviour.verify === 'fail') throw failure('verify');
    },
  };
  return { builder, counts };
}

const entries = (folder: string) => readdirSync(folder).sort();
// A refusal before any reservation: a helper failure of the call `provision` that keeps its reason.
const refusedWith = (detail: string) => (error: unknown) =>
  error instanceof HelperFailure &&
  error.record.outcome === 'helper_start_failed' &&
  error.record.cause.call === 'provision' &&
  error.record.cause.detail === detail;
// A builder of the invented variant for the checks of references and pruning.
const checker = invented().builder;

/** A builder of three files, and one that authorises other digests for the same files. */
function severalFiles() {
  const parts: Record<string, Buffer> = {
    'helper.bin': randomBytes(64),
    'helper.lib': randomBytes(64),
    'helper.cfg': Buffer.from('invented setting'),
  };
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const manifest = manifestDigest(
    Object.entries(parts).map(([name, bytes]) => ({ name, sha256: sha(bytes) })),
  );
  const several = (authorised: string[]): HelperBuilder => ({
    ...invented('invented several files').builder,
    files: Object.keys(parts),
    authorised,
    build(temporary) {
      for (const [name, bytes] of Object.entries(parts))
        writeFileSync(join(temporary, name), bytes);
      return join(temporary, 'helper.bin');
    },
  });
  return { manifest, several, builder: several([manifest]) };
}

test(
  'one version per variant and key is built once and reused; another key sits beside it',
  supported,
  (t) => {
    freshHelperStore(t);
    const first = invented();
    const a = provisionHelper(first.builder);
    const b = provisionHelper(first.builder);
    assert.deepEqual(a, b);
    assert.deepEqual(first.counts, { build: 1, verify: 1 });
    const variant = variantFolder(first.builder);
    assert.equal(variant, join(helperStore(), 'invented-x64'));
    assert.equal(a.path, join(variant, versionKey(first.builder), 'helper.bin'));
    assert.deepEqual(entries(join(variant, a.key)), ['helper.bin', 'sha256']);
    const before = { bytes: readFileSync(a.path), time: statSync(a.path).mtimeMs };
    // Another source or compiler is another version, side by side; the first is never rewritten.
    const second = invented('invented source 2');
    const c = provisionHelper(second.builder);
    assert.notEqual(c.key, a.key);
    assert.deepEqual(entries(variant), [a.key, c.key].sort());
    assert.deepEqual(readFileSync(a.path), before.bytes);
    assert.equal(statSync(a.path).mtimeMs, before.time);
  },
);

test(
  'a failed build is recorded and answers later provisions; a good build publishes',
  supported,
  (t) => {
    for (const behaviour of [
      { build: 'fail' },
      { build: 'partial' },
      { verify: 'fail' },
    ] as const) {
      freshHelperStore(t);
      const { builder, counts } = invented('invented source', behaviour);
      const variant = variantFolder(builder);
      const key = versionKey(builder);
      assert.throws(() => provisionHelper(builder), HelperFailure);
      // Nothing published, the half-built file never became a version, no temporary folder stays.
      assert.deepEqual(entries(variant), ['failed-' + key]);
      const recorded = (error: unknown) =>
        error instanceof HelperFailure &&
        error.record.cause.call === (behaviour.build === undefined ? 'verify' : 'compile');
      assert.throws(() => provisionHelper(builder), recorded);
      // Not rebuilt: the recorded failure is the answer.
      assert.equal(counts.build, 1);
    }
    freshHelperStore(t);
    const good = invented('invented source');
    provisionHelper(good.builder);
    assert.deepEqual(entries(variantFolder(good.builder)), [versionKey(good.builder)]);
  },
);

test(
  'a partial, changed or linked version is refused and never rebuilt in place',
  supported,
  (t) => {
    const damages: [string, (version: string) => void][] = [
      ['missing digest', (version) => rmSync(join(version, 'sha256'))],
      ['missing helper', (version) => rmSync(join(version, 'helper.bin'))],
      ['changed helper', (version) => writeFileSync(join(version, 'helper.bin'), 'invented other')],
      [
        'digest of another form',
        (version) => writeFileSync(join(version, 'sha256'), 'AB'.repeat(32)),
      ],
    ];
    for (const [, damage] of damages) {
      freshHelperStore(t);
      const { builder, counts } = invented();
      const artifact = provisionHelper(builder);
      const version = join(variantFolder(builder), artifact.key);
      damage(version);
      const left = entries(version);
      assert.throws(() => provisionHelper(builder), refusedWith('invalid-helper-artifact'));
      assert.equal(counts.build, 1);
      assert.deepEqual(entries(version), left);
    }
    // A version folder that is a link to a complete version elsewhere is refused too.
    freshHelperStore(t);
    const { builder } = invented();
    const artifact = provisionHelper(builder);
    const variant = variantFolder(builder);
    const elsewhere = join(helperStore(), 'elsewhere');
    execFileSync(process.execPath, [
      '-e',
      `require('node:fs').renameSync(process.argv[1], process.argv[2])`,
      join(variant, artifact.key),
      elsewhere,
    ]);
    symlinkSync(elsewhere, join(variant, artifact.key), windows ? 'junction' : 'dir');
    assert.throws(() => provisionHelper(builder), refusedWith('invalid-helper-artifact'));
  },
);

test(
  'a helper of several files is exactly its files: a changed, added or missing one, or an unauthorised digest, never runs',
  supported,
  (t) => {
    freshHelperStore(t);
    const { manifest, several, builder } = severalFiles();
    const artifact = provisionHelper(builder);
    assert.equal(artifact.sha256, manifest);
    const version = dirname(artifact.path);
    assert.deepEqual(entries(version), ['helper.bin', 'helper.cfg', 'helper.lib', 'sha256']);
    assert.equal(checkedHelper(artifact, builder), artifact.path);
    // Each damage is refused by the one check and by provisioning; undone, the version runs again.
    const damages: [string, () => () => void][] = [
      [
        'changed',
        () => {
          const path = join(version, 'helper.lib');
          const bytes = readFileSync(path);
          writeFileSync(path, Buffer.concat([bytes, Buffer.from('x')]));
          return () => writeFileSync(path, bytes);
        },
      ],
      [
        'added',
        () => {
          const path = join(version, 'extra.dll');
          writeFileSync(path, 'x');
          return () => rmSync(path);
        },
      ],
      [
        'missing',
        () => {
          const path = join(version, 'helper.cfg');
          const bytes = readFileSync(path);
          rmSync(path);
          return () => writeFileSync(path, bytes);
        },
      ],
    ];
    for (const [what, damage] of damages) {
      const undo = damage();
      assert.throws(() => checkedHelper(artifact, builder), /artifact-unavailable/, what);
      assert.throws(() => provisionHelper(builder), refusedWith('invalid-helper-artifact'), what);
      undo();
      assert.equal(checkedHelper(artifact, builder), artifact.path, what);
    }
    // A version the installed release does not authorise never runs, though its files are intact.
    assert.throws(() => checkedHelper(artifact, several(['f'.repeat(64)])), /artifact-unavailable/);
  },
);

test(
  'a command reads a version once to provision and to use it; the next command notices what changed',
  supported,
  async (t) => {
    freshHelperStore(t);
    // Where the folders are checked together, provisioning reads a standing version only once.
    const builder: HelperBuilder = { ...severalFiles().builder, checkFolders: () => {} };
    const standing = provisionHelper(builder);
    const file = join(dirname(standing.path), 'helper.lib');
    const intact = readFileSync(file);
    await inCommand(async () => {
      assert.deepEqual(provisionHelper(builder), standing);
      writeFileSync(file, 'other');
      assert.equal(checkedHelper(standing, builder), standing.path);
    });
    const refused = refusedWith('invalid-helper-artifact');
    await inCommand(async () => assert.throws(() => provisionHelper(builder), refused));
    writeFileSync(file, intact);
    await inCommand(async () => assert.deepEqual(provisionHelper(builder), standing));
  },
);

test(
  'a command reads a version of several files once; the next command notices what changed',
  supported,
  async (t) => {
    freshHelperStore(t);
    const { builder } = severalFiles();
    const artifact = provisionHelper(builder);
    const file = join(dirname(artifact.path), 'helper.lib');
    const intact = readFileSync(file);
    const runs = () => assert.equal(checkedHelper(artifact, builder), artifact.path);
    const refuses = () => assert.throws(() => checkedHelper(artifact, builder), /unavailable/);
    await inCommand(async () => {
      // A version that does not pass is looked at again.
      writeFileSync(file, 'other');
      refuses();
      writeFileSync(file, intact);
      runs();
      writeFileSync(file, 'other');
      runs();
      // One that was taken away is never named as standing.
      rmSync(join(dirname(artifact.path), 'sha256'));
      refuses();
      writeFileSync(join(dirname(artifact.path), 'sha256'), artifact.sha256);
      runs();
    });
    await inCommand(async () => refuses());
    refuses();
    writeFileSync(file, intact);
    await inCommand(async () => runs());
  },
);

test('two concurrent provisions give one usable version', supported, async (t) => {
  const store = freshHelperStore(t);
  const go = join(store, 'go');
  const script = [
    `const { provisionHelper } = await import(${JSON.stringify(new URL('../src/artifact.ts', import.meta.url).href)});`,
    `const { checkOwnedFolder, createOwnedFolder, ownFolder } = await import(${JSON.stringify(new URL('../src/windows/folders.ts', import.meta.url).href)});`,
    `const { checkPrivateFolder, posixBuilder } = await import(${JSON.stringify(new URL('../src/posix/compiler.ts', import.meta.url).href)});`,
    `const fs = await import('node:fs'); const path = await import('node:path'); const crypto = await import('node:crypto');`,
    `while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 5));`,
    `const builder = { variant: 'invented-x64', executable: 'helper.bin', identity: () => 'concurrent',`,
    ` createFolder: process.platform === 'win32' ? createOwnedFolder : posixBuilder.createFolder,`,
    ` ownFolder: process.platform === 'win32' ? ownFolder : posixBuilder.ownFolder,`,
    ` checkFolder: process.platform === 'win32' ? checkOwnedFolder : checkPrivateFolder,`,
    ` build(dir) { const f = path.join(dir, 'helper.bin'); fs.writeFileSync(f, crypto.randomBytes(64)); const until = Date.now() + 200; while (Date.now() < until); return f; },`,
    ` verify() {} };`,
    `process.stdout.write(JSON.stringify(provisionHelper(builder)));`,
  ].join('\n');
  const runs = [0, 1, 2].map(
    () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          stdio: ['ignore', 'pipe', 'inherit'],
          windowsHide: true,
        });
        let out = '';
        child.stdout.on('data', (chunk) => (out += chunk));
        child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error('exit ' + code))));
      }),
  );
  writeFileSync(go, '');
  const answers = (await Promise.all(runs)).map((text) => JSON.parse(text));
  assert.equal(new Set(answers.map((answer) => JSON.stringify(answer))).size, 1);
  const variant = join(store, 'invented-x64');
  assert.deepEqual(entries(variant), [answers[0].key]);
  assert.equal(recordedArtifact(answers[0]), answers[0].path);
});

test(
  'the store refuses a folder others may write and a redirected one; a private one passes',
  supported,
  (t) => {
    const store = privateTestFolder('temrax-helper-store-');
    t.after(() => rmSync(store, { recursive: true, force: true }));
    const open = join(store, 'open');
    mkdirSync(open);
    if (windows)
      execFileSync(
        join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
        [open, '/grant', '*S-1-1-0:(OI)(CI)M'],
        {
          stdio: 'ignore',
          windowsHide: true,
        },
      );
    else chmodSync(open, 0o777);
    const previous = process.env.TEMRAX_HELPER_STORE;
    t.after(() => {
      process.env.TEMRAX_HELPER_STORE = previous;
    });
    process.env.TEMRAX_HELPER_STORE = open;
    assert.throws(() => provisionHelper(invented().builder));
    assert.equal(existsSync(join(open, 'invented-x64')), false);
    const linked = join(store, 'linked');
    const target = join(store, 'target');
    mkdirSync(target);
    symlinkSync(target, linked, windows ? 'junction' : 'dir');
    process.env.TEMRAX_HELPER_STORE = linked;
    assert.throws(() => provisionHelper(invented().builder));
    for (const value of ['relative-folder', [store, 'x', '..', 'private'].join(sep)]) {
      process.env.TEMRAX_HELPER_STORE = value;
      assert.throws(() => helperStore(), /invalid-helper-store/);
    }
    process.env.TEMRAX_HELPER_STORE = join(store, 'private');
    assert.ok(existsSync(provisionHelper(invented().builder).path));
    // A store the supervisor creates below a folder others may write gets its own private access:
    // it passes the same check that refuses the existing open folder above.
    process.env.TEMRAX_HELPER_STORE = join(open, 'created', 'helpers');
    assert.ok(existsSync(provisionHelper(invented().builder).path));
    assert.throws(() => realCheck(open));
    realCheck(join(open, 'created'));
  },
);

test(
  'a job records its version exactly; another form or a changed file is refused',
  supported,
  (t) => {
    freshHelperStore(t);
    const artifact = provisionHelper(invented().builder);
    const folder = privateTestFolder('temrax-artifact-record-');
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    assert.equal(readArtifactRecord(folder), undefined);
    writeArtifactRecord(folder, artifact);
    const record = readArtifactRecord(folder)!;
    assert.deepEqual(record, { path: artifact.path, sha256: artifact.sha256 });
    assert.equal(recordedArtifact(record), artifact.path);
    assert.throws(
      () => recordedArtifact({ ...record, sha256: 'ab'.repeat(32) }),
      /artifact-unavailable/,
    );
    for (const text of [
      JSON.stringify({ ...record, extra: 1 }),
      JSON.stringify({ path: 'relative', sha256: record.sha256 }),
      JSON.stringify({ path: record.path, sha256: record.sha256.toUpperCase() }),
      JSON.stringify([record.path, record.sha256]),
      'not json',
    ]) {
      writeFileSync(join(folder, 'artifact'), text);
      assert.throws(() => readArtifactRecord(folder), /record-unreadable/);
    }
  },
);

// A published reservation in `folder` as each platform's supervisor writes its request record.
function reserve(folder: string, form: 'windows' | 'linux', token = randomUUID()): string {
  mkdirSync(folder);
  const id = randomUUID();
  writeFileSync(
    join(folder, 'request'),
    form === 'windows'
      ? [id, token, 'invented-fingerprint', '4242', '133000000000000000'].join('\n')
      : JSON.stringify({ id, token, command: 'invented', parent: { pid: 4242, created: 'x' } }),
  );
  return token;
}

// A job directory with one generation that references `artifact` as a job would.
function referencingJob(t: TestContext, artifact: ReturnType<typeof provisionHelper>) {
  const jobs = privateTestFolder('temrax-artifact-job-');
  t.after(() => rmSync(jobs, { recursive: true, force: true }));
  const token = randomUUID();
  const generation = join(jobs, 'generation-1');
  useArtifact(artifact, generation, token, checker);
  mkdirSync(generation);
  return { jobs, token, generation };
}

test('pruning removes only versions no live job references', supported, (t) => {
  freshHelperStore(t);
  const old = provisionHelper(invented('invented old').builder);
  const ended = provisionHelper(invented('invented ended').builder);
  const unused = provisionHelper(invented('invented unused').builder);
  const current = provisionHelper(invented('invented current').builder);
  const variant = variantFolder(invented().builder);
  const live = referencingJob(t, old);
  const finished = referencingJob(t, ended);
  // A job whose directory holds a later reservation of another job no longer needs its version.
  reserve(join(finished.jobs, 'generation-2'), 'windows');
  // A job that ended (its receipt written) and is still the latest in its directory keeps it: its
  // inspection and the next start's check run the recorded version.
  const lastVersion = provisionHelper(invented('invented latest').builder);
  const latest = referencingJob(t, lastVersion);
  writeFileSync(join(latest.generation, 'receipt'), latest.token + '\nconfirmed-end');
  // A starting job (its generation not reserved yet) keeps its version too.
  const starting = provisionHelper(invented('invented starting').builder);
  const jobs = privateTestFolder('temrax-artifact-job-');
  t.after(() => rmSync(jobs, { recursive: true, force: true }));
  useArtifact(starting, join(jobs, 'generation-1'), randomUUID(), checker);
  // Versions younger than the pruning age stay whatever references them.
  assert.deepEqual(pruneHelpers(variant, current.key, checker), []);
  const removed = pruneHelpers(variant, current.key, checker, 0);
  assert.deepEqual(removed.sort(), [ended.key, unused.key].sort());
  assert.deepEqual(
    entries(variant).filter((name) => /^[0-9a-f]{64}$/.test(name)),
    [old.key, current.key, starting.key, lastVersion.key].sort(),
  );
  // The ended job's reference is gone; the live ones stay.
  assert.equal(readdirSync(join(variant, 'refs')).length, 3);
  // Once the live job's directory is gone, its version goes too.
  rmSync(live.jobs, { recursive: true, force: true });
  assert.deepEqual(pruneHelpers(variant, current.key, checker, 0), [old.key]);
  assert.ok(existsSync(starting.path));
  // An unreadable reference keeps every version.
  writeFileSync(join(variant, 'refs', randomUUID()), 'not json');
  rmSync(join(jobs), { recursive: true, force: true });
  assert.deepEqual(pruneHelpers(variant, current.key, checker, 0), []);
  assert.ok(existsSync(starting.path));
});

test(
  'pruning compares whole milliseconds: age 0 prunes at once, a positive age keeps',
  supported,
  (t) => {
    freshHelperStore(t);
    const current = provisionHelper(invented('invented current').builder);
    const variant = variantFolder(checker);
    // A version provisioned at an instant with a fraction of a millisecond, and a clock injected
    // as the whole millisecond of that instant: no timing luck, no real clock.
    const published = (label: string, instantMs: number) => {
      const version = provisionHelper(invented(label).builder);
      const instantSeconds = instantMs / 1000;
      utimesSync(join(variant, version.key), instantSeconds, instantSeconds);
      return { version, whole: Math.floor(lstatSync(join(variant, version.key)).mtimeMs) };
    };
    const instant = 1_700_000_000_000.6;
    const cases: {
      label: string;
      clock: (whole: number) => number;
      minimum: number;
      pruned: boolean;
    }[] = [
      { label: 'same millisecond, minimum 0', clock: (w) => w, minimum: 0, pruned: true },
      { label: 'same millisecond, minimum 1', clock: (w) => w, minimum: 1, pruned: false },
      { label: 'one below the minimum', clock: (w) => w + 999, minimum: 1000, pruned: false },
      { label: 'exactly the minimum', clock: (w) => w + 1000, minimum: 1000, pruned: true },
      {
        label: 'time ahead of the clock, minimum 0',
        clock: (w) => w - 5000,
        minimum: 0,
        pruned: true,
      },
      {
        label: 'time ahead of the clock, minimum 1',
        clock: (w) => w - 5000,
        minimum: 1,
        pruned: false,
      },
    ];
    for (const { label, clock, minimum, pruned } of cases) {
      const { version, whole } = published(`invented ${label}`, instant);
      const removed = pruneHelpers(variant, current.key, checker, minimum, clock(whole));
      assert.equal(removed.includes(version.key), pruned, label);
      assert.equal(existsSync(join(variant, version.key)), !pruned, label);
      // Each case stands alone: a kept version is removed by hand, so that no later provisioning
      // (whose own pruning reads the real clock) or injected call depends on it.
      rmSync(join(variant, version.key), { recursive: true, force: true });
    }
    const versions = () => entries(variant).filter((name) => /^[0-9a-f]{64}$/.test(name));
    assert.deepEqual(versions(), [current.key]);
    // Never a version a live job references, whatever the age.
    const referenced = published('invented referenced', instant);
    const live = referencingJob(t, referenced.version);
    assert.deepEqual(pruneHelpers(variant, current.key, checker, 0, referenced.whole), []);
    assert.ok(existsSync(join(variant, referenced.version.key)));
    rmSync(live.jobs, { recursive: true, force: true });
  },
);

test(
  'a version moved aside by a pruning is put back, not rebuilt; a released start leaves no reference',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder, counts } = invented();
    const artifact = provisionHelper(builder);
    const variant = variantFolder(builder);
    execFileSync(process.execPath, [
      '-e',
      `require('node:fs').renameSync(process.argv[1], process.argv[2])`,
      join(variant, artifact.key),
      join(variant, `retired-${artifact.key}-${randomUUID()}`),
    ]);
    assert.deepEqual(provisionHelper(builder), artifact);
    assert.equal(counts.build, 1);
    const token = randomUUID();
    useArtifact(artifact, join(variant, 'no-job', 'generation-1'), token, checker);
    assert.ok(existsSync(join(variant, 'refs', token)));
    releaseArtifact(artifact, token);
    assert.equal(existsSync(join(variant, 'refs', token)), false);
    // A version changed after provisioning is refused at registration, and leaves no reference.
    writeFileSync(artifact.path, 'invented other');
    const other = randomUUID();
    assert.throws(
      () => useArtifact(artifact, join(variant, 'no-job', 'generation-1'), other, checker),
      refusedWith('artifact-unavailable'),
    );
    assert.equal(existsSync(join(variant, 'refs', other)), false);
  },
);

// The real supervisor: jobs record the version they start with and share it; their state stays
// their own.

const job = (cwd: string, script = 'process.stdout.write("ran")') => ({
  executable: process.execPath,
  cwd,
  args: ['-e', script],
  env: {},
  input: '',
});

test(
  'jobs in two job directories share one version and record it; their first causes stay apart',
  supported,
  async (t) => {
    const store = freshHelperStore(t);
    const one = privateTestFolder('temrax-artifact-jobs-');
    const two = privateTestFolder('temrax-artifact-jobs-');
    t.after(() => {
      rmSync(one, { recursive: true, force: true, maxRetries: 5 });
      rmSync(two, { recursive: true, force: true, maxRetries: 5 });
    });
    const first = await nativeExecution(one)(job(one));
    const second = await nativeExecution(two)(job(two));
    assert.equal(first.confirmedEnd && second.confirmedEnd, true);
    const current = provisionCurrentHelper();
    for (const folder of [one, two]) {
      const ticket = hostSupervisor.recover(folder)!;
      assert.deepEqual(jobArtifact(ticket), { path: current.path, sha256: current.sha256 });
    }
    // One version in the store; no job directory holds a helper of its own.
    const variant = join(store, windows ? windowsBuilder.variant : `linux-${process.arch}`);
    assert.deepEqual(
      entries(variant).filter((name) => /^[0-9a-f]{64}$/.test(name)),
      [current.key],
    );
    for (const folder of [one, two])
      assert.deepEqual(
        entries(folder).filter((name) => /^(compiler|keeper)-/.test(name)),
        [],
      );
    // A first cause recorded for one job is that job's alone.
    recordFirstCause(join(one, 'generation-1'), failure('stream').record);
    assert.equal(existsSync(join(two, 'generation-1', 'helper-failure')), false);
  },
);

test(
  'Windows recovery runs the recorded version: a changed one leaves the end unproven and blocks',
  { skip: !windows },
  async (t) => {
    freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-recover-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const done = await nativeExecution(folder)(job(folder));
    assert.equal(done.confirmedEnd, true);
    const ticket = hostSupervisor.recover(folder)!;
    // Another store with no version: inspection runs the recorded one and provisions nothing.
    const other = freshHelperStore(t);
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
    assert.deepEqual(readdirSync(other), []);
    // A fresh process (a restarted supervisor) reads the same record.
    const fresh = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { hostSupervisor } = await import(${JSON.stringify(new URL('../src/host.ts', import.meta.url).href)});` +
          `const t = hostSupervisor.recover(process.argv[1]); process.stdout.write(hostSupervisor.inspect(t).state);`,
        folder,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(fresh, 'confirmed-end');
    // The recorded version changed: never run, never replaced by another; the directory blocks.
    const record = jobArtifact(ticket)!;
    const bytes = readFileSync(record.path);
    writeFileSync(record.path, Buffer.concat([bytes, Buffer.from('invented')]));
    assert.deepEqual(hostSupervisor.inspect(ticket), {
      state: 'unconfirmed',
      reason: 'artifact-unavailable',
    });
    await assert.rejects(
      hostSupervisor.start(folder, { executable: process.execPath, cwd: folder, args: ['-e', ''] }),
      /occupied/,
    );
    writeFileSync(record.path, bytes);
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
    const next = await nativeExecution(folder)(job(folder));
    assert.equal(next.confirmedEnd, true);
  },
);

test(
  'Linux keepers run from the recorded version; recovery reads the job record',
  { skip: process.platform !== 'linux' },
  async (t) => {
    freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-recover-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const ticket = await hostSupervisor.start(folder, {
      executable: process.execPath,
      cwd: folder,
      args: [
        '-e',
        `const { existsSync } = require('node:fs');
         const end = Date.now() + 60_000;
         function wait() {
           if (existsSync('release')) return;
           if (Date.now() >= end) process.exit(1);
           setTimeout(wait, 25);
         }
         wait();`,
      ],
    });
    try {
      const keeper = readFileSync(join(folder, 'generation-1', 'keeper'), 'utf8').split('\n');
      const record = jobArtifact(ticket)!;
      assert.equal(readFileSync(`/proc/${keeper[1]}/exe`).equals(readFileSync(record.path)), true);
      assert.equal(
        execFileSync('readlink', [`/proc/${keeper[1]}/exe`], { encoding: 'utf8' }).trim(),
        record.path,
      );
      // Another store: the running job is still answered from its own records.
      freshHelperStore(t);
      assert.equal(hostSupervisor.inspect(ticket).state, 'running');
    } finally {
      writeFileSync(join(folder, 'release'), '');
    }
    const until = Date.now() + 120_000;
    while (hostSupervisor.inspect(ticket).state !== 'confirmed-end' && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const ended = hostSupervisor.inspect(ticket);
    assert.equal(ended.state, 'confirmed-end');
    assert.equal(ended.exitCode, 0, 'the job must see the release before its guard expires');
  },
);

test(
  'Windows: a generation reserved before artifacts were recorded is inspected with the current version',
  { skip: !windows },
  async (t) => {
    freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-legacy-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const done = await nativeExecution(folder)(job(folder));
    assert.equal(done.confirmedEnd, true);
    rmSync(join(folder, 'generation-1', 'artifact'));
    const ticket = hostSupervisor.recover(folder)!;
    assert.equal(jobArtifact(ticket), undefined);
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
  },
);

// A job directory whose last job ran the keeper compiled at run time, as every Windows job did
// before the Python keeper: its record names `win32-x64/<key>/keeper.exe`, which no longer exists.
function recordRetiredKeeper(store: string, folder: string, generation: number): void {
  const file = join(folder, 'generation-' + generation, 'artifact');
  const path = join(store, 'win32-x64', 'a'.repeat(64), 'keeper.exe');
  writeFileSync(file, JSON.stringify({ path, sha256: 'b'.repeat(64) }));
}

test(
  'Windows: a directory whose last job ran the retired compiled keeper takes the next job',
  { skip: !windows },
  async (t) => {
    const store = freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-retired-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const done = await nativeExecution(folder)(job(folder));
    assert.equal(done.confirmedEnd, true);
    recordRetiredKeeper(store, folder, 1);
    const ticket = hostSupervisor.recover(folder)!;
    assert.equal(basename(jobArtifact(ticket)!.path), 'keeper.exe');
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
    const next = await nativeExecution(folder)(job(folder));
    assert.equal(next.confirmedEnd, true);
    assert.equal(existsSync(join(store, 'win32-x64')), false, 'no compiled keeper is provisioned');
  },
);

test(
  'Windows: a running job recorded with the retired compiled keeper stays running until its end',
  { skip: !windows },
  async (t) => {
    const store = freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-retired-running-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const ticket = await hostSupervisor.start(folder, {
      executable: process.execPath,
      cwd: folder,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
    });
    recordRetiredKeeper(store, folder, ticket.generation);
    assert.equal(hostSupervisor.inspect(ticket).state, 'running');
    await assert.rejects(
      hostSupervisor.start(folder, { executable: process.execPath, cwd: folder, args: ['-e', ''] }),
      /occupied/,
    );
    hostSupervisor.cancel(ticket);
    const until = Date.now() + 120_000;
    while (hostSupervisor.inspect(ticket).state !== 'confirmed-end' && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
    const next = await nativeExecution(folder)(job(folder));
    assert.equal(next.confirmedEnd, true);
  },
);

test(
  'Windows: a pruning keeps the version of the latest job in a directory; the next start runs',
  { skip: !windows },
  async (t) => {
    freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-pruned-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const done = await nativeExecution(folder)(job(folder));
    assert.equal(done.confirmedEnd, true);
    const ticket = hostSupervisor.recover(folder)!;
    const record = jobArtifact(ticket)!;
    const version = dirname(record.path);
    const variant = dirname(version);
    // Another version is current (a compiler update, another installed Temrax): the ended job's
    // version is old, yet its inspection and the next start's check still run it.
    const other = 'f'.repeat(64);
    assert.deepEqual(pruneHelpers(variant, other, windowsBuilder, 0), []);
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
    const next = await nativeExecution(folder)(job(folder));
    assert.equal(next.confirmedEnd, true);
    assert.deepEqual(pruneHelpers(variant, other, windowsBuilder, 0), []);
    // Once the job directory is gone, no job references the version and it goes.
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    assert.deepEqual(pruneHelpers(variant, other, windowsBuilder, 0), [basename(version)]);
    assert.equal(existsSync(version), false);
  },
);

test(
  'Windows: a recorded version outside a checked store is never run; the end stays unproven',
  { skip: !windows },
  async (t) => {
    freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-foreign-');
    const elsewhere = privateTestFolder('temrax-artifact-elsewhere-');
    t.after(() => {
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
      rmSync(elsewhere, { recursive: true, force: true, maxRetries: 5 });
    });
    const done = await nativeExecution(folder)(job(folder));
    assert.equal(done.confirmedEnd, true);
    const ticket = hostSupervisor.recover(folder)!;
    const record = jobArtifact(ticket)!;
    const file = join(folder, 'generation-1', 'artifact');
    const original = readFileSync(file);
    // The same bytes outside the store's version form, and in that form below a folder others may
    // write: neither is run, and the job's end stays unproven.
    const loose = join(elsewhere, basename(record.path));
    copyFileSync(record.path, loose);
    const open = join(elsewhere, 'open');
    const placed = join(open, windowsBuilder.variant, basename(dirname(record.path)), 'python.exe');
    mkdirSync(dirname(placed), { recursive: true });
    copyFileSync(record.path, placed);
    execFileSync(
      join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
      [open, '/grant', '*S-1-1-0:(OI)(CI)M', '/T'],
      { stdio: 'ignore', windowsHide: true },
    );
    for (const [path, reason] of [
      [loose, 'artifact-unavailable'],
      [placed, 'helper-failed'],
    ] as const) {
      writeFileSync(file, JSON.stringify({ path, sha256: record.sha256 }));
      const state = hostSupervisor.inspect(ticket);
      assert.equal(state.state, 'unconfirmed');
      assert.equal(state.state === 'unconfirmed' && state.reason, reason);
      await assert.rejects(
        hostSupervisor.start(folder, {
          executable: process.execPath,
          cwd: folder,
          args: ['-e', ''],
        }),
        /occupied/,
      );
    }
    // The job's own record: its confirmed end again.
    writeFileSync(file, original);
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
  },
);

test(
  'a recorded failed build answers before a version a concurrent build published',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder, counts } = invented();
    const artifact = provisionHelper(builder);
    assert.deepEqual(provisionHelper(builder), artifact);
    // A concurrent build of the same version failed and recorded it: that failure is the answer.
    const failed = join(variantFolder(builder), 'failed-' + artifact.key);
    mkdirSync(failed);
    recordFirstCause(failed, failure('verify').record);
    assert.throws(
      () => provisionHelper(builder),
      (error) => error instanceof HelperFailure && error.record.cause.call === 'verify',
    );
    assert.equal(counts.build, 1);
    // Once the operator removes the record, the published version answers again; nothing is built.
    rmSync(failed, { recursive: true });
    assert.deepEqual(provisionHelper(builder), artifact);
    assert.equal(counts.build, 1);
  },
);

test(
  'a reference folder others may write refuses the use; a private one takes it',
  supported,
  (t) => {
    freshHelperStore(t);
    const artifact = provisionHelper(invented().builder);
    const references = join(variantFolder(checker), 'refs');
    mkdirSync(references);
    if (windows)
      execFileSync(
        join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
        [references, '/grant', '*S-1-1-0:(OI)(CI)M'],
        { stdio: 'ignore', windowsHide: true },
      );
    else chmodSync(references, 0o777);
    const token = randomUUID();
    assert.throws(() =>
      useArtifact(artifact, join(references, 'no-job', 'generation-1'), token, checker),
    );
    assert.equal(existsSync(join(references, token)), false);
    // The same store with a private reference folder.
    freshHelperStore(t);
    const other = provisionHelper(invented().builder);
    useArtifact(other, join(helperStore(), 'no-job', 'generation-1'), token, checker);
    assert.ok(existsSync(join(variantFolder(checker), 'refs', token)));
  },
);

test(
  'test processes never use a store the environment names; a parent test store is kept',
  supported,
  (t) => {
    const operator = privateTestFolder('temrax-operator-store-');
    t.after(() => rmSync(operator, { recursive: true, force: true }));
    const support = new URL('./support/helper-store.ts', import.meta.url).href;
    const storeOf = (environment: NodeJS.ProcessEnv) =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `await import(${JSON.stringify(support)}); process.stdout.write(process.env.TEMRAX_HELPER_STORE);`,
        ],
        { encoding: 'utf8', windowsHide: true, env: environment },
      );
    const own = storeOf({
      ...process.env,
      TEMRAX_HELPER_STORE: operator,
      TEMRAX_TEST_HELPER_STORE: '',
    });
    assert.notEqual(own, operator);
    assert.equal(existsSync(own), false);
    // A store this support made, passed on to a child test process, stays that store.
    const parent = process.env.TEMRAX_HELPER_STORE!;
    assert.equal(storeOf({ ...process.env }), parent);
  },
);

test(
  'Windows: the identity probe checks its version before every call; a changed one is never run',
  { skip: !windows },
  (t) => {
    freshHelperStore(t);
    const probe = identityProbe();
    const me = probe.current();
    assert.equal(probe.state(me), 'living');
    const artifact = provisionCurrentHelper();
    const bytes = readFileSync(artifact.path);
    writeFileSync(artifact.path, Buffer.concat([bytes, Buffer.from('invented')]));
    assert.equal(probe.state(me), 'unknown');
    assert.throws(() => probe.current());
    writeFileSync(artifact.path, bytes);
    assert.equal(probe.state(me), 'living');
  },
);

test(
  'Windows: a recorded version whose folder lost its digest file is never run',
  { skip: !windows },
  async (t) => {
    freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-incomplete-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const done = await nativeExecution(folder)(job(folder));
    assert.equal(done.confirmedEnd, true);
    const ticket = hostSupervisor.recover(folder)!;
    const sum = join(dirname(jobArtifact(ticket)!.path), 'sha256');
    const recorded = readFileSync(sum);
    rmSync(sum);
    assert.deepEqual(hostSupervisor.inspect(ticket), {
      state: 'unconfirmed',
      reason: 'artifact-unavailable',
    });
    writeFileSync(sum, recorded);
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
  },
);

test('a reference ends only on a published later reservation of another job', supported, (t) => {
  freshHelperStore(t);
  const old = provisionHelper(invented('invented old').builder);
  const current = provisionHelper(invented('invented current').builder);
  const variant = variantFolder(checker);
  const look = referencingJob(t, old);
  const next = join(look.jobs, 'generation-2');
  // Not a reservation: a file, an empty folder, a link to a reservation, a request of another
  // form, or the same job's own token under the next name. The version stays.
  const elsewhere = privateTestFolder('temrax-artifact-elsewhere-');
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  reserve(join(elsewhere, 'generation-2'), 'windows');
  const cases: [string, () => void][] = [
    ['file', () => writeFileSync(next, 'invented')],
    ['empty folder', () => mkdirSync(next)],
    [
      'link',
      () => symlinkSync(join(elsewhere, 'generation-2'), next, windows ? 'junction' : 'dir'),
    ],
    [
      'other form',
      () => {
        mkdirSync(next);
        writeFileSync(join(next, 'request'), 'invented\nrecord');
      },
    ],
    ['own token', () => reserve(next, 'linux', look.token)],
  ];
  for (const [, make] of cases) {
    make();
    assert.deepEqual(pruneHelpers(variant, current.key, checker, 0), []);
    assert.ok(existsSync(old.path));
    rmSync(next, { recursive: true, force: true });
  }
  // A published reservation of another job, in either platform's form: the version goes.
  for (const form of ['linux', 'windows'] as const) {
    const again = provisionHelper(invented('invented ' + form).builder);
    const job = referencingJob(t, again);
    reserve(join(job.jobs, 'generation-2'), form);
    assert.ok(pruneHelpers(variant, current.key, checker, 0).includes(again.key));
  }
});

test(
  'Windows: an inspection checks its version before every helper call; a changed one ends nothing',
  { skip: !windows },
  async (t) => {
    freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-calls-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const ticket = await hostSupervisor.start(folder, {
      executable: process.execPath,
      cwd: folder,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    });
    const until = Date.now() + 120_000;
    while (hostSupervisor.inspect(ticket).state !== 'running' && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 50));
    // The helper dies without a receipt: inspection proves its death, cleans up and confirms the
    // root gone, three calls in a row.
    const keeper = Number(
      readFileSync(join(folder, 'generation-1', 'keeper'), 'utf8').split('\n')[1],
    );
    process.kill(keeper);
    const sum = join(dirname(jobArtifact(ticket)!.path), 'sha256');
    const recorded = readFileSync(sum);
    // The version's digest record changes after the first call: no later call runs, no end.
    let calls = 0;
    const state = await injected(
      {
        spawnSync: (original, file, args, ...rest) => {
          const answer = (original as (...all: unknown[]) => unknown)(file, args, ...rest);
          if (++calls === 1) writeFileSync(sum, 'ab'.repeat(32));
          return answer;
        },
      },
      () => hostSupervisor.inspect(ticket),
    );
    assert.equal(calls, 1);
    assert.deepEqual(state, { state: 'unconfirmed', reason: 'artifact-unavailable' });
    // With its own record back, the same inspection cleans up and proves the end.
    writeFileSync(sum, recorded);
    const deadline = Date.now() + 120_000;
    let after = hostSupervisor.inspect(ticket);
    while (after.state !== 'crash-cleanup' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      after = hostSupervisor.inspect(ticket);
    }
    assert.equal(after.state, 'crash-cleanup');
  },
);

test(
  'a store refused before any reservation is a helper failure, never an unconfirmed end',
  supported,
  async (t) => {
    const store = freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-refused-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const open = join(store, 'open');
    mkdirSync(open);
    if (windows)
      execFileSync(
        join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
        [open, '/grant', '*S-1-1-0:(OI)(CI)M'],
        { stdio: 'ignore', windowsHide: true },
      );
    else chmodSync(open, 0o777);
    process.env.TEMRAX_HELPER_STORE = open;
    await assert.rejects(nativeExecution(folder)(job(folder)), (error) => {
      assert.ok(error instanceof HelperFailure);
      assert.equal(error.record.cause.call, windows ? 'owner-check' : 'provision');
      assert.ok(error.record.cause.detail?.endsWith(open));
      return true;
    });
    // Nothing was reserved: the job directory holds no generation.
    assert.equal(hostSupervisor.recover(folder), undefined);
    // A private store: the same job runs to a confirmed end.
    process.env.TEMRAX_HELPER_STORE = join(store, 'private');
    const done = await nativeExecution(folder)(job(folder));
    assert.equal(done.confirmedEnd, true);
    assert.equal(done.code, 0);
  },
);

test(
  'a retried start of a reserved request answers with its ticket even when provisioning would refuse',
  supported,
  async (t) => {
    const store = freshHelperStore(t);
    const folder = privateTestFolder('temrax-artifact-replay-');
    t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
    const command = { executable: process.execPath, cwd: folder, args: ['-e', ''] };
    const request = randomUUID();
    const ticket = await hostSupervisor.start(folder, command, request);
    const until = Date.now() + 120_000;
    while (hostSupervisor.inspect(ticket).state !== 'confirmed-end' && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
    // The store now refuses (others may write it).
    const open = join(store, 'open');
    mkdirSync(open);
    if (windows)
      execFileSync(
        join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
        [open, '/grant', '*S-1-1-0:(OI)(CI)M'],
        { stdio: 'ignore', windowsHide: true },
      );
    else chmodSync(open, 0o777);
    process.env.TEMRAX_HELPER_STORE = open;
    // The same request: its reservation exists, so it answers with its ticket and provisions
    // nothing; a provisioning refusal never reports a reserved job as not started.
    assert.deepEqual(await hostSupervisor.start(folder, command, request), ticket);
    assert.deepEqual(readdirSync(open), []);
    // A new request has no reservation: refused before any, as a helper failure.
    await assert.rejects(hostSupervisor.start(folder, command, randomUUID()), HelperFailure);
    assert.equal(hostSupervisor.recover(folder)?.generation, 1);
  },
);

for (const kind of ['missing', 'populated'] as const) {
  test(`pruning removes a version link to a ${kind} directory`, supported, (t) => {
    freshHelperStore(t);
    const current = provisionHelper(invented('invented current').builder);
    const variant = variantFolder(invented().builder);
    const old = '0'.repeat(64);
    plantLink(t, kind, join(variant, old));
    assert.deepEqual(pruneHelpers(variant, current.key, checker, 0), [old]);
    assert.ok(!readdirSync(variant).some((name) => name.includes(old)));
    assert.ok(readdirSync(variant).includes(current.key));
    assert.deepEqual(pruneHelpers(variant, current.key, checker, 0), []);
  });
}
