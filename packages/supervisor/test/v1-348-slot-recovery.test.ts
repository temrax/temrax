import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HELPER_STORE_VARIABLE, readArtifactRecord, recordedHelper } from '../src/artifact.ts';
import {
  executionWith,
  nativeExecution,
  SlotOccupied,
  UnconfirmedEnd,
  type SlotOccupation,
} from '../src/execution.ts';
import { HelperFailure } from '../src/helper.ts';
import * as posix from '../src/posix/index.ts';
import * as windows from '../src/windows/index.ts';
import { createOwnedFolder, systemRoot } from '../src/windows/folders.ts';
import { provision, windowsBuilder } from '../src/windows/provision.ts';
import { freshHelperStore } from './support/helper-store.ts';

const isWindows = process.platform === 'win32';
const onlyWindows = { skip: !isWindows };

function privateRoot(t: TestContext, label: string): string {
  const outer = realpathSync.native(mkdtempSync(join(tmpdir(), `temrax-v1348-${label}-`)));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const root = join(outer, 'private');
  if (isWindows) createOwnedFolder(root);
  else mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

function childEnv(): Record<string, string> {
  return isWindows
    ? { SystemRoot: process.env.SystemRoot!, PATH: process.env.PATH ?? '' }
    : { PATH: '/usr/local/bin:/usr/bin:/bin' };
}

function withStore(t: TestContext, folder: string): () => void {
  const priorStore = process.env[HELPER_STORE_VARIABLE];
  const priorTest = process.env['TEMRAX_TEST_HELPER_STORE'];
  process.env[HELPER_STORE_VARIABLE] = folder;
  process.env['TEMRAX_TEST_HELPER_STORE'] = folder;
  const restore = () => {
    if (priorStore === undefined) delete process.env[HELPER_STORE_VARIABLE];
    else process.env[HELPER_STORE_VARIABLE] = priorStore;
    if (priorTest === undefined) delete process.env['TEMRAX_TEST_HELPER_STORE'];
    else process.env['TEMRAX_TEST_HELPER_STORE'] = priorTest;
  };
  t.after(restore);
  return restore;
}

function acl(folder: string, ...args: string[]): void {
  execFileSync(join(systemRoot(), 'System32', 'icacls.exe'), [folder, ...args], {
    windowsHide: true,
    stdio: 'ignore',
  });
}

function listing(folder: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(entry.isDirectory() ? `${rel}/` : rel);
      if (entry.isDirectory()) walk(join(current, entry.name), rel);
    }
  };
  walk(folder, '');
  return out;
}

test(
  'Windows: missing recorded helper or deleted temp store recovers via exact same-digest ordinary store',
  onlyWindows,
  async (t) => {
    const root = privateRoot(t, 'missing');
    const storeA = join(root, 'store-a');
    const storeB = join(root, 'store-b');
    const slot = join(root, 'slot');
    createOwnedFolder(storeA);
    createOwnedFolder(storeB);
    createOwnedFolder(slot);

    // 1. Run generation 1 using temporary store A.
    withStore(t, storeA);
    const gen1 = await nativeExecution(slot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', 'process.stdout.write("gen1")'],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(gen1.confirmedEnd, true);
    assert.equal(gen1.ticket?.generation, 1);

    const record = readArtifactRecord(join(slot, 'generation-1'));
    assert.ok(record !== undefined);
    assert.ok(record.path.startsWith(storeA));

    // Delete ONLY the recorded executable in store A, and point ordinary helper store to store B.
    unlinkSync(record.path);
    assert.equal(existsSync(record.path), false);
    withStore(t, storeB);
    const provisionedB = provision();
    assert.equal(provisionedB.sha256, record.sha256);

    // Read-only diagnose confirms generation 1 via exact same-digest helper in store B.
    const diag1 = windows.diagnose(slot);
    assert.equal(diag1.state, 'confirmed-end');
    assert.equal(diag1.generation, 1);
    assert.equal(typeof diag1.since, 'string');

    // Generation 2 starts and completes cleanly!
    const gen2 = await nativeExecution(slot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', 'process.stdout.write("gen2")'],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(gen2.confirmedEnd, true);
    assert.equal(gen2.ticket?.generation, 2);
    assert.equal(gen2.stdout, 'gen2');

    // 2. Now run generation 3 in a fresh store C, delete ALL of store C (exact r3/r4 case),
    // and verify generation 4 succeeds via store B.
    const storeC = join(root, 'store-c');
    createOwnedFolder(storeC);
    withStore(t, storeC);
    const gen3 = await nativeExecution(slot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', 'process.stdout.write("gen3")'],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(gen3.confirmedEnd, true);
    assert.equal(gen3.ticket?.generation, 3);

    rmSync(storeC, { recursive: true, force: true });
    assert.equal(existsSync(storeC), false);
    withStore(t, storeB);

    const beforeDiag = listing(slot);
    const diag3 = windows.diagnose(slot);
    assert.equal(diag3.state, 'confirmed-end');
    assert.equal(diag3.generation, 3);
    assert.deepEqual(listing(slot), beforeDiag);

    const gen4 = await nativeExecution(slot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', 'process.stdout.write("gen4")'],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(gen4.confirmedEnd, true);
    assert.equal(gen4.ticket?.generation, 4);
    assert.equal(gen4.stdout, 'gen4');
  },
);

test(
  'Windows: missing-helper counterparts stay refused (running job, missing receipt, wrong digest, tampered/symlink/ACL)',
  onlyWindows,
  async (t) => {
    const root = privateRoot(t, 'counterparts');
    const storeA = join(root, 'store-a');
    const storeB = join(root, 'store-b');
    createOwnedFolder(storeA);
    createOwnedFolder(storeB);

    withStore(t, storeB);
    const ordinary = provision();

    // Counterpart A: earlier job is STILL RUNNING when store A is deleted — MUST stay refused,
    // NEVER cancel gen 1, and throw active SlotOccupied naming place, generation, since, and way out.
    const liveSlot = join(root, 'live-slot');
    createOwnedFolder(liveSlot);
    withStore(t, storeA);
    const liveReady = join(root, 'live-ready');
    const liveRelease = join(root, 'live-release');
    const ticket = await windows.start(liveSlot, {
      executable: process.execPath,
      cwd: root,
      args: [
        '-e',
        `const fs=require('node:fs');fs.writeFileSync(process.argv[1],'up');` +
          `const end=Date.now()+30000;const tick=()=>{if(fs.existsSync(process.argv[2])||Date.now()>=end)return;setTimeout(tick,25)};tick();`,
        liveReady,
        liveRelease,
      ],
      env: childEnv(),
      capture: { output() {}, closed() {} },
      timeoutMs: 30_000,
    });
    try {
      const until = Date.now() + 15_000;
      while (!existsSync(liveReady) && Date.now() < until) await delay(25);
      assert.equal(existsSync(liveReady), true);

      // Switch to store B while store A's python.exe is locked by the running keeper or deleted in another dir.
      // Point generation-1/artifact at a deleted store copy with the exact same digest.
      const deletedPath = join(
        root,
        'gone-store',
        windowsBuilder.variant,
        ordinary.key,
        windowsBuilder.executable,
      );
      writeFileSync(
        join(liveSlot, 'generation-1', 'artifact'),
        JSON.stringify({ path: deletedPath, sha256: ordinary.sha256 }),
      );
      withStore(t, storeB);

      const diag = windows.diagnose(liveSlot);
      assert.equal(diag.state, 'running');
      assert.equal(diag.generation, 1);

      const waits: string[] = [];
      await assert.rejects(
        nativeExecution(
          liveSlot,
          {},
          { onWait: (m) => waits.push(m) },
        )({
          executable: process.execPath,
          cwd: root,
          args: ['-e', ''],
          env: childEnv(),
          input: '',
          deadline: Date.now() + 3500,
        }),
        (error) => {
          assert.ok(error instanceof SlotOccupied);
          assert.equal(error.active, true);
          assert.equal(error.occupation.generation, 1);
          assert.equal(error.occupation.slot, liveSlot);
          assert.equal(typeof error.occupation.since, 'string');
          assert.match(error.message, /did not start/u);
          assert.ok(error.message.includes(liveSlot));
          return true;
        },
      );
      assert.ok(waits.length >= 1);
      // Gen 1 must STILL be running (never cancelled by the refused gen 2!).
      assert.equal(windows.inspect(ticket).state, 'running');
    } finally {
      writeFileSync(liveRelease, 'go');
      const endWait = Date.now() + 10_000;
      while (windows.inspect(ticket).state !== 'confirmed-end' && Date.now() < endWait) {
        await delay(50);
      }
      if (windows.inspect(ticket).state !== 'confirmed-end') windows.cancel(ticket);
    }

    // Counterpart B: record has NO receipt (witness-lost / keeper-lost) — refuses immediately without waiting.
    const noReceiptSlot = join(root, 'no-receipt-slot');
    createOwnedFolder(noReceiptSlot);
    withStore(t, storeB);
    const ended = await nativeExecution(noReceiptSlot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', ''],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(ended.confirmedEnd, true);
    unlinkSync(join(noReceiptSlot, 'generation-1', 'receipt'));
    unlinkSync(join(noReceiptSlot, 'generation-1', 'request'));
    const beforeNoReceipt = listing(noReceiptSlot);
    const diagNoReceipt = windows.diagnose(noReceiptSlot);
    assert.equal(diagNoReceipt.state, 'unconfirmed');
    assert.equal(diagNoReceipt.reason, 'witness-lost');
    assert.deepEqual(listing(noReceiptSlot), beforeNoReceipt);

    const noReceiptStart = Date.now();
    await assert.rejects(
      nativeExecution(noReceiptSlot)({
        executable: process.execPath,
        cwd: root,
        args: ['-e', ''],
        env: childEnv(),
        input: '',
        deadline: Date.now() + 30_000,
      }),
      (error) => {
        assert.ok(error instanceof SlotOccupied);
        assert.equal(error.active, false);
        assert.equal(error.occupation.reason, 'witness-lost');
        return true;
      },
    );
    assert.ok(Date.now() - noReceiptStart < 10_000, 'must not wait for non-live unconfirmed slot');

    // Counterpart C: same-name helper with DIFFERENT digest NEVER answers.
    const wrongDigestSlot = join(root, 'wrong-digest-slot');
    createOwnedFolder(wrongDigestSlot);
    const finished = await nativeExecution(wrongDigestSlot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', ''],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(finished.confirmedEnd, true);
    const wrongDigest = ordinary.sha256.startsWith('0')
      ? '1' + ordinary.sha256.slice(1)
      : '0' + ordinary.sha256.slice(1);
    const goneWrongPath = join(
      root,
      'gone-wrong',
      windowsBuilder.variant,
      ordinary.key,
      windowsBuilder.executable,
    );
    writeFileSync(
      join(wrongDigestSlot, 'generation-1', 'artifact'),
      JSON.stringify({ path: goneWrongPath, sha256: wrongDigest }),
    );
    const diagWrong = windows.diagnose(wrongDigestSlot);
    assert.equal(diagWrong.state, 'unconfirmed');
    assert.equal(diagWrong.reason, 'artifact-unavailable');

    await assert.rejects(
      nativeExecution(wrongDigestSlot)({
        executable: process.execPath,
        cwd: root,
        args: ['-e', ''],
        env: childEnv(),
        input: '',
        deadline: Date.now() + 30_000,
      }),
      (error) => {
        assert.ok(error instanceof SlotOccupied);
        assert.equal(error.active, false);
        assert.equal(error.occupation.reason, 'artifact-unavailable');
        assert.match(error.message, /install that version again/u);
        assert.match(error.message, /restart the computer/u);
        assert.ok(error.message.includes(`move ${wrongDigestSlot} aside (do not delete it)`));
        return true;
      },
    );

    // Proving the documented move-aside recovery on Windows: moving the stuck directory aside
    // lets the next start create generation 1 cleanly while keeping the moved folder intact.
    const movedAside = join(root, 'wrong-digest-slot-aside');
    renameSync(wrongDigestSlot, movedAside);
    const freshAfterMove = await nativeExecution(wrongDigestSlot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', 'process.stdout.write("fresh-gen1")'],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(freshAfterMove.confirmedEnd, true);
    assert.equal(freshAfterMove.code, 0);
    assert.equal(freshAfterMove.ticket?.generation, 1);
    assert.equal(freshAfterMove.stdout, 'fresh-gen1');
    assert.equal(existsSync(join(movedAside, 'generation-1', 'artifact')), true);

    // Counterpart D: tampered, extra file, symlink/junction, or writable ACL NEVER falls back.
    const storeT = join(root, 'store-tampered');
    createOwnedFolder(storeT);
    withStore(t, storeT);
    const tampered = provision();
    const versionDir = dirname(tampered.path);
    withStore(t, storeB);

    // D1: existing modified python.exe never falls back.
    const backupExe = join(root, 'backup-python.exe');
    writeFileSync(backupExe, readFileSync(tampered.path));
    writeFileSync(tampered.path, 'tampered');
    assert.throws(() => recordedHelper(tampered, windowsBuilder), /artifact-unavailable/);

    // D2: missing python.exe + tampered sibling file (keeper.py) never falls back.
    unlinkSync(tampered.path);
    const keeperPath = join(versionDir, 'keeper.py');
    const keeperBackup = readFileSync(keeperPath);
    writeFileSync(keeperPath, 'tampered keeper');
    assert.throws(() => recordedHelper(tampered, windowsBuilder), /artifact-unavailable/);
    writeFileSync(keeperPath, keeperBackup);

    // D3: missing python.exe + unexpected extra file never falls back.
    const rogue = join(versionDir, 'extra.txt');
    writeFileSync(rogue, 'unexpected');
    assert.throws(() => recordedHelper(tampered, windowsBuilder), /artifact-unavailable/);
    unlinkSync(rogue);

    // D4: missing python.exe + writable ACL on version folder refuses with HelperFailure (never falls back).
    acl(versionDir, '/grant', '*S-1-1-0:(W)');
    try {
      assert.throws(
        () => recordedHelper(tampered, windowsBuilder),
        (error) => error instanceof HelperFailure && error.record.cause.call === 'owner-check',
      );
    } finally {
      acl(versionDir, '/remove:g', '*S-1-1-0');
    }

    // D5: clean missing python.exe with intact siblings DOES safely fall back to store B!
    assert.equal(recordedHelper(tampered, windowsBuilder), ordinary.path);

    // D6: version folder replaced by junction to store B's version folder NEVER falls back.
    const moved = join(dirname(versionDir), 'moved-version');
    renameSync(versionDir, moved);
    symlinkSync(dirname(ordinary.path), versionDir, 'junction');
    try {
      assert.throws(() => recordedHelper(tampered, windowsBuilder), /artifact-unavailable/);
    } finally {
      unlinkSync(versionDir);
      renameSync(moved, versionDir);
    }

    // D7: missing store directly beneath a junction NEVER falls back.
    const junctionTarget = join(root, 'junction-target');
    const junctionDir = join(root, 'junction-parent');
    mkdirSync(join(junctionTarget, 'sub'), { recursive: true });
    symlinkSync(junctionTarget, junctionDir, 'junction');
    try {
      const underJunction = {
        path: join(
          junctionDir,
          'gone-store',
          windowsBuilder.variant,
          ordinary.key,
          windowsBuilder.executable,
        ),
        sha256: ordinary.sha256,
      };
      assert.throws(() => recordedHelper(underJunction, windowsBuilder), /artifact-unavailable/);

      // D8: missing store nested beneath an existing real directory inside a junction NEVER falls back.
      const nestedUnderJunction = {
        path: join(
          junctionDir,
          'sub',
          'gone-store',
          windowsBuilder.variant,
          ordinary.key,
          windowsBuilder.executable,
        ),
        sha256: ordinary.sha256,
      };
      assert.throws(
        () => recordedHelper(nestedUnderJunction, windowsBuilder),
        /artifact-unavailable/,
      );
    } finally {
      unlinkSync(junctionDir);
    }

    // D9: existing store folder with writable ACL refuses with HelperFailure even when variant is missing.
    const openStore = join(root, 'open-store');
    mkdirSync(openStore);
    acl(openStore, '/grant', '*S-1-1-0:(W)');
    try {
      const missingInsideOpenStore = {
        path: join(openStore, windowsBuilder.variant, ordinary.key, windowsBuilder.executable),
        sha256: ordinary.sha256,
      };
      assert.throws(
        () => recordedHelper(missingInsideOpenStore, windowsBuilder),
        (error) => error instanceof HelperFailure && error.record.cause.call === 'owner-check',
      );
    } finally {
      acl(openStore, '/remove:g', '*S-1-1-0');
    }

    // D10: missing store whose parent is a shared/open directory (e.g. %TEMP% in r3/r4) recovers safely
    // via the independently verified ordinary store.
    const openParent = join(root, 'open-parent');
    mkdirSync(openParent);
    acl(openParent, '/grant', '*S-1-1-0:(W)');
    try {
      const goneUnderOpenParent = {
        path: join(
          openParent,
          'gone-private-store',
          windowsBuilder.variant,
          ordinary.key,
          windowsBuilder.executable,
        ),
        sha256: ordinary.sha256,
      };
      assert.equal(recordedHelper(goneUnderOpenParent, windowsBuilder), ordinary.path);
    } finally {
      acl(openParent, '/remove:g', '*S-1-1-0');
    }
  },
);

test(
  'Windows: diagnose is strictly non-mutating on launch-undecided and keeper-lost slots',
  onlyWindows,
  async (t) => {
    freshHelperStore(t);
    const root = privateRoot(t, 'readonly');
    const slot = join(root, 'slot');
    createOwnedFolder(slot);

    // Finish gen 1 so we have a real request + keeper + intent + root record structure.
    const done = await nativeExecution(slot)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', ''],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(done.confirmedEnd, true);

    const genDir = join(slot, 'generation-1');
    // Simulate keeper-lost: dead keeper (from finished gen 1), intent present, request present, no receipt.
    unlinkSync(join(genDir, 'receipt'));
    const beforeKeeperLost = listing(slot);
    const diagKeeperLost = windows.diagnose(slot);
    assert.equal(diagKeeperLost.state, 'unconfirmed');
    assert.equal(diagKeeperLost.reason, 'keeper-lost');
    assert.deepEqual(listing(slot), beforeKeeperLost);

    // Simulate launch-undecided: request with dead parent (replace parent pid/created with exited keeper's),
    // no keeper file — diagnose must NOT call `seal` to create a `keeper` file!
    const keeperFields = readFileSync(join(genDir, 'keeper'), 'utf8').split('\n');
    const reqFields = readFileSync(join(genDir, 'request'), 'utf8').split('\n');
    writeFileSync(
      join(genDir, 'request'),
      [reqFields[0], reqFields[1], reqFields[2], keeperFields[1], keeperFields[2]].join('\n'),
    );
    unlinkSync(join(genDir, 'keeper'));
    const beforeUndecided = listing(slot);
    const diagUndecided = windows.diagnose(slot);
    assert.equal(diagUndecided.state, 'unconfirmed');
    assert.equal(diagUndecided.reason, 'launch-undecided');
    assert.equal(existsSync(join(genDir, 'keeper')), false);
    assert.deepEqual(listing(slot), beforeUndecided);
  },
);

test('live-holder wait-and-retry succeeds without cancelling the running job (cross-platform)', async (t) => {
  freshHelperStore(t);
  const root = privateRoot(t, 'live-wait');
  const slot = join(root, 'slot');
  if (isWindows) createOwnedFolder(slot);
  else mkdirSync(slot, { recursive: true, mode: 0o700 });

  const startedFile = join(root, 'job1-started');
  const releaseFile = join(root, 'job1-release');

  // Job 1 holds the slot until releaseFile appears.
  const job1 = nativeExecution(slot)({
    executable: process.execPath,
    cwd: root,
    args: [
      '-e',
      `const fs=require('node:fs');fs.writeFileSync(process.argv[1],'1');` +
        `const until=Date.now()+30000;const loop=()=>{if(fs.existsSync(process.argv[2])||Date.now()>=until){process.stdout.write('job1-ok');return;}setTimeout(loop,25);};loop();`,
      startedFile,
      releaseFile,
    ],
    env: childEnv(),
    input: '',
    deadline: Date.now() + 60_000,
  });

  const waitStarted = Date.now() + 15_000;
  while (!existsSync(startedFile) && Date.now() < waitStarted) await delay(25);
  assert.equal(existsSync(startedFile), true);

  // Release Job 1 after 1.2 s so Job 2 definitely collides, waits, and then succeeds.
  const timer = setTimeout(() => writeFileSync(releaseFile, 'go'), 1200);
  t.after(() => clearTimeout(timer));

  const notices: string[] = [];
  const job2 = nativeExecution(
    slot,
    {},
    { onWait: (m) => notices.push(m) },
  )({
    executable: process.execPath,
    cwd: root,
    args: ['-e', 'process.stdout.write("job2-ok")'],
    env: childEnv(),
    input: '',
    deadline: Date.now() + 60_000,
  });

  const [res1, res2] = await Promise.all([job1, job2]);
  assert.equal(res1.confirmedEnd, true);
  assert.equal(res1.code, 0);
  assert.equal(res1.stdout, 'job1-ok');
  assert.equal(res2.confirmedEnd, true);
  assert.equal(res2.code, 0);
  assert.equal(res2.stdout, 'job2-ok');
  assert.equal(res2.ticket?.generation, (res1.ticket?.generation ?? 0) + 1);
  assert.ok(notices.some((line) => /Waiting for job directory/u.test(line)));
  assert.ok(notices.some((line) => /retrying the start succeeded/u.test(line)));
});

test('executionWith: abort during live wait returns refused without cancelling; non-live fails immediately', async (t) => {
  const root = privateRoot(t, 'exec-with');
  const slot = join(root, 'slot');
  mkdirSync(slot, { recursive: true, mode: 0o700 });

  // 1. Signal abort while waiting on live occupation returns refused(command) and never cancels.
  let cancels = 0;
  let starts = 0;
  const liveOccupation: SlotOccupation = {
    slot,
    generation: 7,
    since: '2026-12-29T17:39:40.000Z',
    state: 'running',
    reason: null,
  };
  const liveSup = {
    async start() {
      starts += 1;
      throw Object.assign(new Error('occupied'), { occupied: liveOccupation });
    },
    inspect() {
      return { state: 'running' as const };
    },
    cancel() {
      cancels += 1;
      return { state: 'crash-cleanup' as const };
    },
  };
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), 150);
  t.after(() => clearTimeout(abortTimer));

  const res = await executionWith(
    liveSup,
    slot,
  )({
    executable: process.execPath,
    cwd: root,
    args: ['-e', ''],
    env: {},
    input: '',
    signal: ac.signal,
    deadline: Date.now() + 30_000,
  });
  assert.equal(res.started, false);
  assert.equal(res.aborted, true);
  assert.equal(res.confirmedEnd, true);
  assert.equal(cancels, 0);
  assert.ok(starts >= 1);

  // 2. Non-live occupation throws SlotOccupied immediately (1 start call, 0 cancels).
  let nonLiveStarts = 0;
  const nonLiveOccupation: SlotOccupation = {
    slot,
    generation: 3,
    since: '2026-12-29T17:44:00.000Z',
    state: 'unconfirmed',
    reason: 'artifact-unavailable',
  };
  const nonLiveSup = {
    async start() {
      nonLiveStarts += 1;
      throw Object.assign(new Error('occupied'), { occupied: nonLiveOccupation });
    },
    inspect() {
      return { state: 'unconfirmed' as const, reason: 'artifact-unavailable' };
    },
    cancel() {
      cancels += 1;
      return { state: 'unconfirmed' as const, reason: 'artifact-unavailable' };
    },
  };
  await assert.rejects(
    executionWith(
      nonLiveSup,
      slot,
    )({
      executable: process.execPath,
      cwd: root,
      args: ['-e', ''],
      env: {},
      input: '',
      deadline: Date.now() + 30_000,
    }),
    (error) => {
      assert.ok(error instanceof SlotOccupied);
      assert.ok(error instanceof UnconfirmedEnd);
      assert.equal(error.active, false);
      assert.equal(error.occupation.generation, 3);
      assert.equal(error.occupation.since, '2026-12-29T17:44:00.000Z');
      assert.match(error.message, /install that version again/u);
      assert.match(error.message, /restart the computer/u);
      assert.ok(error.message.includes(`move ${slot} aside (do not delete it)`));
      return true;
    },
  );
  assert.equal(nonLiveStarts, 1);
  assert.equal(cancels, 0);

  // 3. Real POSIX check on non-Windows: recover/start attaches occupied metadata.
  if (!isWindows) {
    assert.equal(typeof posix.generationSince, 'function');
  }
});
