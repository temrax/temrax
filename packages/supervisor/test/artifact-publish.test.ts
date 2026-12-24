// Publishing a helper version while another program holds its new files. Windows refuses to rename
// a folder while any program has one of its files open, which a virus scanner does with every new
// program for a moment. The rename, the pause and the clock are planted here, so no scanner is
// needed and no test waits. The store's folders are real. Paths are the test's own.
import { freshHelperStore } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  provisionHelper,
  PUBLISH_PAUSE_MS,
  PUBLISH_WAIT_MS,
  variantFolder,
  versionKey,
} from '../src/artifact.ts';
import type { HelperBuilder, PublishHost } from '../src/artifact.ts';
import { HelperFailure } from '../src/helper.ts';
import { checkOwnedFolder, createOwnedFolder, ownFolder } from '../src/windows/folders.ts';
import { checkPrivateFolder, posixBuilder } from '../src/posix/compiler.ts';

const windows = process.platform === 'win32';
const supported = { skip: !(windows || process.platform === 'linux') };

// An invented builder: its "helper" is random bytes, so two builds never have the same digest.
function invented() {
  const counts = { build: 0 };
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
    verify() {},
  };
  return { builder, counts };
}

const refused = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(code + ': planted refusal'), { code });

/**
 * A host whose rename is refused with `refusals[attempt - 1]` and is the real one after the list
 * ends (`always` refuses every rename with that code). Its clock moves only while it pauses.
 */
function plantedHost(
  platform: NodeJS.Platform,
  refusals: readonly string[] | { readonly always: string },
  whilePausing: (pause: number) => void = () => {},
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
      renameSync(from, to);
    },
    pause(milliseconds) {
      seen.pauses.push(milliseconds);
      clock += milliseconds;
      whilePausing(seen.pauses.length);
    },
    now: () => clock,
  };
  return { host, seen };
}

const buildFolders = (variant: string) =>
  readdirSync(variant).filter((name) => name.startsWith('build-'));
const provisionDetail = (error: unknown): string | null =>
  error instanceof HelperFailure &&
  error.record.outcome === 'helper_start_failed' &&
  error.record.cause.call === 'provision'
    ? error.record.cause.detail
    : null;

test(
  'on Windows a rename refused with EPERM, EACCES and EBUSY is tried again and the version is published',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder, counts } = invented();
    const { host, seen } = plantedHost('win32', ['EPERM', 'EACCES', 'EBUSY']);
    const artifact = provisionHelper(builder, host);
    assert.equal(artifact.key, versionKey(builder));
    assert.ok(existsSync(artifact.path));
    assert.equal(seen.renames, 4);
    assert.deepEqual(seen.pauses, [PUBLISH_PAUSE_MS, PUBLISH_PAUSE_MS, PUBLISH_PAUSE_MS]);
    assert.equal(counts.build, 1);
    assert.deepEqual(buildFolders(dirname(dirname(artifact.path))), []);
  },
);

test(
  'on Windows a rename that stays refused gives up after the wait and says what holds the files and where',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder, counts } = invented();
    const variant = variantFolder(builder);
    const { host, seen } = plantedHost('win32', { always: 'EPERM' });
    let detail: string | null = null;
    assert.throws(
      () => provisionHelper(builder, host),
      (error) => (detail = provisionDetail(error)) !== null,
    );
    assert.equal(
      detail,
      `helper-publish-failed: another program, probably a virus scanner, holds the new files in ${variant}; start again`,
    );
    // The wait is the whole of the pauses: the planted clock moves nowhere else.
    assert.equal(
      seen.pauses.reduce((sum, pause) => sum + pause, 0),
      PUBLISH_WAIT_MS,
    );
    assert.equal(PUBLISH_WAIT_MS, 5000);
    assert.equal(seen.renames, seen.pauses.length + 1);
    // Nothing was published, no build is recorded as failed, and the build folder is gone.
    assert.deepEqual(readdirSync(variant), []);
    // Starting again, as the refusal says, builds and publishes.
    const artifact = provisionHelper(builder);
    assert.ok(existsSync(artifact.path));
    assert.equal(counts.build, 2);
  },
);

test(
  'on Windows a version another run publishes during the wait is the answer, without another rename',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder, counts } = invented();
    let other: ReturnType<typeof provisionHelper> | undefined;
    const { host, seen } = plantedHost('win32', { always: 'EACCES' }, (pause) => {
      if (pause === 2) other = provisionHelper(builder);
    });
    const artifact = provisionHelper(builder, host);
    assert.ok(other !== undefined);
    assert.deepEqual(artifact, other);
    assert.equal(counts.build, 2);
    // Two refused renames, each followed by a pause; after the second pause the version stands.
    assert.equal(seen.renames, 2);
    assert.equal(seen.pauses.length, 2);
    assert.deepEqual(buildFolders(dirname(dirname(artifact.path))), []);
  },
);

test(
  'a rename refused because the version stands is answered at once, on Windows too',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder } = invented();
    for (const platform of ['win32', 'linux'] as const) {
      const variant = variantFolder(builder);
      for (const name of readdirSync(variant))
        renameSync(join(variant, name), join(dirname(variant), 'set-aside-' + platform));
      // The other run wins between this run's look and its rename.
      let other: ReturnType<typeof provisionHelper> | undefined;
      const seen = { renames: 0, pauses: 0 };
      const host: PublishHost = {
        platform,
        rename() {
          seen.renames++;
          other = provisionHelper(builder);
          throw refused('EPERM');
        },
        pause: () => void seen.pauses++,
        now: () => 0,
      };
      assert.deepEqual(provisionHelper(builder, host), other, platform);
      assert.deepEqual(seen, { renames: 1, pauses: 0 }, platform);
    }
  },
);

test(
  'off Windows a refused rename without a version refuses at once, as before',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder } = invented();
    const variant = variantFolder(builder);
    for (const platform of ['linux', 'darwin'] as const) {
      const { host, seen } = plantedHost(platform, { always: 'EPERM' });
      let detail: string | null = null;
      assert.throws(
        () => provisionHelper(builder, host),
        (error) => (detail = provisionDetail(error)) !== null,
      );
      assert.equal(detail, 'helper-publish-failed', platform);
      assert.deepEqual(seen, { renames: 1, pauses: [] }, platform);
      assert.deepEqual(readdirSync(variant), [], platform);
    }
  },
);
