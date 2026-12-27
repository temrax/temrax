// Publishing a helper version while another program holds its new files. Windows refuses to rename
// a folder while any program has one of its files open, which a virus scanner does with every new
// program for a moment. The pause and the clock are planted here, so no test waits: the tests count
// pauses and renames and never read the real clock. A planted refusal applies only to the rename
// of the build folder to the version's name. The store's folders are real. Paths are the test's own.
import { freshHelperStore } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  helperStore,
  provisionHelper,
  PRUNE_AGE_MS,
  pruneHelpers,
  PUBLISH_PAUSE_MS,
  PUBLISH_WAIT_MS,
  variantFolder,
  versionKey,
} from '../src/artifact.ts';
import type { HelperArtifact, HelperBuilder, PublishHost } from '../src/artifact.ts';
import { HelperFailure, recordFirstCause } from '../src/helper.ts';
import { injected } from './support/inject.ts';
import { FIRST_START_MS, windowsBuilder } from '../src/windows/provision.ts';
import type { HelperFailureRecord } from '../src/helper.ts';
import { checkOwnedFolder, createOwnedFolder, ownFolder } from '../src/windows/folders.ts';
import { checkPrivateFolder, posixBuilder } from '../src/posix/compiler.ts';

const windows = process.platform === 'win32';
const supported = { skip: !(windows || process.platform === 'linux') };
const onWindows = { skip: !windows };

// An invented builder: its "helper" is random bytes, so two builds never have the same digest.
// `whileVerifying` runs with the built file, after the build and before the publish.
function invented(whileVerifying: (file: string) => void = () => {}) {
  const counts = { build: 0, verify: 0 };
  const builder: HelperBuilder = {
    variant: 'invented-x64',
    executable: 'helper.bin',
    identity: () => 'invented source',
    createFolder: windows ? createOwnedFolder : posixBuilder.createFolder,
    ownFolder: windows ? ownFolder : posixBuilder.ownFolder,
    checkFolder: windows ? checkOwnedFolder : checkPrivateFolder,
    build(temporary) {
      counts.build++;
      const file = join(temporary, 'helper.bin');
      writeFileSync(file, randomBytes(64));
      return file;
    },
    verify(file) {
      counts.verify++;
      whileVerifying(file);
    },
  };
  return { builder, counts };
}

const refused = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(code + ': planted refusal'), { code });

const HELD = ['EPERM', 'EACCES', 'EBUSY'];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

// The real rename of a row whose refusals are planted. A scanner of the host that really holds the
// new file for a moment must not add a pause to the counts, so such a hold is waited out here; a
// name that is taken is refused as the system refuses it.
function renameThroughRealHolds(from: string, to: string): void {
  for (let tries = 0; ; tries++)
    try {
      return renameSync(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (tries === 200 || !HELD.includes(code) || existsSync(to)) throw error;
      Atomics.wait(sleeper, 0, 0, 50);
    }
}

/**
 * A host whose rename is refused with `refusals[attempt - 1]` and is the real one where the list
 * names none (`always` refuses every rename with that code). Its clock moves only while it pauses:
 * by the pause, and by what `whilePausing` returns for a pause that comes back late.
 */
function plantedHost(
  platform: NodeJS.Platform,
  refusals: readonly string[] | { readonly always: string },
  whilePausing: (pause: number) => number | void = () => {},
) {
  const seen = { renames: 0, pauses: [] as number[] };
  let clock = 0;
  const host: PublishHost = {
    platform,
    rename(from, to) {
      seen.renames++;
      const code = Array.isArray(refusals)
        ? (refusals as readonly string[])[seen.renames - 1]
        : (refusals as { always: string }).always;
      if (code !== undefined) throw refused(code);
      renameThroughRealHolds(from, to);
    },
    pause(milliseconds) {
      // A wait without an end fails here instead of running on.
      assert.ok(seen.pauses.length < 60, 'the wait has no end');
      seen.pauses.push(milliseconds);
      clock += milliseconds + (whilePausing(seen.pauses.length) ?? 0);
    },
    now: () => clock,
  };
  return { host, seen };
}

const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const pausesOf = (count: number) => Array.from({ length: count }, () => PUBLISH_PAUSE_MS);

// The version stands at `<variant>/<key>/<executable>` with the digest of the file that is there,
// and the variant folder holds nothing else.
function assertPublished(artifact: HelperArtifact, builder: HelperBuilder): void {
  const variant = variantFolder(builder);
  const key = versionKey(builder);
  assert.equal(artifact.path, join(variant, key, builder.executable));
  assert.equal(artifact.key, key);
  assert.equal(artifact.sha256, sha256(artifact.path));
  assert.deepEqual(readdirSync(variant), [key]);
}

function refusalRecord(run: () => unknown): HelperFailureRecord {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof HelperFailure);
    return error.record;
  }
  return assert.fail('the provision was not refused');
}

for (const refusals of [['EPERM', 'EPERM'], ['EACCES'], ['EBUSY'], ['EPERM', 'EACCES', 'EBUSY']])
  test(
    `on Windows a rename refused with ${refusals.join(', ')} is tried again and the version is published`,
    supported,
    (t) => {
      freshHelperStore(t);
      const { builder, counts } = invented();
      const { host, seen } = plantedHost('win32', refusals);
      const artifact = provisionHelper(builder, host);
      assertPublished(artifact, builder);
      assert.deepEqual(seen.pauses, pausesOf(refusals.length));
      assert.equal(seen.renames, refusals.length + 1);
      assert.deepEqual(counts, { build: 1, verify: 1 });
    },
  );

test(
  'Windows itself refuses the rename while a new file is held open, and the publish goes through once it is let go',
  onWindows,
  (t) => {
    freshHelperStore(t);
    let held: number | undefined;
    t.after(() => held !== undefined && closeSync(held));
    const { builder, counts } = invented((file) => {
      held = openSync(file, 'r');
    });
    const refusals: (string | undefined)[] = [];
    const seen = { pauses: 0 };
    let clock = 0;
    const host: PublishHost = {
      platform: 'win32',
      rename(from, to) {
        try {
          renameSync(from, to);
        } catch (error) {
          refusals.push((error as NodeJS.ErrnoException).code);
          throw error;
        }
      },
      pause(milliseconds) {
        clock += milliseconds;
        assert.ok(seen.pauses < 60, 'the wait has no end');
        if (++seen.pauses === 2) {
          closeSync(held!);
          held = undefined;
        }
      },
      now: () => clock,
    };
    const artifact = provisionHelper(builder, host);
    assertPublished(artifact, builder);
    // Two refusals are the held file's; a scanner of the host may add more of the same kind.
    assert.ok(seen.pauses >= 2);
    assert.equal(refusals.length, seen.pauses);
    for (const code of refusals) assert.ok(HELD.includes(code ?? ''), code);
    assert.deepEqual(counts, { build: 1, verify: 1 });
  },
);

test(
  'on Windows a rename that stays refused gives up after five seconds and says what holds the files and where',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder, counts } = invented();
    const variant = variantFolder(builder);
    const { host, seen } = plantedHost('win32', { always: 'EPERM' });
    assert.deepEqual(
      refusalRecord(() => provisionHelper(builder, host)),
      {
        outcome: 'helper_start_failed',
        cause: {
          call: 'provision',
          executable: helperStore(),
          code: null,
          errno: null,
          status: null,
          signal: null,
          detail: `helper-publish-failed: another program, probably a virus scanner, holds the new files in ${variant}; start again`,
        },
        evidence: 'not_queried',
        policy: null,
      },
    );
    // Fifty pauses of 100 ms are the five seconds: the planted clock moves nowhere else.
    assert.equal(PUBLISH_WAIT_MS, 5000);
    assert.deepEqual(seen.pauses, pausesOf(50));
    assert.equal(seen.renames, 50);
    // Nothing was published, no build is recorded as failed, and the build folder is gone.
    assert.deepEqual(readdirSync(variant), []);
    // Starting again, as the refusal says, builds and publishes.
    assertPublished(provisionHelper(builder), builder);
    assert.equal(counts.build, 2);
  },
);

test(
  'on Windows a version another run publishes during the wait is the answer, without another rename',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder, counts } = invented();
    const other = invented();
    let published: HelperArtifact | undefined;
    const { host, seen } = plantedHost('win32', { always: 'EPERM' }, (pause) => {
      if (pause === 1) published = provisionHelper(other.builder);
    });
    const artifact = provisionHelper(builder, host);
    assert.ok(published !== undefined);
    assert.deepEqual(artifact, published);
    assertPublished(artifact, builder);
    assert.deepEqual({ renames: seen.renames, pauses: seen.pauses }, { renames: 1, pauses: [100] });
    assert.deepEqual([counts.build, other.counts.build], [1, 1]);
  },
);

test(
  'on Windows no rename follows a pause that comes back after the five seconds',
  supported,
  (t) => {
    freshHelperStore(t);
    // The second rename would go through, but the first pause comes back ten seconds late.
    const { builder } = invented();
    const variant = variantFolder(builder);
    const late = plantedHost('win32', ['EPERM'], () => 10_000);
    const record = refusalRecord(() => provisionHelper(builder, late.host));
    assert.match(record.cause.detail ?? '', /^helper-publish-failed: another program/u);
    assert.deepEqual(late.seen, { renames: 1, pauses: [100] });
    assert.deepEqual(readdirSync(variant), []);
    // A version another run published during that pause is still the answer.
    const other = invented();
    let published: HelperArtifact | undefined;
    const taken = plantedHost('win32', ['EPERM'], () => {
      published = provisionHelper(other.builder);
      return 10_000;
    });
    assert.deepEqual(provisionHelper(builder, taken.host), published);
    assert.deepEqual(taken.seen, { renames: 1, pauses: [100] });
  },
);

test(
  'a rename the system refuses because the version stands is answered at once, without a pause',
  supported,
  (t) => {
    freshHelperStore(t);
    // The other run publishes while this one verifies, after this one looked and before it renames.
    const other = invented();
    let published: HelperArtifact | undefined;
    const { builder, counts } = invented(() => {
      published = provisionHelper(other.builder);
    });
    const { host, seen } = plantedHost(process.platform, []);
    const artifact = provisionHelper(builder, host);
    assert.ok(published !== undefined);
    assert.deepEqual(artifact, published);
    assertPublished(artifact, builder);
    assert.deepEqual(seen, { renames: 1, pauses: [] });
    assert.deepEqual([counts.build, other.counts.build], [1, 1]);
  },
);

for (const platform of ['linux', 'darwin'] as const)
  test(
    `on ${platform} a refused rename without a version refuses at once, as before`,
    supported,
    (t) => {
      freshHelperStore(t);
      const { builder } = invented();
      const variant = variantFolder(builder);
      const { host, seen } = plantedHost(platform, { always: 'EPERM' });
      const record = refusalRecord(() => provisionHelper(builder, host));
      assert.equal(record.outcome, 'helper_start_failed');
      assert.equal(record.cause.call, 'provision');
      assert.equal(record.cause.detail, 'helper-publish-failed');
      assert.deepEqual(seen, { renames: 1, pauses: [] });
      assert.deepEqual(readdirSync(variant), []);
    },
  );

for (const [platform, code] of [
  ['win32', 'ENOSPC'],
  ['linux', 'EBUSY'],
] as const)
  test(
    `on ${platform} a rename refused with ${code} keeps its own message and is not waited for`,
    supported,
    (t) => {
      freshHelperStore(t);
      const { builder } = invented();
      const variant = variantFolder(builder);
      const { host, seen } = plantedHost(platform, { always: code });
      const record = refusalRecord(() => provisionHelper(builder, host));
      assert.equal(record.cause.call, 'provision');
      assert.equal(record.cause.detail, code + ': planted refusal');
      assert.deepEqual(seen, { renames: 1, pauses: [] });
      assert.deepEqual(readdirSync(variant), []);
    },
  );

test(
  'a pruning removes a build folder older than the pruning age and keeps a young one and every other entry',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder } = invented();
    const current = provisionHelper(builder);
    const variant = variantFolder(builder);
    // Two folders as a build leaves them, and one whose name no build gives.
    const now = Date.now();
    const old = new Date(now - PRUNE_AGE_MS - 60_000);
    for (const [name, time] of [
      ['build-Old001', old],
      ['build-New002', new Date(now - PRUNE_AGE_MS + 60_000)],
      ['build-notes', old],
    ] as const) {
      mkdirSync(join(variant, name));
      writeFileSync(join(variant, name, 'helper.bin'), 'left behind');
      utimesSync(join(variant, name), time, time);
    }
    // An ordinary file with the name of a build folder, as old as the folder that goes.
    writeFileSync(join(variant, 'build-Old004'), 'a file, not a build');
    utimesSync(join(variant, 'build-Old004'), old, old);
    // No version was removed, so the answer names none.
    assert.deepEqual(pruneHelpers(variant, current.key, builder, PRUNE_AGE_MS, now), []);
    assert.deepEqual(
      readdirSync(variant).sort(),
      ['build-New002', 'build-Old004', 'build-notes', current.key].sort(),
    );
    assert.equal(readFileSync(join(variant, 'build-Old004'), 'utf8'), 'a file, not a build');
    assert.equal(PRUNE_AGE_MS, 7 * 24 * 60 * 60 * 1000);
  },
);

// A helper that comes ready from the installation: its check fails while `refusing` says so.
function prebuilt(refusing: () => boolean) {
  const { builder, counts } = invented();
  const refusal = new HelperFailure({
    outcome: 'helper_start_failed',
    cause: {
      call: 'verify',
      executable: 'invented-helper',
      code: 'UNKNOWN',
      errno: -4094,
      status: null,
      signal: null,
      detail: null,
    },
    evidence: 'no_record',
    policy: null,
  });
  const checked: HelperBuilder = {
    ...builder,
    prebuilt: true,
    verify() {
      if (refusing()) throw refusal;
    },
  };
  return { builder: checked, counts, refusal };
}

test(
  'a prebuilt helper whose first check fails keeps no failure in the store and is tried once for each start',
  supported,
  (t) => {
    freshHelperStore(t);
    let refusing = true;
    const { builder, counts, refusal } = prebuilt(() => refusing);
    const variant = variantFolder(builder);
    assert.throws(
      () => provisionHelper(builder),
      (error) => error === refusal,
    );
    // Neither a kept failure nor the build folder stays.
    assert.deepEqual(readdirSync(variant), []);
    // The same start of Temrax asks again, also after the cause is gone: no second try.
    refusing = false;
    assert.throws(
      () => provisionHelper(builder),
      (error) => error === refusal,
    );
    assert.equal(counts.build, 1);
    assert.deepEqual(readdirSync(variant), []);
  },
);

test(
  'the next start of Temrax tries a prebuilt helper again and publishes it once its check passes',
  supported,
  (t) => {
    const store = freshHelperStore(t);
    const refusing = join(store, 'refusing');
    writeFileSync(refusing, '');
    const source = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
    // One start of Temrax: a process of its own that provisions once and says how it ended.
    const program = [
      `const { provisionHelper } = await import(${source('../src/artifact.ts')});`,
      `const { HelperFailure } = await import(${source('../src/helper.ts')});`,
      `const { checkOwnedFolder, createOwnedFolder, ownFolder } = await import(${source('../src/windows/folders.ts')});`,
      `const { checkPrivateFolder, posixBuilder } = await import(${source('../src/posix/compiler.ts')});`,
      `const fs = await import('node:fs'); const path = await import('node:path');`,
      `const windows = process.platform === 'win32';`,
      `const cause = { call: 'verify', executable: 'invented-helper', code: 'UNKNOWN', errno: -4094, status: null, signal: null, detail: null };`,
      `const builder = { variant: 'invented-x64', executable: 'helper.bin', identity: () => 'invented source', prebuilt: true,`,
      ` createFolder: windows ? createOwnedFolder : posixBuilder.createFolder,`,
      ` ownFolder: windows ? ownFolder : posixBuilder.ownFolder,`,
      ` checkFolder: windows ? checkOwnedFolder : checkPrivateFolder,`,
      ` build(folder) { const file = path.join(folder, 'helper.bin'); fs.writeFileSync(file, 'invented helper'); return file; },`,
      ` verify() { if (fs.existsSync(process.argv[1])) throw new HelperFailure({ outcome: 'helper_start_failed', cause, evidence: 'no_record', policy: null }); } };`,
      `try { process.stdout.write('published ' + provisionHelper(builder).key); }`,
      `catch (error) { process.stdout.write('refused ' + (error instanceof HelperFailure ? error.record.cause.call : String(error))); }`,
    ].join('\n');
    const start = () =>
      execFileSync(process.execPath, ['--input-type=module', '-e', program, refusing], {
        encoding: 'utf8',
        windowsHide: true,
      });
    const variant = join(store, 'invented-x64');
    assert.equal(start(), 'refused verify');
    assert.deepEqual(readdirSync(variant), []);
    // Still refused at the next start, and still nothing kept.
    assert.equal(start(), 'refused verify');
    assert.deepEqual(readdirSync(variant), []);
    // What refused it is gone: the next start publishes, without anybody removing a folder.
    rmSync(refusing);
    const [said, key] = start().split(' ');
    assert.equal(said, 'published');
    assert.deepEqual(readdirSync(variant), [key]);
  },
);

test(
  'a failure that an earlier version kept for a prebuilt helper holds nobody back, one for a compiled helper still does',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder } = prebuilt(() => false);
    const variant = variantFolder(builder);
    const kept = join(variant, 'failed-' + versionKey(builder));
    const leave = () => {
      mkdirSync(kept);
      recordFirstCause(kept, prebuilt(() => true).refusal.record);
    };
    leave();
    const artifact = provisionHelper(builder);
    assert.deepEqual(readdirSync(variant), [artifact.key]);
    // The same folder for a helper that is compiled here answers before the version does.
    leave();
    const { prebuilt: _prebuilt, ...compiled } = builder;
    assert.throws(() => provisionHelper(compiled), HelperFailure);
    assert.ok(existsSync(kept));
  },
);

test('the first start of a new Windows keeper gets fifteen seconds', async () => {
  assert.equal(FIRST_START_MS, 15_000);
  let given: unknown;
  await injected(
    {
      spawnSync: (_original, _file, ...rest) => {
        given = (rest.at(-1) as { timeout?: number }).timeout;
        return { status: 0, signal: null, stdout: '1'.repeat(17), stderr: '' };
      },
    },
    () => windowsBuilder.verify('X:\\invented\\python.exe'),
  );
  assert.equal(given, 15_000);
});
