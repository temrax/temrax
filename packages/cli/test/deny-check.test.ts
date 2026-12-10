// The job's precheck of its deny paths (`checkDeny`): an omissible path (the key file, a credential
// file) is left out only when its own entry is missing, so a link to a missing target refuses the
// job instead; every look-up runs under the job's deadline, and a look-up that never answers ends
// the job with a named cause. Invented paths below the test's own temporary folder; no process.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PathResolutionStopped } from '@temrax/router';
import { checkDeny, credentialFiles, denyCheckCause, hostDenyLookups } from '../src/job-run.ts';
import { placesOf } from '../src/places.ts';
import type { DenyLookups, NamedDeny } from '../src/job-run.ts';

function folder(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-deny-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// A link at `link` to `target`: a file link where the host allows one, else a junction (a Windows
// host without the right to make file links).
function dangling(link: string, target: string): void {
  try {
    symlinkSync(target, link, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    symlinkSync(target, link, 'junction');
  }
}

const LATER = () => ({ deadline: Date.now() + 60_000 });

test('a key file that is a link to a missing target refuses the job; a key file with no entry is left out', async (t) => {
  const root = folder(t);
  const repository = join(root, 'repository');
  writeFileSync(repository, 'invented\n');
  const linked = join(root, 'linked.env');
  dangling(linked, join(root, 'gone', 'keys.env'));
  const absent = join(root, 'absent.env');
  const named = (keyFile: string): NamedDeny[] => [
    { path: repository, role: 'repository', omissible: false },
    { path: keyFile, role: 'key-file', omissible: true },
  ];
  const lookups = hostDenyLookups('native');
  // The link: its entry exists, so it is not left out; its target is missing, so the job refuses.
  assert.deepEqual(await checkDeny(named(linked), LATER(), lookups), {
    kept: [repository],
    leftOut: [],
    missing: ['key-file'],
  });
  // The twin: no entry at all, so the key file is left out and the job runs.
  assert.deepEqual(await checkDeny(named(absent), LATER(), lookups), {
    kept: [repository],
    leftOut: ['key-file'],
    missing: [],
  });
  // A key file that exists is kept.
  const present = join(root, 'keys.env');
  writeFileSync(present, '');
  assert.deepEqual(await checkDeny(named(present), LATER(), lookups), {
    kept: [repository, present],
    leftOut: [],
    missing: [],
  });
});

test('under non-strict every credential file is judged by the precheck: a dangling login link refuses, an absent login is left out', async (t) => {
  const root = folder(t);
  const places = placesOf(root);
  const files = credentialFiles(root, places, { launcher: 'native', codexHome: join(root, 'job') });
  const [keyFile, jobLogin, ownLogin, claudeLogin] = files;
  mkdirSync(join(root, '.temrax'));
  writeFileSync(keyFile!, '');
  // The job's login exists; the user's own Codex login is absent; the Claude login is a link to a
  // missing target.
  mkdirSync(join(root, 'job'));
  writeFileSync(jobLogin!, '{}');
  mkdirSync(join(root, '.claude'));
  dangling(claudeLogin!, join(root, 'gone', '.credentials.json'));
  const named = (paths: readonly string[]): NamedDeny[] =>
    paths.map((path) => ({
      path,
      role: path === places.keyFile ? 'key-file' : 'credential',
      omissible: true,
    }));
  assert.deepEqual(await checkDeny(named(files), LATER(), hostDenyLookups('native')), {
    kept: [keyFile, jobLogin],
    leftOut: ['credential'],
    missing: ['credential'],
  });
  assert.ok(ownLogin!.endsWith(join('.codex', 'auth.json')));
});

test('a path that may not be left out is missing whenever its target is, link or not', async () => {
  const answers = (entry: boolean, target: boolean): DenyLookups => ({
    entry: async () => entry,
    target: async () => target,
  });
  const one = (omissible: boolean): NamedDeny[] => [{ path: '/x', role: 'configured', omissible }];
  // No entry: left out only when omissible.
  assert.deepEqual((await checkDeny(one(true), LATER(), answers(true, true))).leftOut, [
    'configured',
  ]);
  assert.deepEqual((await checkDeny(one(false), LATER(), answers(true, true))).missing, [
    'configured',
  ]);
  // An entry whose target is missing (a dangling link): missing either way.
  assert.deepEqual((await checkDeny(one(true), LATER(), answers(false, true))).missing, [
    'configured',
  ]);
  assert.deepEqual((await checkDeny(one(false), LATER(), answers(false, true))).missing, [
    'configured',
  ]);
  // Present: kept either way.
  assert.deepEqual((await checkDeny(one(true), LATER(), answers(false, false))).kept, ['/x']);
});

test('a look-up that never answers ends the precheck at the deadline with a named cause', async () => {
  let started = 0;
  const silent: DenyLookups = {
    entry: () => {
      started += 1;
      return new Promise<boolean>(() => undefined);
    },
    target: () => {
      started += 1;
      return new Promise<boolean>(() => undefined);
    },
  };
  const named: NamedDeny[] = [
    { path: '/a', role: 'repository', omissible: false },
    { path: '/b', role: 'key-file', omissible: true },
  ];
  const begun = Date.now();
  let stopped: unknown = null;
  try {
    await checkDeny(named, { deadline: Date.now() + 50 }, silent);
  } catch (error) {
    stopped = error;
  }
  assert.ok(stopped instanceof PathResolutionStopped);
  assert.equal(denyCheckCause(stopped), 'deny_check_deadline');
  assert.ok(Date.now() - begun < 5_000);
  // The first look-up was given up; no later one started.
  assert.equal(started, 1);
  // A deadline already passed starts no look-up at all.
  await assert.rejects(
    checkDeny(named, { deadline: Date.now() - 1 }, silent),
    (error: unknown) => error instanceof PathResolutionStopped && error.reason === 'deadline',
  );
  assert.equal(started, 1);
  // An abort ends it the same way, with its own cause.
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 20);
  try {
    await checkDeny(named, { signal: abort.signal }, silent);
    assert.fail('the precheck must stop');
  } catch (error) {
    assert.ok(error instanceof PathResolutionStopped);
    assert.equal(denyCheckCause(error), 'deny_check_aborted');
  }
});
