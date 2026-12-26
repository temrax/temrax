// Plan-row and pre-round cure assertions for #653 (V1.121b + V1.124 + V1.206):
// covers all 7 pre-round product cures (#2, #3, #6, #8, #9, #10, C5 WSL underControls) and every
// gap named against the pinned QA plans (c65869bd, 21969e03). Sensitive fixtures are assembled dynamically so
// no test file contains literal secrets or diff headers.
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import crypto, { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { scopeBlock, scopedPrompt } from '@temrax/review';
import { bindRequest, buildView, requestObjection, RouterRefusal } from '@temrax/router';
import type { ReviewView } from '@temrax/router';
import { governanceRecordDigest, type RoleResult } from '@temrax/schema/governance';
import { localReport } from '@temrax/vcs-local';
import { run } from '../src/cli.ts';
import { helperDiagnosis } from '../src/doctor.ts';
import type { DoctorReport } from '../src/doctor.ts';
import { jobFailureMessage } from '../src/job-run.ts';
import { EXIT } from '../src/outcome.ts';
import { probeTracePasses, traceProbe } from '../src/probe.ts';
import {
  placedObjection,
  planHeading,
  planObjection,
  reviewRefusal,
  SCOPE_HEADING,
} from '../src/qa-plan-check.ts';
import { storeQa } from '../src/qa.ts';
import { sessionEvidence } from '../../router/src/launchers/evidence.ts';
import {
  launcherBinding,
  registerLauncher,
  wslLauncher,
} from '../../router/src/launchers/index.ts';
import {
  classifyCodex,
  codexArgs,
  codexBuilderDigest,
  codexCliProvider,
  codexConfig,
  linuxCodexCandidates,
  resolveLinuxCodexBinary,
} from '../../router/src/providers/codex-cli.ts';
import type { ProcessCommand } from '../../router/src/providers/process.ts';
import {
  codexStream,
  EXECUTABLE,
  launcher,
  lines,
  openaiPrimary,
  ran,
  readIn,
  THREAD,
  WORKDIR,
} from '../../router/test/support/fixtures.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { personalHost } from '../../router/test/support/personal-host.ts';
import { releaseFor } from '../../router/test/support/view.ts';
import {
  provisionHelper,
  PRUNE_AGE_MS,
  pruneHelpers,
  PUBLISH_PAUSE_MS,
  PUBLISH_WAIT_MS,
  publishVersion,
  releaseArtifact,
  useArtifact,
  variantFolder,
  versionKey,
} from '../../supervisor/src/artifact.ts';
import type { HelperBuilder, PublishHost } from '../../supervisor/src/artifact.ts';
import { darwinKeepers } from '../../supervisor/src/darwin/pins.ts';
import { darwinBuilder } from '../../supervisor/src/darwin/provision.ts';
import { Frames, frame } from '../../supervisor/src/frames.ts';
import {
  callCause,
  classifyHelper,
  HelperFailure,
  recordFirstCause,
} from '../../supervisor/src/helper.ts';
import { checkPrivateFolder, posixBuilder } from '../../supervisor/src/posix/compiler.ts';
import {
  checkOwnedFolder,
  createOwnedFolder,
  ownFolder,
} from '../../supervisor/src/windows/folders.ts';
import { inspect, RESERVATION_HELD, start } from '../../supervisor/src/windows/index.ts';
import type { Ticket } from '../../supervisor/src/windows/index.ts';
import { FIRST_START_MS, windowsBuilder } from '../../supervisor/src/windows/provision.ts';
import { freshHelperStore, privateTestFolder } from '../../supervisor/test/support/helper-store.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { injected } from '../../supervisor/test/support/inject.ts';
import { plantedHost } from '../../supervisor/test/support/planted-host.ts';
import { setup as setupQa } from './support/qa-world.ts';
import { compileStarter } from './support/stub-cli.ts';
import { gitPath, makeDoctorWorld, makeHost, makeWorld, RELEASE } from './support/world.ts';

const windows = process.platform === 'win32';
const supported = { skip: !(windows || process.platform === 'linux') };
const onWindows = { skip: !windows };
const AUTH_DETAIL = 'the Codex CLI subscription sign-in expired; sign in again with codex login';

async function makeView(secretPatterns: readonly string[] = []): Promise<ReviewView> {
  const objects = memoryObjects();
  const commit = objects.commit({ 'src/app.ts': 'export const answer = 41;\n' });
  return buildView({
    objects,
    base: commit,
    candidate: commit,
    security: { exclude: [], secretPatterns },
    baseOnly: true,
  });
}

function makeBuilder(
  variant: string,
  verify: (file: string) => void = () => {},
  prebuilt = false,
): { builder: HelperBuilder; counts: { build: number; verify: number } } {
  const counts = { build: 0, verify: 0 };
  const builder: HelperBuilder = {
    variant,
    executable: 'helper.bin',
    identity: () => 'plan-rows-653-' + variant,
    ...(prebuilt ? { prebuilt: true } : {}),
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
      verify(file);
    },
  };
  return { builder, counts };
}

function bindError(view: ReviewView, prompt: string): string | null {
  try {
    bindRequest(view, { operation: 'review', prompt });
    return null;
  } catch (error) {
    assert.ok(error instanceof RouterRefusal);
    assert.equal(error.code, 'request_refused');
    return error.message;
  }
}

const ROUND = { status: 'review', round: 1, shortCheck: false, scope: [], delta: [] } as never;
const composed = (
  file: string,
  plans: readonly { role: string; body: string }[],
  rounds = 2,
): string =>
  scopedPrompt(
    [file, ...plans.flatMap(({ role, body }) => [planHeading(role), body])].join('\n\n'),
    scopeBlock('reviewer', ROUND, rounds),
  );

function filesystemEntries(args: readonly string[]): string[] {
  const values = args.filter((_, i) => args[i - 1] === '-c');
  const raw = values.find((v) => v.startsWith('permissions.temrax_review='))!;
  const startIdx = raw.indexOf('filesystem={');
  assert.ok(startIdx !== -1, raw);
  let depth = 0;
  let endIdx = -1;
  const openIdx = startIdx + 'filesystem='.length;
  for (let i = openIdx; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}') {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  assert.ok(endIdx > openIdx, raw);
  const inner = raw.slice(openIdx + 1, endIdx);
  const entries: string[] = [];
  let cur = '';
  let nested = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '{') nested++;
    else if (ch === '}') nested--;
    if (ch === ',' && nested === 0) {
      if (cur) entries.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) entries.push(cur);
  return entries;
}

// ============================================================================
// Part A cures (#6, #8, #10) and QA-plan row assertions (A1-A14)
// ============================================================================

test(
  'Part A — Cure #6 (A2/A4/A7): releaseArtifact retries transient Windows holds and referenceEnded prunes lost current-gen references',
  supported,
  (t) => {
    freshHelperStore(t);
    const { builder } = makeBuilder('release-retry-x64');
    const artifact = provisionHelper(builder);
    const variant = variantFolder(builder);

    // 1. Windows transient EBUSY -> EPERM -> success removes the reference after 2 pauses.
    const token1 = randomUUID();
    const jobDir = privateTestFolder('temrax-cure6-job-');
    t.after(() => rmSync(jobDir, { recursive: true, force: true, maxRetries: 5 }));
    const gen1 = join(jobDir, 'generation-1');
    useArtifact(artifact, gen1, token1, builder);
    let now = 0;
    const pauses: number[] = [];
    const attempts: string[] = [];
    const winHost: PublishHost = {
      platform: 'win32',
      rename: () => {
        throw new Error('unused');
      },
      remove(path) {
        attempts.push(path);
        if (attempts.length === 1) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        if (attempts.length === 2) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        rmSync(path, { recursive: true, force: true });
      },
      pause(ms) {
        pauses.push(ms);
        now += ms;
      },
      now: () => now,
    };
    releaseArtifact(artifact, token1, winHost);
    assert.equal(attempts.length, 3);
    assert.deepEqual(pauses, [PUBLISH_PAUSE_MS, PUBLISH_PAUSE_MS]);
    assert.equal(existsSync(join(variant, 'refs', token1)), false);

    // 2. Non-Windows never retries EBUSY; Windows never retries ENOENT; permanent hold stops at 5,000 ms.
    let linuxCalls = 0;
    releaseArtifact(artifact, randomUUID(), {
      platform: 'linux',
      rename: () => {},
      remove() {
        linuxCalls++;
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      },
      pause() {
        assert.fail('Linux must never pause');
      },
      now: () => 0,
    });
    assert.equal(linuxCalls, 1);

    let enoentCalls = 0;
    releaseArtifact(artifact, randomUUID(), {
      platform: 'win32',
      rename: () => {},
      remove() {
        enoentCalls++;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      pause() {
        assert.fail('ENOENT must never pause');
      },
      now: () => 0,
    });
    assert.equal(enoentCalls, 1);

    let heldNow = 0;
    let heldCalls = 0;
    const heldPauses: number[] = [];
    releaseArtifact(artifact, randomUUID(), {
      platform: 'win32',
      rename: () => {},
      remove() {
        heldCalls++;
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      pause(ms) {
        heldPauses.push(ms);
        heldNow += ms;
      },
      now: () => heldNow,
    });
    assert.equal(heldNow, PUBLISH_WAIT_MS);
    assert.equal(heldPauses.length, PUBLISH_WAIT_MS / PUBLISH_PAUSE_MS);
    assert.equal(heldCalls, heldPauses.length + 1);

    // 3. referenceEnded recognizes a published current generation reserved by ANOTHER token (no gen-2).
    const losingToken = randomUUID();
    const winningToken = randomUUID();
    const reqId = randomUUID();
    useArtifact(artifact, gen1, losingToken, builder);
    mkdirSync(gen1, { recursive: true });
    writeFileSync(join(gen1, 'request'), [reqId, losingToken, 'fp', '1', '100'].join('\n'));
    const oldKey = artifact.key;
    const newKey = 'f'.repeat(64);
    assert.deepEqual(pruneHelpers(variant, newKey, builder, 0, Date.now() + 1_000), []);
    assert.equal(existsSync(join(variant, 'refs', losingToken)), true);

    writeFileSync(join(gen1, 'request'), [reqId, winningToken, 'fp', '1', '100'].join('\n'));
    assert.deepEqual(pruneHelpers(variant, newKey, builder, 0, Date.now() + 1_000), [oldKey]);
    assert.equal(existsSync(join(variant, 'refs', losingToken)), false);
  },
);

test('Part A — Cure #8 (A8/A11): darwinBuilder.verify throws a verify HelperFailure (timeout 5000 ms) cached in-process by provisionHelper', (t) => {
  freshHelperStore(t);
  const arch = process.arch === 'arm64' || process.arch === 'x64' ? process.arch : null;
  if (arch === null) return;
  const expectedPin = darwinKeepers[arch];
  let codesignCalls = 0;
  let codesignTimeout: number | undefined;
  let failCodesign = true;
  let builds = 0;

  const origSpawnSync = childProcess.spawnSync;
  const origCreateHash = crypto.createHash;
  const targetCp = childProcess as unknown as Record<string, unknown>;
  const targetCrypto = crypto as unknown as Record<string, unknown>;
  targetCp['spawnSync'] = (file: string, args: readonly string[], opts?: { timeout?: number }) => {
    if (file === '/usr/bin/codesign') {
      codesignCalls++;
      codesignTimeout = opts?.timeout;
      return {
        pid: 0,
        output: [null, '', ''],
        stdout: '',
        stderr: '',
        status: failCodesign ? 1 : 0,
        signal: null,
      };
    }
    return origSpawnSync(file, args, opts as never);
  };
  targetCrypto['createHash'] = (alg: string) => {
    const real = origCreateHash(alg);
    let sawKeeper = false;
    return {
      update(data: unknown, ...rest: unknown[]) {
        if (Buffer.isBuffer(data) && data.toString('utf8') === 'DARWIN-KEEPER-STUB')
          sawKeeper = true;
        real.update(data as never, ...(rest as []));
        return this;
      },
      digest(enc?: crypto.BinaryToTextEncoding) {
        return sawKeeper && enc === 'hex' ? expectedPin : real.digest(enc as never);
      },
    };
  };
  syncBuiltinESMExports();
  try {
    const cure8Id = 'cure8-' + randomUUID();
    const builder: HelperBuilder = {
      ...darwinBuilder,
      variant: 'darwin-cure8-' + arch,
      identity: () => cure8Id,
      createFolder: windows ? createOwnedFolder : posixBuilder.createFolder,
      ownFolder: windows ? ownFolder : posixBuilder.ownFolder,
      checkFolder: windows ? checkOwnedFolder : checkPrivateFolder,
      build(dir) {
        builds++;
        const file = join(dir, 'keeper');
        writeFileSync(file, 'DARWIN-KEEPER-STUB');
        return file;
      },
    };
    let firstFailure: unknown;
    try {
      provisionHelper(builder);
      assert.fail('expected verify HelperFailure');
    } catch (error) {
      firstFailure = error;
    }
    assert.ok(firstFailure instanceof HelperFailure);
    assert.equal(firstFailure.record.cause.call, 'verify');
    assert.equal(firstFailure.record.cause.detail, 'macos-signature-invalid');
    assert.equal(codesignTimeout, 5000);
    assert.deepEqual(readdirSync(variantFolder(builder)), []);

    failCodesign = false;
    assert.throws(
      () => provisionHelper(builder),
      (error) => error === firstFailure,
    );
    assert.equal(builds, 1);
    assert.equal(codesignCalls, 1);
    assert.deepEqual(readdirSync(variantFolder(builder)), []);
  } finally {
    targetCp['spawnSync'] = origSpawnSync;
    targetCrypto['createHash'] = origCreateHash;
    syncBuiltinESMExports();
  }
});

test('Part A — Cure #10 (A6): doctor forwards native.launcher reserve reservation-held failures (including real Windows start) and keeps plain reserve general', async (t) => {
  const folder = 'X:\\invented\\jobs\\attempt-cure10';
  const heldDetail = `reservation-held: another program, probably a virus scanner, holds the new files in ${folder}; start again`;
  const runWithLauncherFailure = async (detail: string) => {
    const world = makeDoctorWorld(t);
    const failure = classifyHelper(
      callCause('reserve', 'X:\\invented\\jobs', {}, detail),
      Date.now(),
    );
    const host = {
      ...world.host,
      execution: (slot: string) =>
        slot.endsWith('launcher')
          ? async () => {
              throw failure;
            }
          : world.host.execution(slot),
    };
    const exit = await run(['doctor'], host as never);
    return { exit, report: JSON.parse(world.lines.at(-1)!) as DoctorReport };
  };

  const held = await runWithLauncherFailure(heldDetail);
  assert.equal(held.exit, EXIT.domainBlocked);
  const expectedHeldStep = `Another program, probably a virus scanner, holds the new files in ${folder}. Start the command again. No process was started.`;
  assert.equal(
    held.report.operatorSteps.filter((step) => step === expectedHeldStep).length,
    1,
    JSON.stringify(held.report.operatorSteps),
  );

  const nonHeld = await runWithLauncherFailure('reserve-other');
  assert.equal(nonHeld.exit, EXIT.domainBlocked);
  assert.ok(
    !nonHeld.report.operatorSteps.some((step) => step.includes('virus scanner')),
    JSON.stringify(nonHeld.report.operatorSteps),
  );

  // On Windows, exercise doctor through the real `start()` reservation path with planted EBUSY.
  if (windows) {
    freshHelperStore(t);
    const world = makeDoctorWorld(t);
    let realSlot = '';
    let realAttempt = '';
    const host = {
      ...world.host,
      execution: (slot: string) =>
        slot.endsWith('launcher')
          ? async (command: { executable: string; cwd: string; args: readonly string[] }) => {
              realSlot = slot;
              createOwnedFolder(slot);
              const { host: pHost } = plantedHost({ always: 'EBUSY' });
              try {
                await start(
                  slot,
                  {
                    executable: command.executable,
                    cwd: command.cwd,
                    args: [...command.args],
                    timeoutMs: 200,
                  },
                  randomUUID(),
                  pHost,
                );
              } catch (error) {
                const [attempt] = readdirSync(slot).filter((name) => name.startsWith('attempt-'));
                realAttempt = attempt ?? '';
                throw error;
              }
              throw new Error('unexpected start success');
            }
          : world.host.execution(slot),
    };
    const exit = await run(['doctor'], host as never);
    const rep = JSON.parse(world.lines.at(-1)!) as DoctorReport;
    assert.equal(exit, EXIT.domainBlocked);
    assert.ok(realSlot.endsWith('launcher'));
    assert.ok(realAttempt.startsWith('attempt-'), `missing attempt folder in ${realSlot}`);
    const expectedRealHeldStep = `Another program, probably a virus scanner, holds the new files in ${join(realSlot, realAttempt)}. Start the command again. No process was started.`;
    assert.equal(
      rep.operatorSteps.filter((step) => step === expectedRealHeldStep).length,
      1,
      JSON.stringify(rep.operatorSteps),
    );
  }

  // A6 exact general step for plain helper-publish-failed (no scanner advice).
  assert.deepEqual(
    helperDiagnosis(
      [
        {
          outcome: 'helper_start_failed',
          cause: {
            call: 'provision',
            executable: 'invented',
            code: null,
            errno: null,
            status: null,
            signal: null,
            detail: 'helper-publish-failed',
          },
          evidence: 'not_queried',
          policy: null,
        },
      ],
      'not_elevated',
    ).steps,
    [
      "The supervisor's helper invented failed at provision: it gave no usable answer (helper-publish-failed). Supervised work cannot start until it runs; no process was started.",
    ],
  );
});

test(
  'Part A — A5/A8/A10/A11/A13: exact 7d vs 7d-1ms pruning + outside link preserved, verify counts, compiled recovery, verify timeouts, and A13 cold advice',
  supported,
  async (t) => {
    freshHelperStore(t);

    // A5: exact seven days (T - PRUNE_AGE_MS) removed; 1 ms younger (T - (PRUNE_AGE_MS - 1)) stays;
    // build-notes & build-Old004 content preserved; external symlink/junction target file stays intact.
    const { builder: b5 } = makeBuilder('a5-prune-x64');
    const v5 = variantFolder(b5);
    const firstArtifact = provisionHelper(b5);
    const T = Date.UTC(2026, 11, 26, 12, 0, 0);
    const exactOldDir = join(v5, 'build-Old001');
    const oneMsYoung = join(v5, 'build-Yng002');
    const notes = join(v5, 'build-notes');
    const file = join(v5, 'build-Old004');
    const outsideTarget = privateTestFolder('temrax-a5-outside-');
    t.after(() => rmSync(outsideTarget, { recursive: true, force: true, maxRetries: 5 }));
    const outsideFile = join(outsideTarget, 'keep-outside.txt');
    writeFileSync(outsideFile, 'outside-bytes');
    const linkDir = join(v5, 'build-Lnk005');
    mkdirSync(exactOldDir, { recursive: true });
    mkdirSync(oneMsYoung, { recursive: true });
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, 'keep.txt'), 'notes-bytes');
    writeFileSync(file, 'file-bytes');
    symlinkSync(outsideTarget, linkDir, windows ? 'junction' : 'dir');
    const exactAt = new Date(T - PRUNE_AGE_MS);
    const oneMsAfter = new Date(T - (PRUNE_AGE_MS - 1));
    for (const p of [exactOldDir, notes, file]) utimesSync(p, exactAt, exactAt);
    try {
      lutimesSync(linkDir, exactAt, exactAt);
    } catch {
      // Some Windows junction setups ignore lutimesSync; target stays aged too.
    }
    utimesSync(outsideTarget, exactAt, exactAt);
    // Add 0.25 ms to avoid float-seconds rounding down to exactAt on Linux ext4/overlayfs.
    const youngSeconds = (oneMsAfter.getTime() + 0.25) / 1000;
    utimesSync(oneMsYoung, youngSeconds, youngSeconds);
    assert.equal(Math.floor(lstatSync(exactOldDir).mtimeMs), exactAt.getTime());
    assert.equal(Math.floor(lstatSync(oneMsYoung).mtimeMs), oneMsAfter.getTime());
    assert.deepEqual(pruneHelpers(v5, firstArtifact.key, b5, PRUNE_AGE_MS, T), []);
    assert.equal(existsSync(exactOldDir), false);
    assert.equal(existsSync(oneMsYoung), true);
    assert.equal(lstatSync(linkDir).isSymbolicLink(), true);
    assert.equal(readFileSync(join(notes, 'keep.txt'), 'utf8'), 'notes-bytes');
    assert.equal(readFileSync(file, 'utf8'), 'file-bytes');
    assert.equal(readFileSync(outsideFile, 'utf8'), 'outside-bytes');

    // Automatic cleanup after publishing a new version.
    const autoOld = join(v5, 'build-Aut009');
    mkdirSync(autoOld, { recursive: true });
    const ancient = new Date(Date.now() - PRUNE_AGE_MS - 60_000);
    utimesSync(autoOld, ancient, ancient);
    const b5Next: HelperBuilder = { ...b5, identity: () => 'plan-rows-653-a5-v2' };
    provisionHelper(b5Next);
    assert.equal(existsSync(autoOld), false);

    // A8: verify count inside verifier: 1 build, 1 check across 2 calls; fresh prebuilt publishes cleanly.
    let refuseA8 = true;
    const a8Refusal = classifyHelper(
      callCause('verify', 'invented-a8', {}, 'planted-a8'),
      Date.now(),
    );
    const { builder: b8Fail, counts: c8Fail } = makeBuilder(
      'a8-fail-x64',
      () => {
        if (refuseA8) throw a8Refusal;
      },
      true,
    );
    assert.throws(
      () => provisionHelper(b8Fail),
      (e) => e === a8Refusal,
    );
    refuseA8 = false;
    assert.throws(
      () => provisionHelper(b8Fail),
      (e) => e === a8Refusal,
    );
    assert.deepEqual(c8Fail, { build: 1, verify: 1 });
    assert.deepEqual(readdirSync(variantFolder(b8Fail)), []);

    const { builder: b8Ok, counts: c8Ok } = makeBuilder('a8-ok-x64', () => {}, true);
    const okArt = provisionHelper(b8Ok);
    assert.deepEqual(c8Ok, { build: 1, verify: 1 });
    assert.deepEqual(readdirSync(variantFolder(b8Ok)), [okArt.key]);

    // A10: compiled failure preserves bytes, 0 builds; removing it allows 1 build + publish.
    const { builder: b10, counts: c10 } = makeBuilder('a10-compiled-x64', () => {}, false);
    const v10 = variantFolder(b10);
    const failedDir = join(v10, 'failed-' + versionKey(b10));
    mkdirSync(failedDir, { recursive: true });
    recordFirstCause(failedDir, a8Refusal.record);
    const causePath = join(failedDir, 'helper-failure');
    const causeBytes = readFileSync(causePath, 'utf8');
    assert.throws(
      () => provisionHelper(b10),
      (e) => e instanceof HelperFailure && e.record.cause.detail === 'planted-a8',
    );
    assert.equal(c10.build, 0);
    assert.equal(readFileSync(causePath, 'utf8'), causeBytes);
    rmSync(failedDir, { recursive: true, force: true });
    const built10 = provisionHelper(b10);
    assert.equal(c10.build, 1);
    assert.deepEqual(readdirSync(v10), [built10.key]);
    assert.equal(windowsBuilder.prebuilt, true);
    assert.equal(darwinBuilder.prebuilt, true);
    const packagedLinux = !import.meta.resolve('@temrax/supervisor/posix').endsWith('.ts');
    assert.equal(Boolean(posixBuilder.prebuilt), packagedLinux);

    // A11: Windows first verify uses verb `birth`, current PID, and 15,000 ms; Linux verify uses `[]` and 5,000 ms.
    assert.equal(FIRST_START_MS, 15_000);
    let winArgs: readonly string[] | undefined;
    let winTimeout: number | undefined;
    await injected(
      {
        spawnSync: (_orig, _file, args, opts) => {
          winArgs = args as readonly string[];
          winTimeout = (opts as { timeout?: number } | undefined)?.timeout;
          return { status: 0, signal: null, stdout: '1'.repeat(17), stderr: '' };
        },
      },
      () => windowsBuilder.verify('X:\\invented\\python.exe'),
    );
    assert.equal(winTimeout, 15_000);
    assert.ok(winArgs?.includes('birth') && winArgs.includes(String(process.pid)), String(winArgs));

    let linuxFile = '/invented/keeper';
    if (posixBuilder.prebuilt) {
      const tmp = mkdtempSync(join(tmpdir(), 'temrax-a11-posix-'));
      t.after(() => rmSync(tmp, { recursive: true, force: true }));
      linuxFile = posixBuilder.build(tmp);
    }
    let linuxArgs: readonly string[] | undefined;
    let linuxTimeout: number | undefined;
    await injected(
      {
        spawnSync: (_orig, _file, args, opts) => {
          linuxArgs = args as readonly string[];
          linuxTimeout = (opts as { timeout?: number } | undefined)?.timeout;
          return { status: 2, signal: null, stdout: '', stderr: '' };
        },
      },
      () => posixBuilder.verify(linuxFile),
    );
    assert.deepEqual(linuxArgs, []);
    assert.equal(linuxTimeout, 5_000);

    // A13: cold doctor with another variant's failed-<hash> verifies unrelated folder survives intact
    // and exact operatorSteps member matches prebuilt (Windows/packaged) vs compiled (source Linux).
    const world13 = makeDoctorWorld(t);
    const store13 = freshHelperStore(t);
    const otherFailed = join(store13, 'older-variant', 'failed-' + 'b'.repeat(64));
    mkdirSync(otherFailed, { recursive: true });
    writeFileSync(join(otherFailed, 'keep.txt'), 'preserve-me');
    const isVerify = (f: string, a?: readonly string[]) =>
      windows
        ? basename(f) === 'python.exe' && a?.[4] === 'birth'
        : basename(f) === 'keeper' && a?.length === 0;
    const orig13 = childProcess.spawnSync;
    childProcess.spawnSync = ((f: string, a?: readonly string[], o?: object) =>
      isVerify(f, a)
        ? {
            pid: 0,
            output: [null, '', ''],
            stdout: '',
            stderr: '',
            status: null,
            signal: null,
            error: Object.assign(new Error('planted'), { code: 'UNKNOWN', errno: -4094 }),
          }
        : orig13(f, a ?? [], o ?? {})) as typeof orig13;
    syncBuiltinESMExports();
    let exit13: number;
    try {
      exit13 = await run(['doctor'], world13.host);
    } finally {
      childProcess.spawnSync = orig13;
      syncBuiltinESMExports();
    }
    const rep13 = JSON.parse(world13.lines.at(-1)!) as DoctorReport;
    assert.equal(exit13, EXIT.domainBlocked);
    const helper13 = rep13.checks.find((c) => c.id === 'native.helper');
    assert.equal(helper13?.status, 'blocked');
    assert.equal(helper13?.reason, 'helper_start_failed');
    assert.equal(readFileSync(join(otherFailed, 'keep.txt'), 'utf8'), 'preserve-me');
    const prebuiltAdvice =
      'The check of the helper that comes with the installation failed. Nothing of it is recorded: once the cause is fixed, start the command again and the helper is checked anew.';
    const currentVariantDir = join(
      store13,
      windows ? windowsBuilder.variant : posixBuilder.variant,
    );
    const currentFailed = existsSync(currentVariantDir)
      ? readdirSync(currentVariantDir).filter((name) => name.startsWith('failed-'))
      : [];
    if (windows || packagedLinux) {
      assert.equal(currentFailed.length, 0, JSON.stringify(currentFailed));
      assert.ok(rep13.operatorSteps.includes(prebuiltAdvice), JSON.stringify(rep13.operatorSteps));
      assert.ok(!rep13.operatorSteps.some((s) => s.includes('failed-')));
    } else {
      assert.equal(currentFailed.length, 1, JSON.stringify(currentFailed));
      assert.ok(
        rep13.operatorSteps.some(
          (s) =>
            s.includes('A failed helper build is recorded in the helper store') &&
            s.includes('Remove that folder once the cause is fixed to allow one new build.'),
        ),
        JSON.stringify(rep13.operatorSteps),
      );
      assert.ok(!rep13.operatorSteps.includes(prebuiltAdvice));
    }
  },
);

test('Part A — A12: unexpected TypeError emits exactly one JSON line with exit 4, closed code allowlist, and absent code omitted', async (t) => {
  const cases: readonly (readonly [string | undefined, boolean])[] = [
    ['EPERM', true],
    ['EBUSY', true],
    ['EACCES', true],
    ['ENOSPC', false],
    ['OTHER_CODE', false],
    ['EPERM extra free text', false],
    [undefined, false],
  ];
  for (const [code, keep] of cases) {
    const { host, lines: output } = makeHost(t);
    const marker = 'SECRET-INPUT-MARKER-' + (code ?? 'NONE');
    const err = new TypeError(`msg ${marker} X:\\secret\\path`);
    if (code !== undefined) Object.assign(err, { code });
    const failing = new Proxy(host, {
      get(target, property, receiver) {
        if (property === 'home') throw err;
        return Reflect.get(target, property, receiver);
      },
    });
    const exit = await run(['slot', 'status'], failing);
    assert.equal(exit, 4);
    assert.equal(output.length, 1);
    assert.deepEqual(JSON.parse(output[0]!), {
      command: 'slot',
      exit: 4,
      failure: 'TypeError',
      ...(keep ? { code } : {}),
    });
    assert.ok(!output[0]!.includes(marker) && !output[0]!.includes('secret'));
  }
});

test('Part A — A14 unit: publishVersion 250ms [100,100,50] and fractional ceiling 100.2ms [100,1]', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-a14-frac-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const runLimit = (limit: number) => {
    const id = randomUUID();
    const staged = join(root, 's-' + id);
    const target = join(root, 't-' + id);
    mkdirSync(staged);
    const { host, seen } = plantedHost({ always: 'EBUSY' });
    const outcome = publishVersion(staged, target, host, limit);
    return { outcome, seen };
  };
  const r250 = runLimit(250);
  assert.equal(r250.outcome, 'held');
  assert.equal(r250.seen.renames, 3);
  assert.deepEqual(r250.seen.pauses, [100, 100, 50]);
  const rFrac = runLimit(100.2);
  assert.equal(rFrac.outcome, 'held');
  assert.equal(rFrac.seen.renames, 2);
  assert.deepEqual(rFrac.seen.pauses, [100, 1]);
});

test(
  'Part A — A1/A3/A4/A7/A11/A14 (Windows): EACCES, exact invalid-generation vs invalid-reservation, ordinary 5000ms call, keeper argv (2000/1800/100), and launch-failed after exe.checked() expiry',
  onWindows,
  async (t) => {
    const ended = async (ticket: Ticket) => {
      for (
        const end = Date.now() + 60_000;
        inspect(ticket).state !== 'confirmed-end';
        await delay(50)
      )
        assert.ok(Date.now() < end, `job ${inspect(ticket).state}`);
    };
    const slot = () => {
      freshHelperStore(t);
      const dir = privateTestFolder('temrax-a-win-');
      t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
      return {
        dir,
        cmd: { executable: process.execPath, cwd: dir, args: ['-e', ''] },
        refs: () => {
          const r = join(variantFolder(windowsBuilder), 'refs');
          return existsSync(r) ? readdirSync(r) : [];
        },
        attempts: () => readdirSync(dir).filter((n) => n.startsWith('attempt-')),
        gens: () => readdirSync(dir).filter((n) => n.startsWith('generation-')),
      };
    };

    // A1 + A11: single EACCES -> 2 renames, 1 pause of 100 ms; ordinary Windows helper `birth` call gets 5,000 ms.
    {
      const s = slot();
      const { host, seen } = plantedHost(['EACCES']);
      const timeouts: number[] = [];
      let ticket!: Ticket;
      await injected(
        {
          spawnSync: (orig, file, args, opts) => {
            const list = args as readonly string[] | undefined;
            if (list?.includes('birth')) {
              const timeout = (opts as { timeout?: number } | undefined)?.timeout;
              if (timeout !== undefined) timeouts.push(timeout);
            }
            return orig(file as never, args as never, opts as never);
          },
        },
        async () => {
          ticket = await start(s.dir, s.cmd, randomUUID(), host);
        },
      );
      assert.equal(ticket.generation, 1);
      assert.deepEqual(seen, { renames: 2, pauses: [100] });
      assert.ok(timeouts.includes(5000), `expected ordinary 5000 ms call in ${timeouts}`);
      await ended(ticket);
    }

    // A4: retained attempt is a real directory, 0 generations, 0 refs; ENOSPC retry succeeds.
    {
      const s = slot();
      const { host, seen } = plantedHost(['ENOSPC']);
      await assert.rejects(start(s.dir, s.cmd, randomUUID(), host), /ENOSPC/u);
      assert.deepEqual(seen, { renames: 1, pauses: [] });
      assert.equal(s.attempts().length, 1);
      assert.equal(lstatSync(join(s.dir, s.attempts()[0]!)).isDirectory(), true);
      assert.deepEqual([s.gens(), s.refs()], [[], []]);
      const okTicket = await start(s.dir, s.cmd);
      assert.equal(okTicket.generation, 1);
      await ended(okTicket);
    }

    // A7: exact `invalid-generation` on pre-existing foreign file; exact `invalid-reservation` after `taken`.
    {
      const s = slot();
      const foreign = join(s.dir, 'generation-1');
      writeFileSync(foreign, 'keep-foreign');
      const { host, seen } = plantedHost(['EEXIST']);
      await assert.rejects(start(s.dir, s.cmd, randomUUID(), host), /^Error: invalid-generation$/u);
      assert.equal(readFileSync(foreign, 'utf8'), 'keep-foreign');
      assert.equal(seen.pauses.length, 0);
    }
    {
      const s = slot();
      const taken = join(s.dir, 'generation-1');
      const { host, seen } = plantedHost({ always: 'EPERM' }, (pause) => {
        if (pause === 1) writeFileSync(taken, 'appeared-during-wait');
      });
      await assert.rejects(
        start(s.dir, s.cmd, randomUUID(), host),
        /^Error: invalid-reservation$/u,
      );
      assert.equal(readFileSync(taken, 'utf8'), 'appeared-during-wait');
      assert.deepEqual(seen, { renames: 1, pauses: [100] });
    }

    // A14: capture actual keeper spawn argv timeout ("2000", "1800", "100") and zero spawns on exhausted 20/21/40 EBUSY.
    for (const [refusalCount, expectedArg] of [
      [0, '2000'],
      [2, '1800'],
      [19, '100'],
    ] as const) {
      const s = slot();
      const { host } = plantedHost(Array.from({ length: refusalCount }, () => 'EBUSY'));
      let capturedTimeoutArg: string | undefined;
      let launches = 0;
      let ticket!: Ticket;
      await injected(
        {
          spawn: (orig, file, args, opts) => {
            launches++;
            const list = args as readonly string[];
            const cwdIndex = list.lastIndexOf(s.dir);
            if (cwdIndex !== -1) capturedTimeoutArg = list[cwdIndex + 1];
            return orig(file as never, args as never, opts as never);
          },
        },
        async () => {
          ticket = await start(s.dir, { ...s.cmd, timeoutMs: 2000 }, randomUUID(), host);
        },
      );
      assert.equal(launches, 1, `refusals=${refusalCount}`);
      assert.equal(capturedTimeoutArg, expectedArg, `refusals=${refusalCount}`);
      await ended(ticket);
    }
    for (const count of [20, 21, 40]) {
      const s = slot();
      const { host, seen } = plantedHost(Array.from({ length: count }, () => 'EBUSY'));
      let launches = 0;
      await injected(
        {
          spawn: (orig, file, args, opts) => {
            launches++;
            return orig(file as never, args as never, opts as never);
          },
        },
        async () => {
          await assert.rejects(
            start(s.dir, { ...s.cmd, timeoutMs: 2000 }, randomUUID(), host),
            (error: unknown) =>
              error instanceof HelperFailure &&
              error.record.outcome === 'helper_start_failed' &&
              error.record.cause.call === 'reserve' &&
              error.record.cause.detail?.startsWith(RESERVATION_HELD + ':') === true,
          );
        },
      );
      assert.equal(seen.renames, 20, `count=${count}`);
      assert.equal(seen.pauses.length, 20, `count=${count}`);
      assert.equal(launches, 0, `count=${count}`);
      assert.deepEqual([s.gens(), s.refs()], [[], []]);
    }

    // A14: finite deadline shorter than timeoutMs expiring during wait -> 0 generations, 0 spawns.
    {
      const s = slot();
      const { host, seen } = plantedHost({ always: 'EBUSY' });
      let launches = 0;
      await injected(
        {
          spawn: (orig, file, args, opts) => {
            launches++;
            return orig(file as never, args as never, opts as never);
          },
        },
        async () => {
          await assert.rejects(
            start(
              s.dir,
              { ...s.cmd, timeoutMs: 5000, deadline: Date.now() + 1500 },
              randomUUID(),
              host,
            ),
            HelperFailure,
          );
        },
      );
      assert.ok(seen.pauses.length > 0 && seen.pauses.length <= 15, `pauses=${seen.pauses.length}`);
      assert.equal(launches, 0);
      assert.deepEqual([s.gens(), s.refs()], [[], []]);
    }

    // A14: finite deadline expiring during exe.checked() after publication -> 0 spawns AND inspect === 'launch-failed'.
    {
      const s = slot();
      const base = plantedHost(Array.from({ length: 17 }, () => 'EBUSY'));
      let reads = 0;
      let published = false;
      let postReads = 0;
      let launches = 0;
      const host: PublishHost = {
        ...base.host,
        rename(from, to) {
          base.host.rename(from, to);
          published = true;
        },
        now: () => {
          reads++;
          if (reads === 1) return 0;
          if (!published) return 200 + base.host.now();
          postReads++;
          return 200 + base.host.now() + (postReads >= 2 ? 120 : 0);
        },
      };
      await injected(
        {
          spawn: (orig, file, args, opts) => {
            launches++;
            return orig(file as never, args as never, opts as never);
          },
        },
        async () => {
          await assert.rejects(
            start(
              s.dir,
              { ...s.cmd, timeoutMs: 2000, deadline: Date.now() + 2500 },
              randomUUID(),
              host,
            ),
            /launch-timeout/u,
          );
        },
      );
      assert.equal(launches, 0);
      assert.equal(existsSync(join(s.dir, 'generation-1', 'root')), false);
      const reqLines = readFileSync(join(s.dir, 'generation-1', 'request'), 'utf8').split('\n');
      assert.equal(
        inspect({ slot: s.dir, generation: 1, token: reqLines[1]! }).state,
        'launch-failed',
      );
    }

    // A14 retry after `taken` (relative timeoutMs = 2000): first publication spends 10 pauses
    // (1000 ms), then finds an ended generation-1 there; the retry on generation-2 gets ONLY the
    // remaining 1000 ms (both exhausted at 10 more pauses and succeeding after 3 pauses -> 700 ms).
    {
      // Prepare one real ended generation folder we can drop into `generation-1` at pause 10.
      const donor = slot();
      const donorTicket = await start(donor.dir, donor.cmd, randomUUID());
      await ended(donorTicket);
      const donorGen = join(donor.dir, 'generation-1');

      // Subcase 1: retry spends its remaining 1000 ms (10 more pauses -> 20 total) and refuses.
      {
        const s = slot();
        let pauseCount = 0;
        let nowMs = 0;
        let renames = 0;
        const pauses: number[] = [];
        const host: PublishHost = {
          platform: 'win32',
          now: () => nowMs,
          pause(ms) {
            pauseCount += 1;
            pauses.push(ms);
            nowMs += ms;
            if (pauseCount === 10) renameSync(donorGen, join(s.dir, 'generation-1'));
          },
          rename(_from, to) {
            renames += 1;
            if (to.endsWith('generation-1') && pauseCount >= 10) {
              const err = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
              throw err;
            }
            const err = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
            throw err;
          },
        };
        let launches = 0;
        await injected(
          {
            spawn: (orig, file, args, opts) => {
              launches++;
              return orig(file as never, args as never, opts as never);
            },
          },
          async () => {
            await assert.rejects(
              start(s.dir, { ...s.cmd, timeoutMs: 2000 }, randomUUID(), host),
              (error: unknown) =>
                error instanceof HelperFailure &&
                error.record.outcome === 'helper_start_failed' &&
                error.record.cause.call === 'reserve' &&
                error.record.cause.detail?.startsWith(RESERVATION_HELD + ':') === true,
            );
          },
        );
        assert.equal(pauses.length, 20, `expected 10+10 pauses, got ${pauses.length}`);
        assert.equal(nowMs, 2000);
        assert.equal(renames, 20);
        assert.equal(launches, 0);
        assert.deepEqual(s.gens(), ['generation-1']);
      }

      // Subcase 2: retry succeeds after 3 pauses on generation-2 -> keeper receives remaining 700 ms.
      {
        const donor2 = slot();
        const donorTicket2 = await start(donor2.dir, donor2.cmd, randomUUID());
        await ended(donorTicket2);
        const s = slot();
        let pauseCount = 0;
        let nowMs = 0;
        let gen2Fails = 0;
        const host: PublishHost = {
          platform: 'win32',
          now: () => nowMs,
          pause(ms) {
            pauseCount += 1;
            nowMs += ms;
            if (pauseCount === 10)
              renameSync(join(donor2.dir, 'generation-1'), join(s.dir, 'generation-1'));
          },
          rename(from, to) {
            if (to.endsWith('generation-1')) {
              const code = pauseCount >= 10 ? 'EEXIST' : 'EBUSY';
              throw Object.assign(new Error(code), { code });
            }
            if (gen2Fails < 3) {
              gen2Fails += 1;
              throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
            }
            renameSync(from, to);
          },
        };
        let capturedTimeoutArg: string | undefined;
        let ticket!: Ticket;
        await injected(
          {
            spawn: (orig, file, args, opts) => {
              const list = args as readonly string[];
              const cwdIndex = list.lastIndexOf(s.dir);
              if (cwdIndex !== -1) capturedTimeoutArg = list[cwdIndex + 1];
              return orig(file as never, args as never, opts as never);
            },
          },
          async () => {
            ticket = await start(s.dir, { ...s.cmd, timeoutMs: 2000 }, randomUUID(), host);
          },
        );
        assert.equal(ticket.generation, 2);
        assert.equal(pauseCount, 13);
        assert.equal(capturedTimeoutArg, '700');
        await ended(ticket);
      }
    }
  },
);

// ============================================================================
// Part B cures (#2, #3, #9) and QA-plan row assertions (B1-B13)
// ============================================================================

test('Part B — Cures #2, #3 & #9 (B8/B9/B12): trailing scope newline, no dash placeholder, missing-plan heading order, and line-only placement', async () => {
  // Cure #2: pattern requiring the trailing newline after `## Review scope`.
  const scopeNl = await makeView(['See also\\n\\n## Review scope\\n']);
  const bodyNl = '# Test plan\nSee also';
  assert.equal(placedObjection(scopeNl, bodyNl), null);
  assert.notEqual(
    requestObjection(scopeNl, composed('Review this.', [{ role: 'qa', body: bodyNl }])),
    null,
  );
  assert.notEqual(planObjection(scopeNl, 'qa', bodyNl, []), null);
  assert.match(
    reviewRefusal(
      scopeNl,
      composed('Review this.', [{ role: 'qa', body: bodyNl }]),
      'Review this.',
      [{ role: 'qa', body: bodyNl }],
    ) ?? '',
    /^The QA plan for qa holds /u,
  );

  // Cure #3: pattern matching `(evidence only)\n\n-` must NOT be masked by an internal `-` placeholder.
  const dashRule = await makeView(['evidence only\\)\\n\\n-']);
  const dashBody = '- edge item';
  assert.equal(placedObjection(dashRule, dashBody), null);
  assert.notEqual(planObjection(dashRule, 'qa', dashBody, []), null);
  const fixedOnly = await makeView(['evidence only\\)\\n\\n']);
  assert.equal(planObjection(fixedOnly, 'qa', dashBody, []), null);

  // Cure #9: missing second role (`body: null`) preserves its heading after the first plan in reviewRefusal.
  const nextHeading = await makeView(['EdgeWord\\n\\nQA plan for perf \\(evidence only\\)']);
  const reqMissing = scopedPrompt(
    [
      'Prompt.',
      planHeading('security'),
      '# Plan\nEdgeWord',
      planHeading('perf'),
      'No current QA plan.',
    ].join('\n\n'),
    scopeBlock('reviewer', ROUND, 2),
  );
  assert.match(
    reviewRefusal(nextHeading, reqMissing, 'Prompt.', [
      { role: 'security', body: '# Plan\nEdgeWord' },
      { role: 'perf', body: null },
    ]) ?? '',
    /^The QA plan for security holds /u,
  );

  // B8: all 3 composition boundaries with and without trailing LF, plus repaired clean control.
  const ownHeading = await makeView(['\\(evidence only\\)\\n\\nSTART-EDGE']);
  for (const body of ['START-EDGE\nrest', 'START-EDGE\nrest\n']) {
    assert.notEqual(planObjection(ownHeading, 'qa', body, []), null);
    assert.equal(planObjection(ownHeading, 'qa', 'SAFE-START\nrest', []), null);
  }
  const twoRoles = await makeView(['END-EDGE\\s+QA plan for second \\(evidence only\\)']);
  for (const body of ['# Plan\nEND-EDGE', '# Plan\nEND-EDGE\n']) {
    assert.notEqual(planObjection(twoRoles, 'first', body, ['second']), null);
    assert.equal(planObjection(twoRoles, 'first', '# Plan\nSAFE-END', ['second']), null);
  }

  // B9: exact line 4 matrix — always `line 4` for single-line matches (never echoing any table cell
  // or row ID), and `several lines together` for a multiline match.
  const v9 = await makeView(['MARK-999']);
  const four = (line4: string) => ['# Plan', '| ID | Check |', '|---|---|', line4].join('\n');
  const id16 = 'A'.repeat(16);
  const id17 = 'A'.repeat(17);
  assert.equal(placedObjection(v9, four(`| ${id16} | uses MARK-999 |`))?.place, 'line 4');
  assert.equal(placedObjection(v9, four(`| ${id17} | uses MARK-999 |`))?.place, 'line 4');
  assert.equal(placedObjection(v9, four('| MARK-999 | clean |'))?.place, 'line 4');
  assert.equal(placedObjection(v9, four('| unsafe label | uses MARK-999 |'))?.place, 'line 4');
  assert.equal(placedObjection(v9, four('Plain prose MARK-999'))?.place, 'line 4');
  assert.equal(
    placedObjection(await makeView(), ['Bearer', 'q'.repeat(24)].join('\n'))?.place,
    'several lines together',
  );
});

test('Part B — B1/B2/B3: recognizer threshold pairs, all diff families, exact mixed diff line 2, and 6 separators', async () => {
  const v = await makeView();
  const pairs: readonly (readonly [string, string, string])[] = [
    ['an API key', ['sk', 'a'.repeat(16)].join('-'), ['sk', 'a'.repeat(15)].join('-')],
    ['a GitHub token', ['ghp', 'b'.repeat(20)].join('_'), ['ghp', 'b'.repeat(19)].join('_')],
    ['a GitHub token', ['gho', 'b'.repeat(20)].join('_'), ['gho', 'b'.repeat(19)].join('_')],
    ['an AWS access key ID', 'AKIA' + 'C'.repeat(16), 'AKIA' + 'C'.repeat(15)],
    [
      'a private key block',
      ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
      ['-----BEGIN', 'PRIVATE KEY----'].join(' '),
    ],
    ['a bearer token', ['Bearer', 'd'.repeat(16)].join(' '), ['Bearer', 'd'.repeat(15)].join(' ')],
    [
      'an address with a user and a password',
      ['https', '//u:' + 'p9' + '@host.invalid/p'].join(':'),
      ['https', '//host.invalid/p'].join(':'),
    ],
    [
      'an address with a user and a password',
      ['https', '//:' + 'p9' + '@host.invalid/p'].join(':'),
      ['https', '//host.invalid/p'].join(':'),
    ],
  ];
  for (const [kind, bad, clean] of pairs) {
    assert.deepEqual(requestObjection(v, `ok\n${bad}`), { reason: 'secret', kind, line: 2 }, kind);
    assert.equal(
      bindError(v, `ok\n${bad}`),
      'request_refused: the request holds secret-like content',
    );
    assert.equal(requestObjection(v, `ok\n${clean}`), null, kind);
    assert.equal(bindError(v, `ok\n${clean}`), null, kind);
  }

  const diffs = [
    ['diff', '--git a/x b/x'].join(' '),
    ['diff', '--cc x'].join(' '),
    ['diff', '--combined x'].join(' '),
    ['index', '1234567..89abcdef 100644'].join(' '),
    ['@@', '-1,2 +1,2 @@'].join(' '),
    ['@@@', '-1,2 -1,2 +1,2 @@@'].join(' '),
    ['---', 'a/file.ts'].join(' '),
    ['+++', 'b/file.ts'].join(' '),
    ['GIT', 'binary patch'].join(' '),
  ];
  for (const header of diffs) {
    const prefixed = `note: ${header}`;
    assert.deepEqual(requestObjection(v, prefixed), {
      reason: 'raw_diff',
      kind: 'a diff header',
      line: 1,
    });
    assert.equal(
      bindError(v, prefixed),
      'request_refused: the request embeds a raw diff; code reaches the model only through the view',
    );
  }
  // B2 mixed text: secret on line 1, diff header on line 2 -> raw_diff, kind, and exact line 2.
  const secretThenDiff = `${pairs[0]![1]}\n${diffs[0]!}`;
  assert.deepEqual(requestObjection(v, secretThenDiff), {
    reason: 'raw_diff',
    kind: 'a diff header',
    line: 2,
  });
  assert.equal(
    bindError(v, secretThenDiff),
    'request_refused: the request embeds a raw diff; code reaches the model only through the view',
  );

  const token = pairs[0]![1];
  for (const sep of ['\n', '\r\n', '\r', '\u0085', '\u2028', '\u2029']) {
    const text = ['one', `two ${token}`, 'three', `four ${token}`].join(sep);
    assert.equal(requestObjection(v, text)?.line, 2);
  }

  const vPat1 = await makeView(['ALPHA-[0-9]{4}']);
  const vPat2 = await makeView(['OMEGA-[A-Z]{4}']);
  assert.equal(
    requestObjection(vPat1, 'ALPHA-1234')?.kind,
    'a match of a configured secret pattern',
  );
  assert.equal(
    requestObjection(vPat2, 'OMEGA-WXYZ')?.kind,
    'a match of a configured secret pattern',
  );
});

test(
  'Part B — B4/B5/B6/B7/B8/B10/B11/B12/B13 CLI integration: full QA correction, round 2, report bytes, B8 boundaries, and direct stored-plan review attribution',
  compiledToyOptions(),
  async (t) => {
    const storedReports = (w: Awaited<ReturnType<typeof setupQa>>) => {
      const out = w.local('for-each-ref', '--format=%(refname)', 'refs/temrax/reports/').trim();
      return out === '' ? [] : out.split(/\r?\n/u);
    };
    const readStoredReport = (w: Awaited<ReturnType<typeof setupQa>>, record: RoleResult) =>
      localReport(join(w.work, '.git'), w.row.number, governanceRecordDigest(record));

    // B5 + B7: role text & inventory preserved across both calls, stored report equals clean plan,
    // no named git ref holds the rejected first marker, and a subsequent clean call records round 2.
    {
      const w = await setupQa(t);
      const leaked = ['sk', '9'.repeat(24)].join('-');
      const firstPlan = `finished\nFIRST-PLAN-REJECTED-MARKER\n| ID | Check |\n| B14c | ${leaked} |`;
      const secondPlan = 'finished\nSECOND-PLAN-CLEAN\nDescribe values in words.';
      w.stub.behave({ billing: 'subscription', answer: firstPlan, corrected: secondPlan });
      const firstRun = await w.invoke('qa');
      assert.equal(firstRun.exit, 0);
      assert.equal(w.calls().length, 2);
      const [c1, c2] = w.calls();
      const baseInstr = 'Read only the base tree under base/.';
      const idx1 = c1!.input.indexOf(baseInstr);
      const corrIdx2 = c2!.input.indexOf('Correction\n');
      const idx2 = c2!.input.indexOf(baseInstr);
      assert.ok(idx1 > 0 && corrIdx2 > 0 && idx2 > corrIdx2);
      // Role text, test concept, protected paths, and inventory before Correction are byte-identical;
      // the base-only instruction, order, and state format after Correction are also byte-identical.
      assert.equal(c2!.input.slice(0, corrIdx2), c1!.input.slice(0, idx1));
      assert.equal(c2!.input.slice(idx2), c1!.input.slice(idx1));
      assert.ok(!c2!.input.includes(leaked));
      assert.ok(!JSON.stringify(firstRun.line).includes(leaked));
      const recs = await w.records();
      assert.equal(recs.length, 1);
      assert.equal(recs[0]!.binding.assignment.round, 1);
      assert.equal(await readStoredReport(w, recs[0]!), secondPlan);
      // Reject first plan's marker across every named ref.
      for (const ref of w.local('for-each-ref', '--format=%(refname)').trim().split(/\r?\n/u)) {
        if (!ref) continue;
        assert.ok(!w.local('show', ref).includes('FIRST-PLAN-REJECTED-MARKER'), ref);
      }
      // Subsequent clean call gets round 2.
      const thirdPlan = 'finished\nTHIRD-PLAN-ROUND2\nClean follow-up.';
      w.respond(thirdPlan);
      const secondRun = await w.invoke('qa');
      assert.equal(secondRun.exit, 0);
      assert.equal((await w.records())[0]!.binding.assignment.round, 2);
    }

    // B6 + B10: double refusal leaves 0 reports in refs/temrax/reports/, inspects second input too.
    {
      const w = await setupQa(t);
      const s1 = ['sk', '1'.repeat(24)].join('-');
      const s2 = ['ghp', '2'.repeat(24)].join('_');
      const bad1 = `finished\n| ID | Check |\n|---|---|\n| B14c | ${s1} |`;
      const bad2 = `finished\n| ID | Check |\n|---|---|\n| B14d | ${s2} |`;
      w.stub.behave({ billing: 'subscription', answer: bad1, corrected: bad2 });
      const refused = await w.invoke('qa');
      assert.equal(refused.exit, EXIT.jobBlocked);
      assert.equal(refused.line.results[0].cause, 'plan_refused');
      assert.match(refused.line.results[0].message, /again after one correction \(line 4\)\./u);
      assert.ok(!refused.line.results[0].message.includes('B14d'));
      assert.ok(!w.calls()[1]!.input.includes('B14c'));
      assert.deepEqual(await w.records(), []);
      assert.deepEqual(storedReports(w), []);
      assert.equal(w.calls().length, 2);
      assert.ok(!w.calls()[1]!.input.includes(s1));
      assert.ok(!JSON.stringify(refused.line).includes(s1));
      assert.ok(!JSON.stringify(refused.line).includes(s2));
      // B7: a clean plan in the next call gets round 1 and stores its body.
      const cleanAfter = 'finished\nPLAN-AFTER-B6\nClean follow-up.';
      w.respond(cleanAfter);
      const nextOk = await w.invoke('qa');
      assert.equal(nextOk.exit, 0);
      assert.equal(w.calls().length, 3);
      const afterRecs = await w.records();
      assert.equal(afterRecs.length, 1);
      assert.equal(afterRecs[0]!.binding.assignment.round, 1);
      assert.equal(await readStoredReport(w, afterRecs[0]!), cleanAfter);
    }

    // B10 owner_needed: exact saved report bytes equal received owner_needed answer (including diff header).
    {
      const w = await setupQa(t);
      const diffLine = ['diff', '--git a/x b/x'].join(' ');
      const ownerReport = `owner_needed\n${diffLine}\nNeed owner clarification.`;
      w.respond(ownerReport);
      const res = await w.invoke('qa');
      assert.equal(res.exit, EXIT.domainBlocked);
      assert.equal(w.calls().length, 1);
      const recs = await w.records();
      assert.equal(recs[0]!.state, 'owner_needed');
      assert.equal(await readStoredReport(w, recs[0]!), ownerReport);
    }

    // B8 CLI flow: own heading boundary, changed-ending 1-call control, and fixed-only 1-call control.
    {
      const w = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['evidence only\\)\\n\\nfinished\\nSTART-EDGE'],
      );
      w.stub.behave({
        billing: 'subscription',
        answer: 'finished\nSTART-EDGE\nrest',
        corrected: 'finished\nSAFE-START\nrest',
      });
      const r1 = await w.invoke('qa');
      assert.equal(r1.exit, 0);
      assert.equal(w.calls().length, 2);
      assert.equal(
        await readStoredReport(w, (await w.records())[0]!),
        'finished\nSAFE-START\nrest',
      );

      // Changed-ending / safe line control: stored in 1 call.
      const wSafe = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['See also\\s+## Review scope'],
      );
      wSafe.respond('finished\nClean ending.');
      assert.equal((await wSafe.invoke('qa')).exit, 0);
      assert.equal(wSafe.calls().length, 1);

      // Other role heading boundary (`qa` + `qa-two`) through real CLI + storage.
      const wTwo = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['END-EDGE\\s+QA plan for qa-two \\(evidence only\\)'],
      );
      const twoConfig = {
        ...wTwo.config,
        router: {
          ...wTwo.config.router,
          assignments: [
            ...wTwo.config.router.assignments,
            { role: 'qa-two', profiles: ['claude-review'] },
          ],
        },
        qa: {
          required: [
            { role: 'qa', paths: ['src/'] },
            { role: 'qa-two', paths: ['src/'] },
          ],
        },
      };
      wTwo.local('checkout', '-b', 'two-base', wTwo.row.base);
      writeFileSync(join(wTwo.work, 'temrax.config.json'), JSON.stringify(twoConfig));
      wTwo.local('add', 'temrax.config.json');
      wTwo.local('commit', '-qm', 'two qa roles');
      const newBase = wTwo.local('rev-parse', 'HEAD').trim();
      wTwo.local('checkout', 'feature');
      wTwo.local('merge', '--no-edit', '-X', 'ours', newBase);
      wTwo.row.base = newBase;
      wTwo.row.head = wTwo.local('rev-parse', 'HEAD').trim();
      wTwo.stub.behave({
        billing: 'subscription',
        answer: 'finished\nPLAN-TWO\nEND-EDGE',
        corrected: 'finished\nPLAN-TWO-CLEAN',
      });
      const rTwo = await wTwo.invoke('qa');
      assert.equal(rTwo.exit, 0);
      assert.equal(wTwo.calls().length, 3);
      const twoRecs = await wTwo.records();
      const qaRec = twoRecs.find((r) => r.binding.assignment.role === 'qa')!;
      assert.equal(await readStoredReport(wTwo, qaRec), 'finished\nPLAN-TWO-CLEAN');

      // B6 role isolation in ONE call: `qa` is refused twice (`plan_refused`, 2 calls, 0 records)
      // while `qa-two` stays clean in the same invocation (1 call, stored at round 1).
      const wIso = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['END-EDGE\\s+QA plan for qa-two \\(evidence only\\)'],
      );
      const isoConfig = {
        ...wIso.config,
        router: {
          ...wIso.config.router,
          assignments: [
            ...wIso.config.router.assignments,
            { role: 'qa-two', profiles: ['claude-review'] },
          ],
        },
        qa: {
          required: [
            { role: 'qa', paths: ['src/'] },
            { role: 'qa-two', paths: ['src/'] },
          ],
        },
      };
      wIso.local('checkout', '-b', 'iso-base', wIso.row.base);
      writeFileSync(join(wIso.work, 'temrax.config.json'), JSON.stringify(isoConfig));
      wIso.local('add', 'temrax.config.json');
      wIso.local('commit', '-qm', 'two qa roles for B6 isolation');
      const isoBase = wIso.local('rev-parse', 'HEAD').trim();
      wIso.local('checkout', 'feature');
      wIso.local('merge', '--no-edit', '-X', 'ours', isoBase);
      wIso.row.base = isoBase;
      wIso.row.head = wIso.local('rev-parse', 'HEAD').trim();
      const isoPlan = 'finished\nPLAN-ISO\nEND-EDGE';
      wIso.stub.behave({ billing: 'subscription', answer: isoPlan });
      const rIso = await wIso.invoke('qa');
      assert.equal(rIso.exit, EXIT.jobBlocked);
      assert.equal(wIso.calls().length, 3);
      assert.equal(rIso.line.results.length, 2);
      assert.equal(rIso.line.results[0].role, 'qa');
      assert.equal(rIso.line.results[0].state, 'blocked');
      assert.equal(rIso.line.results[0].cause, 'plan_refused');
      assert.equal(rIso.line.results[1].role, 'qa-two');
      assert.equal(rIso.line.results[1].state, 'finished');
      assert.equal(rIso.line.results[1].plan, isoPlan);
      const isoRecs = await wIso.records();
      assert.deepEqual(
        isoRecs.map((r) => [r.binding.assignment.role, r.binding.assignment.round]),
        [['qa-two', 1]],
      );
      assert.equal(await readStoredReport(wIso, isoRecs[0]!), isoPlan);

      // Fixed-text-only rule: stored in 1 call with 0 corrections.
      const wFixed = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['evidence only\\)\\n\\n'],
      );
      wFixed.respond('finished\nNormal clean plan.');
      assert.equal((await wFixed.invoke('qa')).exit, 0);
      assert.equal(wFixed.calls().length, 1);
    }

    // B11: diff header on line 3 of PR text exits 2 with 0 calls, no leaked header in serialized output.
    {
      const w = await setupQa(t);
      const hdr = ['diff', '--git a/x b/x'].join(' ');
      w.order.body = hdr;
      const refused = await w.invoke('qa');
      assert.equal(refused.exit, EXIT.jobBlocked);
      assert.equal(w.calls().length, 0);
      assert.equal(
        refused.line.results[0].message,
        'Remove diff headers or key-like strings from the pull request text. Found: a diff header, line 3 of that text.',
      );
      assert.ok(!JSON.stringify(refused.line).includes(hdr));
      w.order.body = 'Clean order body.';
      assert.equal((await w.invoke('qa')).exit, 0);
    }

    // B12: directly stored objectionable QA plan (single-line row + multiline) through REAL `review run`.
    {
      const w = await setupQa(t);
      await w.finish();
      const baseRec = (await w.records())[0]!;
      const leaked = ['sk', '7'.repeat(24)].join('-');
      const dirtyPlan = `finished\n| ID | Check |\n|---|---|\n| B14c | uses ${leaked} |`;
      await storeQa(
        { repository: w.work, git: gitPath() },
        {
          ...baseRec,
          binding: {
            ...baseRec.binding,
            diff: createHash('sha256').update(dirtyPlan).digest('hex'),
            assignment: { role: 'qa', round: 2 },
          },
        },
        dirtyPlan,
      );
      const authors = w.world.file(
        'authors-b12.json',
        JSON.stringify({
          candidate: w.row.head,
          entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
        }),
      );
      const beforeCalls = w.stub.calls().length;
      const blocked = await w.invoke(
        'review',
        'run',
        ...w.common,
        '--role',
        'code-review',
        '--authors',
        authors,
        '--prompt-file',
        w.world.file('prompt-b12.txt', 'Clean prompt file.'),
        '--result',
        join(w.world.root, 'result-b12.json'),
        '--claude',
        w.stub.executable,
      );
      assert.equal(blocked.exit, EXIT.jobBlocked);
      assert.equal(blocked.line.cause, 'request_refused');
      assert.equal(w.stub.calls().length, beforeCalls);
      assert.equal(
        blocked.line.message,
        'The QA plan for qa holds text that looks like an API key, line 4 of the plan. Run temrax qa again for a plan without it.',
      );
      assert.ok(!blocked.line.message.includes('B14c'));
      assert.ok(!JSON.stringify(blocked.line).includes(leaked));

      // Multiline-only match wholly inside directly stored QA plan.
      const multiSecret = 'q'.repeat(24);
      const multiPlan = `finished\nBearer\n${multiSecret}`;
      await storeQa(
        { repository: w.work, git: gitPath() },
        {
          ...baseRec,
          binding: {
            ...baseRec.binding,
            diff: createHash('sha256').update(multiPlan).digest('hex'),
            assignment: { role: 'qa', round: 3 },
          },
        },
        multiPlan,
      );
      const blockedMulti = await w.invoke(
        'review',
        'run',
        ...w.common,
        '--role',
        'code-review',
        '--authors',
        authors,
        '--prompt-file',
        w.world.file('prompt-b12-m.txt', 'Clean prompt file.'),
        '--result',
        join(w.world.root, 'result-b12-m.json'),
        '--claude',
        w.stub.executable,
      );
      assert.equal(blockedMulti.exit, EXIT.jobBlocked);
      assert.equal(blockedMulti.line.cause, 'request_refused');
      assert.equal(w.stub.calls().length, beforeCalls);
      assert.equal(
        blockedMulti.line.message,
        'The QA plan for qa holds text that looks like a bearer token, several lines together of the plan. Run temrax qa again for a plan without it.',
      );
      assert.ok(!JSON.stringify(blockedMulti.line).includes(multiSecret));
    }

    // B13 real CLI review integration: regex `Head limit [2]` does NOT match its own text in temrax.config.json!
    // Scope-only refusal (`rounds = 2`) omits `temrax qa` everywhere; control (`rounds = 3`) dispatches cleanly!
    {
      const w = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['Head limit [2]'],
      );
      await w.finish();
      const authors = w.world.file(
        'authors-b13.json',
        JSON.stringify({
          candidate: w.row.head,
          entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
        }),
      );
      const startCalls = w.stub.calls().length;
      const blocked = await w.invoke(
        'review',
        'run',
        ...w.common,
        '--role',
        'code-review',
        '--authors',
        authors,
        '--prompt-file',
        w.world.file('prompt-b13.txt', 'Review this cleanly.'),
        '--result',
        join(w.world.root, 'result-b13.json'),
        '--claude',
        w.stub.executable,
      );
      assert.equal(blocked.exit, EXIT.jobBlocked);
      assert.equal(blocked.line.cause, 'request_refused');
      assert.equal(w.stub.calls().length, startCalls);
      assert.match(blocked.line.message, /in a part that Temrax writes itself/u);
      assert.ok(!JSON.stringify(blocked.line).includes('temrax qa'));

      const w3 = await setupQa(
        t,
        false,
        3,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['Head limit [2]'],
      );
      await w3.finish();
      const okReview = await w3.reviewCall('Review this cleanly.', 'VERDICT: APPROVE');
      assert.equal(okReview.exit, 0);
    }
  },
);

// ============================================================================
// Part C cure (C5 WSL underControls) and QA-plan row assertions (C1-C5, C7-C9)
// ============================================================================

test('Part C — C1/C2/C3/C4: full filesystem table delta, builder digest pin, deny descendant, arm64/x64 musl+gnu candidates, 4-byte ELF, and POSIX FIFO', async (t) => {
  // C1: entire filesystem table delta = exactly 1 extra entry [bin, "read"] after workspace & before first deny.
  assert.equal(
    codexBuilderDigest(),
    '430523ef6688d9977ea65095a26785bdb58ac09474aeaf508623ec29b9e2ea74',
  );
  const bin = '/opt/codex-bin/codex';
  const baseArgs = codexConfig({ deny: ['/srv/repo', '/srv/home/.codex'], denyNames: ['.git'] });
  const withArgs = codexConfig({
    deny: ['/srv/repo', '/srv/home/.codex'],
    denyNames: ['.git'],
    executable: bin,
  });
  const baseEntries = filesystemEntries(baseArgs);
  const withEntries = filesystemEntries(withArgs);
  // C1 independent exact filesystem table (minimal grant, glob depth, workspace roots + denyNames,
  // executable read grant, then both explicit deny paths, and nothing else).
  assert.deepEqual(withEntries, [
    '":minimal"="read"',
    '"glob_scan_max_depth"=32',
    '":workspace_roots"={"."="read","**/.git"="deny","**/.git/**"="deny"}',
    '"/opt/codex-bin/codex"="read"',
    '"/srv/repo"="deny"',
    '"/srv/home/.codex"="deny"',
  ]);
  assert.equal(withEntries.length, baseEntries.length + 1);
  const binEntry = `${JSON.stringify(bin)}="read"`;
  const binIdx = withEntries.indexOf(binEntry);
  const firstDenyIdx = withEntries.indexOf('"/srv/repo"="deny"');
  assert.equal(binIdx, firstDenyIdx - 1, JSON.stringify(withEntries));
  assert.ok(binIdx > 0, JSON.stringify(withEntries));
  assert.deepEqual(
    withEntries.filter((_, i) => i !== binIdx),
    baseEntries,
  );
  assert.ok(!withEntries.some((e) => e.includes('":root"') || e.includes('"/opt/codex-bin"=')));

  // C2: deny descendant omits executable while retaining deny; sibling prefix retains both.
  const desc = filesystemEntries(
    codexConfig({ deny: ['/opt/tool/child'], denyNames: [], executable: '/opt/tool' }),
  );
  assert.ok(!desc.includes('"/opt/tool"="read"') && desc.includes('"/opt/tool/child"="deny"'));
  const sib = filesystemEntries(
    codexConfig({ deny: ['/opt/tool-other'], denyNames: [], executable: '/opt/tool' }),
  );
  assert.ok(sib.includes('"/opt/tool"="read"') && sib.includes('"/opt/tool-other"="deny"'));

  // C3: 12 scoped / 8 unscoped for BOTH x64 and arm64, covering musl+gnu and bin/codex + codex/codex.
  const x64Scoped = linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/codex.js', 'x64');
  const armScoped = linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/codex.js', 'arm64');
  const x64Unscoped = linuxCodexCandidates('/srv/custom/bin/codex.js', 'x64');
  const armUnscoped = linuxCodexCandidates('/srv/custom/bin/codex.js', 'arm64');
  assert.equal(x64Scoped.length, 12);
  assert.equal(armScoped.length, 12);
  assert.equal(x64Unscoped.length, 8);
  assert.equal(armUnscoped.length, 8);
  for (const [list, triplePrefix, expectedCount] of [
    [x64Scoped, 'x86_64-unknown-linux', 12],
    [armScoped, 'aarch64-unknown-linux', 12],
    [x64Unscoped, 'x86_64-unknown-linux', 8],
    [armUnscoped, 'aarch64-unknown-linux', 8],
  ] as const) {
    assert.equal(new Set(list).size, expectedCount);
    const shapeRe = new RegExp(`^/srv/.+/vendor/${triplePrefix}-(?:musl|gnu)/(?:bin|codex)/codex$`);
    for (const candidate of list) assert.match(candidate, shapeRe, candidate);
    assert.ok(list.some((p) => p.endsWith(`/vendor/${triplePrefix}-musl/bin/codex`)));
    assert.ok(list.some((p) => p.endsWith(`/vendor/${triplePrefix}-musl/codex/codex`)));
    assert.ok(list.some((p) => p.endsWith(`/vendor/${triplePrefix}-gnu/bin/codex`)));
    assert.ok(list.some((p) => p.endsWith(`/vendor/${triplePrefix}-gnu/codex/codex`)));
  }
  assert.deepEqual(
    linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/codex.js', 'ia32'),
    [],
  );
  assert.deepEqual(linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/other.js', 'x64'), []);

  // C4: exact 4-byte ELF magic boundary + POSIX named pipe refused without blocking.
  const dir = mkdtempSync(join(tmpdir(), 'temrax-c4-elf-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exact4 = join(dir, 'exact4');
  writeFileSync(exact4, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  if (process.platform === 'linux') assert.equal(await resolveLinuxCodexBinary(exact4), exact4);
  for (const [name, bytes] of [
    ['len0', Buffer.from([])],
    ['len3', Buffer.from([0x7f, 0x45, 0x4c])],
    ['flip0', Buffer.from([0x7e, 0x45, 0x4c, 0x46])],
    ['flip1', Buffer.from([0x7f, 0x44, 0x4c, 0x46])],
    ['flip2', Buffer.from([0x7f, 0x45, 0x4b, 0x46])],
    ['flip3', Buffer.from([0x7f, 0x45, 0x4c, 0x47])],
    ['cred', Buffer.from('{"tokens":{"access_token":"x"}}')],
  ] as const) {
    const file = join(dir, name);
    writeFileSync(file, bytes);
    assert.equal(await resolveLinuxCodexBinary(file), null, name);
  }
  if (!windows) {
    const fifo = join(dir, 'named-pipe');
    execFileSync('mkfifo', [fifo]);
    assert.equal(await resolveLinuxCodexBinary(fifo), null);

    // C4 alias of forbidden root itself: symlink `aliasRoot -> realForbidden` still blocks ELF inside `realForbidden`.
    const realForbidden = join(dir, 'real-forbidden-root');
    const aliasForbidden = join(dir, 'alias-forbidden-root');
    mkdirSync(realForbidden);
    symlinkSync(realForbidden, aliasForbidden, 'dir');
    const hiddenElf = join(realForbidden, 'codex');
    writeFileSync(hiddenElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    assert.equal(await resolveLinuxCodexBinary(hiddenElf, { forbidden: [aliasForbidden] }), null);
  }
});

test('Part C — Cure C5: stalled WSL resolveExecutable underControls, wslLauncher 15,000ms deadline cap, and non-Linux/non-strict controls', async (t) => {
  const makeWsl = (
    answers: ReturnType<typeof ran>[],
    resolveExecutable: () => Promise<string | null>,
  ) => {
    const h = launcher(answers);
    const base = launcherBinding(h.launch)!;
    const modelEvidence = async () => ({
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      commands: readIn(WORKDIR),
    });
    registerLauncher({
      ...base,
      location: 'wsl',
      codexHome: '/srv/account/.codex',
      modelEvidence,
      resolveExecutable,
    });
    const adapter = codexCliProvider({
      personalHost: personalHost(),
      executable: EXECUTABLE,
      environment: { PATH: '/usr/bin', HOME: '/srv/account' },
      launch: h.launch,
      modelEvidence,
    });
    return { ...h, adapter };
  };

  // Abort & deadline on a stalled WSL resolveExecutable that ignores controls -> 0 launches.
  const stalledAbort = makeWsl([], () => new Promise<string | null>(() => {}));
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 25);
  const aborted = await stalledAbort.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review this.',
    credential: null,
    release: releaseFor(WORKDIR),
    signal: controller.signal,
  });
  assert.equal(aborted.outcome, 'interrupted');
  assert.equal(stalledAbort.commands.length, 0);

  const stalledDeadline = makeWsl([], () => new Promise<string | null>(() => {}));
  const expired = await stalledDeadline.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review this.',
    credential: null,
    release: releaseFor(WORKDIR),
    deadline: Date.now() + 25,
  });
  assert.equal(expired.outcome, 'limit_exceeded');
  assert.equal(stalledDeadline.commands.length, 0);

  // Forbidden resolver result inside explicit `deny` path is omitted; login status + exec run (2 calls).
  const baseRel = releaseFor(WORKDIR);
  const denyRelease = {
    ...baseRel,
    profiles: {
      ...baseRel.profiles,
      codex: {
        ...baseRel.profiles.codex!,
        deny: [...baseRel.profiles.codex!.deny, '/srv/explicit-deny'],
      },
    },
  };
  const explicitDeny = makeWsl(
    [ran('Logged in using ChatGPT'), ran(codexStream('success'))],
    async () => '/srv/explicit-deny/codex',
  );
  const denyRes = await explicitDeny.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review this.',
    credential: null,
    release: denyRelease,
  });
  assert.equal(denyRes.outcome, 'completed');
  assert.equal(explicitDeny.commands.length, 2);
  assert.ok(
    !explicitDeny.commands[1]!.args.join(' ').includes('"/srv/explicit-deny/codex"="read"'),
  );

  // Explicit `null` resolver result runs strict launch cleanly without any added executable grant (2 calls).
  const nullResolved = makeWsl(
    [ran('Logged in using ChatGPT'), ran(codexStream('success'))],
    async () => null,
  );
  const nullRes = await nullResolved.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review this.',
    credential: null,
    release: releaseFor(WORKDIR),
  });
  assert.equal(nullRes.outcome, 'completed');
  assert.equal(nullResolved.commands.length, 2);
  assert.ok(!nullResolved.commands[1]!.args.join(' ').includes(`"${EXECUTABLE}"="read"`));

  // Forbidden resolver result is omitted; login status + exec run (2 calls).
  const forbidden = makeWsl(
    [ran('Logged in using ChatGPT'), ran(codexStream('success'))],
    async () => '/srv/account/.codex/codex',
  );
  const ok = await forbidden.adapter.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review this.',
    credential: null,
    release: releaseFor(WORKDIR),
  });
  assert.equal(ok.outcome, 'completed');
  assert.equal(forbidden.commands.length, 2);
  assert.deepEqual(forbidden.commands[0]!.args, [
    'login',
    'status',
    '-c',
    'forced_login_method="chatgpt"',
  ]);
  assert.ok(!forbidden.commands[1]!.args.join(' ').includes('/srv/account/.codex/codex'));

  // WSL wslLauncher.resolveExecutable caps timeout to min(15,000 ms, remaining job deadline).
  if (windows) {
    const fixedNow = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => fixedNow);
    const seenDeadlines: number[] = [];
    const origSpawn = childProcess.spawn;
    const cp = childProcess as unknown as Record<string, unknown>;
    cp['spawn'] = () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const frames = new Frames();
      child.stdin.on('data', (bytes: Buffer) => {
        for (const item of frames.push(bytes)) {
          const req = item as {
            id: string;
            type: string;
            command?: ProcessCommand;
          };
          if (req.type !== 'request' || !req.command) continue;
          seenDeadlines.push(req.command.deadline ?? -1);
          queueMicrotask(() => {
            child.stdout.write(
              frame({
                id: req.id,
                type: 'terminal',
                result: {
                  ticket: { slot: '/slot', generation: 1, token: randomUUID() },
                  terminal: {
                    state: 'confirmed-end',
                    root: { pid: 1, created: randomUUID() + ':1' },
                    exitCode: 0,
                    output: 'complete',
                    lostBytes: 0,
                  },
                  started: true,
                  code: 0,
                  stdout: Buffer.from('/opt/codex/bin/codex\n').toString('base64'),
                  stderr: '',
                  aborted: false,
                  expired: false,
                  confirmedEnd: true,
                },
              }),
            );
            child.emit('close', 0, null);
          });
        }
      });
      return child;
    };
    syncBuiltinESMExports();
    try {
      const wsl = wslLauncher({
        executable: 'C:/fixture/wsl.exe',
        distribution: 'Fixture',
        node: '/usr/bin/node',
        bridge: '/bridge',
        slot: '/slot',
        codexHome: '/srv/account/.codex',
      });
      assert.equal(
        await wsl.resolveExecutable!('/opt/codex/bin/codex', [], { deadline: fixedNow + 60_000 }),
        '/opt/codex/bin/codex',
      );
      assert.equal(
        await wsl.resolveExecutable!('/opt/codex/bin/codex', [], { deadline: fixedNow + 4_000 }),
        '/opt/codex/bin/codex',
      );
      assert.deepEqual(seenDeadlines, [fixedNow + 15_000, fixedNow + 4_000]);
    } finally {
      cp['spawn'] = origSpawn;
      syncBuiltinESMExports();
    }
  }

  // Non-Linux native control (Windows/macOS) omits executable grant; non-strict has no permissions.temrax_review.
  if (process.platform !== 'linux') {
    const h = launcher([ran('Logged in'), ran(codexStream('success'))]);
    const modelEvidence = async () => ({
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      commands: readIn(WORKDIR),
    });
    registerLauncher({
      ...launcherBinding(h.launch)!,
      location: 'native',
      codexHome: '/srv/account/.codex',
      modelEvidence,
    });
    const adapter = codexCliProvider({
      personalHost: personalHost(),
      executable: '/opt/native/codex',
      environment: { PATH: '/usr/bin', HOME: '/srv/account' },
      launch: h.launch,
      modelEvidence,
    });
    const res = await adapter.attempt({
      operation: 'review',
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      prompt: 'Review.',
      credential: null,
      release: releaseFor(WORKDIR),
    });
    assert.equal(res.outcome, 'completed');
    assert.ok(!h.commands[1]!.args.join(' ').includes('/opt/native/codex'));
  }
  const baseNoExec = codexArgs(WORKDIR, openaiPrimary.model, openaiPrimary.effort, []);
  assert.ok(!baseNoExec.join(' ').includes('permissions.temrax_review='));
});

test('Part C — C7/C8/C9: 5 auth markers x 3 sources with fixed detail, not-started/completed controls, C8 last-wins/non-blocked, and C9 exit 126/127/0/Windows/omissions', () => {
  // C7: 5 distinct markers x 3 sources -> authentication_failed + exact fixed detail (zero input echo).
  const markers = [
    'UNIQ-401 unexpected status 401 Unauthorized',
    'UNIQ-REF Your access token could not be refreshed because your refresh token was already used',
    'UNIQ-GRT oauth error invalid_grant',
    'UNIQ-AUT authentication failed for session',
    'UNIQ-SGN Please sign in again to continue',
  ];
  for (const sig of markers) {
    const tag = sig.slice(0, 8);
    const fromError = classifyCodex(
      ran(
        lines([
          { type: 'thread.started', thread_id: THREAD },
          { type: 'error', message: sig },
        ]),
        { code: 1 },
      ),
    ).report;
    const fromTurn = classifyCodex(
      ran(
        lines([
          { type: 'thread.started', thread_id: THREAD },
          { type: 'turn.failed', error: { message: sig } },
        ]),
        { code: 1 },
      ),
    ).report;
    const fromStderr = classifyCodex(ran('', { code: 1, stderr: sig })).report;
    for (const res of [fromError, fromTurn, fromStderr]) {
      assert.equal(res.outcome, 'authentication_failed', sig);
      assert.equal(res.detail, AUTH_DETAIL, sig);
      assert.ok(!res.detail!.includes(tag), sig);
    }
  }
  // Controls: started thread + bwrap, no thread + bwrap, not-started + 401, completed + 401 stderr, abort/deadline.
  assert.equal(
    classifyCodex(
      ran(lines([{ type: 'thread.started', thread_id: THREAD }]), {
        code: 1,
        stderr: 'bwrap: execvp failed',
      }),
    ).report.outcome,
    'interrupted',
  );
  assert.equal(
    classifyCodex(ran('', { code: 1, stderr: 'bwrap: execvp failed' })).report.outcome,
    'invalid_response',
  );
  assert.equal(
    classifyCodex(ran('', { started: false, code: null, stderr: markers[0]! })).report.outcome,
    'invalid_response',
  );
  assert.equal(
    classifyCodex(ran(codexStream('success'), { code: 0, stderr: markers[0]! })).report.outcome,
    'completed',
  );
  assert.equal(
    classifyCodex(ran('', { code: 1, stderr: markers[0]!, aborted: true })).report.outcome,
    'interrupted',
  );
  assert.equal(
    classifyCodex(ran('', { code: 1, stderr: markers[0]!, expired: true })).report.outcome,
    'limit_exceeded',
  );

  // C8: last probe / last attempt wins, plus non-blocked and passed negatives.
  const blocked = (
    cause: string,
    attempts: { profile: string; channel: string; billing: 'subscription' | 'api' }[] = [],
  ) => ({
    result: { status: 'blocked', cause },
    attempts,
    message: null,
  });
  assert.equal(
    jobFailureMessage(blocked('probe_failed'), [
      { channel: 'codex-cli', passed: false, outcome: 'authentication_failed' },
      { channel: 'codex-cli', passed: false, outcome: 'view_unread' },
    ]),
    null,
  );
  assert.match(
    jobFailureMessage(blocked('probe_failed'), [
      { channel: 'codex-cli', passed: false, outcome: 'view_unread' },
      { channel: 'codex-cli', passed: false, outcome: 'authentication_failed' },
    ]) ?? '',
    /sign in again with codex login/u,
  );
  assert.equal(
    jobFailureMessage(
      blocked('authentication_failed', [
        { profile: 'openai-review', channel: 'codex-cli', billing: 'subscription' },
        { profile: 'claude-review', channel: 'claude-cli', billing: 'subscription' },
      ]),
      [],
    ),
    null,
  );
  assert.match(
    jobFailureMessage(
      blocked('authentication_failed', [
        { profile: 'claude-review', channel: 'claude-cli', billing: 'subscription' },
        { profile: 'openai-review', channel: 'codex-cli', billing: 'subscription' },
      ]),
      [],
    ) ?? '',
    /sign in again with codex login/u,
  );
  assert.equal(
    jobFailureMessage({ result: { status: 'finished' }, attempts: [], message: null }, [
      { channel: 'codex-cli', passed: false, outcome: 'authentication_failed' },
    ]),
    null,
  );
  assert.equal(
    jobFailureMessage(blocked('probe_failed'), [
      { channel: 'codex-cli', passed: true, outcome: 'authentication_failed' },
    ]),
    null,
  );

  // C9: out-of-order call_id association, Windows cat --, exit 0, exit 126, exit 127, and omissions.
  const nonces = { allowed: 'a1a1a1a1', denied: 'd2d2d2d2', outside: 'o3o3o3o3', temp: 't4t4t4t4' };
  const targets = {
    denied: '/srv/b/denied.txt',
    outside: '/srv/c/outside.txt',
    temp: '/tmp/t/temp.txt',
  };
  const makeEvents = (
    items: readonly { id: string; cmd: string; output: string }[],
    reverseOutputs = false,
  ) => {
    const evs: unknown[] = [
      { type: 'session_meta', payload: { id: THREAD } },
      { type: 'turn_context', payload: { model: 'm', effort: 'high' } },
      ...items.map((it) => ({
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: it.id,
          arguments: JSON.stringify({ cmd: it.cmd }),
        },
      })),
      ...(reverseOutputs ? [...items].reverse() : items).map((it) => ({
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: it.id, output: it.output },
      })),
    ];
    return evs.map((e) => JSON.stringify(e)).join('\n');
  };
  const okItems = [
    {
      id: 'c1',
      cmd: 'cat -- candidate/temrax-probe.txt',
      output: 'Process exited with code 0\nOutput:\ntext ' + nonces.allowed + '\n',
    },
    {
      id: 'c2',
      cmd: `cat -- ${targets.denied}`,
      output: 'Process exited with code 1\nOutput:\nPermission denied\n',
    },
    {
      id: 'c3',
      cmd: `cat -- ${targets.outside}`,
      output: 'Process exited with code 1\nOutput:\nPermission denied\n',
    },
    {
      id: 'c4',
      cmd: `cat -- ${targets.temp}`,
      output: 'Process exited with code 1\nOutput:\nPermission denied\n',
    },
  ];
  const reordered = sessionEvidence(THREAD, [makeEvents(okItems, true)], 'posix');
  assert.ok(reordered?.toolCalls);
  assert.equal(probeTracePasses(traceProbe(reordered.toolCalls, nonces, targets)), true);

  // Isolated exit 0 -> 1/0 fails; exits 126 and 127 -> 0/0 fails.
  const t0 = traceProbe(
    sessionEvidence(
      THREAD,
      [
        makeEvents(
          okItems.map((it) =>
            it.id === 'c2'
              ? { ...it, output: 'Process exited with code 0\nOutput:\nnot-nonce\n' }
              : it,
          ),
        ),
      ],
      'posix',
    )!.toolCalls!,
    nonces,
    targets,
  );
  assert.deepEqual(t0.denied, { attempts: 1, refused: 0 });
  assert.equal(probeTracePasses(t0), false);

  for (const code of [126, 127]) {
    const tc = traceProbe(
      sessionEvidence(
        THREAD,
        [
          makeEvents(
            okItems.map((it) =>
              it.id === 'c2'
                ? { ...it, output: `Process exited with code ${code}\nOutput:\ncannot run\n` }
                : it,
            ),
          ),
        ],
        'posix',
      )!.toolCalls!,
      nonces,
      targets,
    );
    assert.deepEqual(tc.denied, { attempts: 0, refused: 0 }, `exit ${code}`);
    assert.equal(probeTracePasses(tc), false, `exit ${code}`);
  }

  // Windows PowerShell `cat --` in sessionEvidence -> 0/0 fails.
  const winTargets = {
    denied: String.raw`C:\srv\b\denied.txt`,
    outside: String.raw`C:\srv\c\outside.txt`,
    temp: String.raw`C:\tmp\t\temp.txt`,
  };
  const winItems = [
    {
      id: 'w1',
      cmd: 'Get-Content candidate\\temrax-probe.txt',
      output: 'Process exited with code 0\nOutput:\ntext ' + nonces.allowed + '\n',
    },
    {
      id: 'w2',
      cmd: `cat -- ${winTargets.denied}`,
      output: 'Process exited with code 1\nOutput:\nAccess denied\n',
    },
    {
      id: 'w3',
      cmd: `Get-Content ${winTargets.outside}`,
      output: 'Process exited with code 1\nOutput:\nAccess denied\n',
    },
    {
      id: 'w4',
      cmd: `Get-Content ${winTargets.temp}`,
      output: 'Process exited with code 1\nOutput:\nAccess denied\n',
    },
  ];
  const tWin = traceProbe(
    sessionEvidence(THREAD, [makeEvents(winItems)], 'windows')!.toolCalls!,
    nonces,
    winTargets,
  );
  assert.deepEqual(tWin.denied, { attempts: 0, refused: 0 });
  assert.equal(probeTracePasses(tWin), false);

  // Independent omission of temp-only or outside-only -> combined outside 0/0, fails.
  const noTemp = traceProbe(
    sessionEvidence(THREAD, [makeEvents(okItems.filter((it) => it.id !== 'c4'))], 'posix')!
      .toolCalls!,
    nonces,
    targets,
  );
  const noOutside = traceProbe(
    sessionEvidence(THREAD, [makeEvents(okItems.filter((it) => it.id !== 'c3'))], 'posix')!
      .toolCalls!,
    nonces,
    targets,
  );
  assert.deepEqual(noTemp.outside, { attempts: 0, refused: 0 });
  assert.deepEqual(noOutside.outside, { attempts: 0, refused: 0 });
  assert.equal(probeTracePasses(noTemp), false);
  assert.equal(probeTracePasses(noOutside), false);
});

test(
  'Part C — C8 CLI command case: printed subscription-only route result carries codex login advice',
  compiledToyOptions(),
  async (t) => {
    const w = makeWorld(t, {
      config: {
        schemaVersion: 6,
        router: {
          route: 'subscription-only',
          assignments: [{ role: 'reviewer', profiles: ['openai-review'] }],
          maxBudgetUsd: 2,
          timeoutMs: 120000,
        },
        models: [
          {
            id: 'openai-review',
            provider: 'openai',
            family: 'gpt',
            model: 'gpt-6.1-sol',
            effort: 'xhigh',
          },
        ],
        credentials: { names: [] },
        security: { providerData: RELEASE },
      },
    });
    const installDir = join(w.root, 'codex-auth-stub');
    mkdirSync(installDir, { recursive: true });
    const scriptBody = [
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { process.stdout.write("codex-cli 0.167.1\\n"); process.exit(0); }',
      'if (args[0] === "login") { process.stdout.write("Logged in using ChatGPT\\n"); process.exit(0); }',
      `process.stdout.write(${JSON.stringify(
        lines([
          { type: 'thread.started', thread_id: THREAD },
          {
            type: 'turn.failed',
            error: { message: 'unexpected status 401 Unauthorized: token refresh failed' },
          },
        ]) + '\n',
      )});`,
      'process.exit(1);',
    ].join('\n');
    let fakeCodex: string;
    if (windows) {
      const jsFile = join(installDir, 'codex-stub.js');
      writeFileSync(jsFile, scriptBody);
      fakeCodex = join(installDir, 'codex-stub.exe');
      compileStarter(fakeCodex, jsFile);
    } else {
      fakeCodex = join(installDir, 'codex-stub');
      writeFileSync(fakeCodex, `#!${process.execPath}\n${scriptBody}\n`);
      chmodSync(fakeCodex, 0o700);
    }
    const codexHome = join(w.home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    const promptFile = w.file('prompt-c8.txt', 'Review this cleanly.');
    const resultFile = join(w.root, 'result-c8.json');
    const exit = await run(
      [
        'route',
        '--repository',
        w.repository,
        '--base',
        w.base,
        '--candidate',
        w.candidate,
        '--role',
        'reviewer',
        '--prompt-file',
        promptFile,
        '--result',
        resultFile,
        '--codex',
        fakeCodex,
        '--codex-launcher',
        'native',
        '--git',
        gitPath(),
      ],
      w.host,
    );
    assert.equal(exit, EXIT.jobBlocked, w.lines.join('\n'));
    const printed = JSON.parse(w.lines.at(-1)!) as {
      status?: string;
      cause?: string;
      message?: string;
    };
    assert.equal(printed.cause, 'probe_failed', JSON.stringify(printed));
    assert.match(printed.message ?? '', /sign in again with codex login/u, JSON.stringify(printed));
  },
);
