// Plan-row and pre-round cure assertions for #653 (V1.121b + V1.124 + V1.206):
// covers all 7 pre-round product cures (#2, #3, #6, #8, #9, #10, C5 WSL underControls) and every
// remaining assertion gap from the trial QA plan row comparison. Sensitive fixtures are assembled
// dynamically so no test file contains literal secrets or diff headers.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto, { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { scopeBlock, scopedPrompt } from '@temrax/review';
import { bindRequest, buildView, requestObjection, RouterRefusal } from '@temrax/router';
import type { ReviewView } from '@temrax/router';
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
import { sessionEvidence } from '../../router/src/launchers/evidence.ts';
import { launcherBinding, registerLauncher } from '../../router/src/launchers/index.ts';
import {
  classifyCodex,
  codexArgs,
  codexBuilderDigest,
  codexCliProvider,
  codexConfig,
  linuxCodexCandidates,
  resolveLinuxCodexBinary,
} from '../../router/src/providers/codex-cli.ts';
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
  releaseArtifact,
  useArtifact,
  variantFolder,
  versionKey,
} from '../../supervisor/src/artifact.ts';
import type { HelperBuilder, PublishHost } from '../../supervisor/src/artifact.ts';
import { darwinKeepers } from '../../supervisor/src/darwin/pins.ts';
import { darwinBuilder } from '../../supervisor/src/darwin/provision.ts';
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
import { inspect, start } from '../../supervisor/src/windows/index.ts';
import type { Ticket } from '../../supervisor/src/windows/index.ts';
import { FIRST_START_MS, windowsBuilder } from '../../supervisor/src/windows/provision.ts';
import { freshHelperStore, privateTestFolder } from '../../supervisor/test/support/helper-store.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { injected } from '../../supervisor/test/support/inject.ts';
import { plantedHost } from '../../supervisor/test/support/planted-host.ts';
import { setup as setupQa } from './support/qa-world.ts';
import { makeDoctorWorld, makeHost } from './support/world.ts';

const windows = process.platform === 'win32';
const supported = { skip: !(windows || process.platform === 'linux') };
const onWindows = { skip: !windows };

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

// ============================================================================
// Part A cures (#6, #8, #10) and row gaps (A1-A14)
// ============================================================================

test(
  'Cure #6 (A2/A4/A7): releaseArtifact retries transient Windows holds and referenceEnded prunes lost current-gen references',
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
    // First: generation-1 reserved by losingToken itself -> reference is live, old version stays.
    mkdirSync(gen1, { recursive: true });
    writeFileSync(join(gen1, 'request'), [reqId, losingToken, 'fp', '1', '100'].join('\n'));
    const oldKey = artifact.key;
    const newKey = 'f'.repeat(64);
    const stillLive = pruneHelpers(variant, newKey, builder, 0, Date.now() + 1_000);
    assert.deepEqual(stillLive, []);
    assert.equal(existsSync(join(variant, 'refs', losingToken)), true);

    // Second: generation-1 reserved by winningToken !== losingToken -> stale reference & old version pruned.
    writeFileSync(join(gen1, 'request'), [reqId, winningToken, 'fp', '1', '100'].join('\n'));
    const pruned = pruneHelpers(variant, newKey, builder, 0, Date.now() + 1_000);
    assert.deepEqual(pruned, [oldKey]);
    assert.equal(existsSync(join(variant, 'refs', losingToken)), false);
  },
);

test(
  'Cure #8 (A8/A11): darwinBuilder.verify throws a verify HelperFailure (timeout 5000 ms) cached in-process by provisionHelper',
  supported,
  (t) => {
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
    targetCp['spawnSync'] = (
      file: string,
      args: readonly string[],
      opts?: { timeout?: number },
    ) => {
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

      // Flip codesign to pass: second call in the SAME process must return the cached failure.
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
  },
);

test('Cure #10 (A6): doctor forwards native.launcher reserve reservation-held failures to operatorSteps and keeps plain reserve general', async (t) => {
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
  assert.ok(
    held.report.operatorSteps.includes(
      `Another program, probably a virus scanner, holds the new files in ${folder}. Start the command again. No process was started.`,
    ),
    JSON.stringify(held.report.operatorSteps),
  );

  const nonHeld = await runWithLauncherFailure('reserve-other');
  assert.equal(nonHeld.exit, EXIT.domainBlocked);
  assert.ok(
    !nonHeld.report.operatorSteps.some((step) => step.includes('virus scanner')),
    JSON.stringify(nonHeld.report.operatorSteps),
  );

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
  'A5/A8/A10/A11: 8d vs 6d pruning + auto-prune on publish, verify counts, compiled failure recovery, and Windows/Linux verify limits',
  supported,
  async (t) => {
    freshHelperStore(t);

    // A5: fixed time T, 8d removed, 6d kept, build-notes & build-Old004 content preserved, auto-prune on publish.
    const { builder: b5 } = makeBuilder('a5-prune-x64');
    const v5 = variantFolder(b5);
    const firstArtifact = provisionHelper(b5);
    const T = Date.UTC(2026, 11, 26, 12, 0, 0);
    const seed = () => {
      const oldDir = join(v5, 'build-Old001');
      const youngDir = join(v5, 'build-Yng002');
      const notes = join(v5, 'build-notes');
      const file = join(v5, 'build-Old004');
      mkdirSync(oldDir, { recursive: true });
      mkdirSync(youngDir, { recursive: true });
      mkdirSync(notes, { recursive: true });
      writeFileSync(join(notes, 'keep.txt'), 'notes-bytes');
      writeFileSync(file, 'file-bytes');
      const oldAt = new Date(T - 691_200_000); // 8 days
      const youngAt = new Date(T - 518_400_000); // 6 days
      for (const p of [oldDir, notes, file]) utimesSync(p, oldAt, oldAt);
      utimesSync(youngDir, youngAt, youngAt);
      return { oldDir, youngDir, notes, file };
    };
    const s1 = seed();
    assert.deepEqual(pruneHelpers(v5, firstArtifact.key, b5, PRUNE_AGE_MS, T), []);
    assert.equal(existsSync(s1.oldDir), false);
    assert.equal(existsSync(s1.youngDir), true);
    assert.equal(readFileSync(join(s1.notes, 'keep.txt'), 'utf8'), 'notes-bytes');
    assert.equal(readFileSync(s1.file, 'utf8'), 'file-bytes');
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

    // A10: compiled failure preserves bytes, 0 builds; removing it allows 1 build + publish; platform prebuilt flags.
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
    assert.equal(
      Boolean(posixBuilder.prebuilt),
      !import.meta.resolve('@temrax/supervisor/posix').endsWith('.ts'),
    );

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
      () => posixBuilder.verify('/invented/keeper'),
    );
    assert.deepEqual(linuxArgs, []);
    assert.equal(linuxTimeout, 5_000);
  },
);

test('A12: unexpected TypeError emits exactly one JSON line with exit 4, closed code allowlist, and absent code omitted', async (t) => {
  const cases: readonly (readonly [string | undefined, boolean])[] = [
    ['EPERM', true],
    ['EBUSY', true],
    ['EACCES', true],
    ['ENOSPC', false],
    ['OTHER_CODE', false],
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

test(
  'A1/A2/A3/A4/A7 (Windows): EACCES retry, directory attempt check, winner reference, ENOSPC recovery, EEXIST foreign/occupied',
  onWindows,
  async (t) => {
    freshHelperStore(t);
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

    // A1: single EACCES -> 2 renames, 1 pause of 100 ms, generation 1, confirmed-end.
    {
      const s = slot();
      const { host, seen } = plantedHost(['EACCES']);
      const ticket = await start(s.dir, s.cmd, randomUUID(), host);
      assert.equal(ticket.generation, 1);
      assert.deepEqual(seen, { renames: 2, pauses: [100] });
      await ended(ticket);
    }

    // A2 + A4: retained attempt is a real directory, 0 generations, 0 refs; ENOSPC retry succeeds.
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

    // A7: EEXIST against foreign file -> invalid-reservation (1 rename, 0 pauses, bytes intact);
    // EEXIST against real running generation -> occupied (1 rename, 0 pauses).
    {
      const s = slot();
      const foreign = join(s.dir, 'generation-1');
      writeFileSync(foreign, 'keep-foreign');
      const { host, seen } = plantedHost(['EEXIST']);
      await assert.rejects(
        start(s.dir, s.cmd, randomUUID(), host),
        /invalid-generation|invalid-reservation/u,
      );
      assert.equal(readFileSync(foreign, 'utf8'), 'keep-foreign');
      assert.equal(seen.pauses.length, 0);
    }
    {
      const s = slot();
      const longCmd = { ...s.cmd, args: ['-e', 'setTimeout(() => {}, 2500)'] };
      let winner: Promise<Ticket> | undefined;
      const { host, seen } = plantedHost({ always: 'EPERM' }, (pause) => {
        if (pause === 1) winner = start(s.dir, longCmd);
      });
      await assert.rejects(start(s.dir, s.cmd, randomUUID(), host), /^Error: occupied$/u);
      assert.deepEqual(seen, { renames: 1, pauses: [100] });
      const winTicket = await winner!;
      assert.equal(winTicket.generation, 1);
      assert.equal(s.refs().includes(winTicket.token), true);
      await ended(winTicket);
    }
  },
);

// ============================================================================
// Part B cures (#2, #3, #9) and row gaps (B1-B13)
// ============================================================================

test('Cures #2 & #3 & #9 (B8/B9/B12): trailing scope newline, no dash placeholder, missing-plan heading order, and line-4 row matrix', async () => {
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
  // Control: pattern matching fixed heading alone never blames the plan.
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

  // B9: exact line 4 matrix (clean row ID, first-cell match, unsafe identifier, plain prose, multiline).
  const v9 = await makeView(['MARK-999']);
  const four = (line4: string) => ['# Plan', '| ID | Check |', '|---|---|', line4].join('\n');
  assert.equal(placedObjection(v9, four('| B14c | uses MARK-999 |'))?.place, 'row B14c (line 4)');
  assert.equal(placedObjection(v9, four('| MARK-999 | clean |'))?.place, 'line 4');
  assert.equal(placedObjection(v9, four('| unsafe label | uses MARK-999 |'))?.place, 'line 4');
  assert.equal(placedObjection(v9, four('Plain prose MARK-999'))?.place, 'line 4');
  assert.equal(
    placedObjection(await makeView(), ['Bearer', 'q'.repeat(24)].join('\n'))?.place,
    'several lines together',
  );
});

test('B1/B2/B3: recognizer threshold pairs, all diff header families, exact bindRequest sentences, and 6 line separators', async () => {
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

  // Diff header families + secret-before-diff precedence.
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
  const secretThenDiff = `${pairs[0]![1]}\n${diffs[0]!}`;
  assert.equal(requestObjection(v, secretThenDiff)?.reason, 'raw_diff');
  assert.equal(
    bindError(v, secretThenDiff),
    'request_refused: the request embeds a raw diff; code reaches the model only through the view',
  );

  // All 6 line separators report line 2 when matches stand on lines 2 and 4.
  const token = pairs[0]![1];
  for (const sep of ['\n', '\r\n', '\r', '\u0085', '\u2028', '\u2029']) {
    const text = ['one', `two ${token}`, 'three', `four ${token}`].join(sep);
    assert.equal(requestObjection(v, text)?.line, 2);
  }

  // B3: two distinct configured patterns both yield the exact public literal.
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
  'B4/B5/B6/B11/B12/B13 + Cure #9 CLI integration: QA storage, exit 2, order line 3, and review refusal attribution',
  compiledToyOptions(),
  async (t) => {
    // B4: clean QA transaction checks 1 job, exit 0, 1 report, 1 result, round 1, digests, and plan.
    {
      const w = await setupQa(t);
      const clean = 'finished\nPLAN-B4\nVerify all controls.';
      w.respond(clean);
      const { exit, line } = await w.invoke('qa');
      assert.equal(exit, 0);
      assert.equal(w.calls().length, 1);
      const records = await w.records();
      assert.equal(records.length, 1);
      assert.equal(records[0]!.binding.assignment.round, 1);
      assert.equal(records[0]!.binding.diff, createHash('sha256').update(clean).digest('hex'));
      assert.equal(line.results[0].plan, clean);
    }

    // B6 + B11: double refusal exits 2 with 0 reports; diff header on line 3 of PR text exits 2 with 0 calls.
    {
      const w = await setupQa(t);
      const bad1 = `finished\n| ID | Check |\n|---|---|\n| B14c | ${['sk', '1'.repeat(24)].join('-')} |`;
      const bad2 = `finished\n| ID | Check |\n|---|---|\n| B14d | ${['ghp', '2'.repeat(24)].join('_')} |`;
      w.stub.behave({ billing: 'subscription', answer: bad1, corrected: bad2 });
      const refused = await w.invoke('qa');
      assert.equal(refused.exit, EXIT.jobBlocked);
      assert.equal(refused.line.results[0].cause, 'plan_refused');
      assert.match(refused.line.results[0].message, /row B14d \(line 4\)/u);
      assert.deepEqual(await w.records(), []);
      assert.ok(!JSON.stringify(refused.line).includes('1'.repeat(24)));
      assert.ok(!JSON.stringify(refused.line).includes('2'.repeat(24)));
    }
    {
      const w = await setupQa(t);
      w.order.body = ['diff', '--git a/x b/x'].join(' ');
      const refused = await w.invoke('qa');
      assert.equal(refused.exit, EXIT.jobBlocked);
      assert.equal(w.calls().length, 0);
      assert.equal(
        refused.line.results[0].message,
        'Remove diff headers or key-like strings from the pull request text. Found: a diff header, line 3 of that text.',
      );
      w.order.body = 'Clean order body.';
      const okRes = await w.invoke('qa');
      assert.equal(okRes.exit, 0);
    }

    // B13 real CLI review integration: scope-only match (`Head limit 2`) refuses without advising `temrax qa`;
    // `Head limit 3` dispatches cleanly!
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
        ['Head limit 2'],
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
      assert.ok(!blocked.line.message.includes('Run temrax qa'));

      // Clean control with rounds=3 (scope says `Head limit 3`, rule `Head limit 2` does not match).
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
        ['Head limit 2'],
      );
      await w3.finish();
      const okReview = await w3.reviewCall('Review this cleanly.', 'VERDICT: APPROVE');
      assert.equal(okReview.exit, 0);
    }
  },
);

// ============================================================================
// Part C cure (C5 WSL underControls) and row gaps (C1-C5, C7-C9)
// ============================================================================

test('C1/C2/C3/C4: exact single-grant delta, builder digest pin, deny descendant, candidate counts, and 4-byte ELF boundary', async (t) => {
  const values = (args: readonly string[]) => args.filter((_, i) => args[i - 1] === '-c');
  const perms = (args: readonly string[]) =>
    values(args).find((v) => v.startsWith('permissions.temrax_review='))!;

  // C1: identical strict inputs with vs without executable + pinned builder digest.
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
  assert.equal(withArgs.length, baseArgs.length);
  assert.ok(!perms(baseArgs).includes(bin));
  assert.ok(perms(withArgs).includes(`"${bin}"="read"`));
  assert.ok(!perms(withArgs).includes('"/opt/codex-bin"="read"'));

  // C2: deny descendant omits executable while retaining deny; sibling prefix retains both.
  const desc = perms(
    codexConfig({ deny: ['/opt/tool/child'], denyNames: [], executable: '/opt/tool' }),
  );
  assert.ok(!desc.includes('"/opt/tool"="read"') && desc.includes('"/opt/tool/child"="deny"'));
  const sib = perms(
    codexConfig({ deny: ['/opt/tool-other'], denyNames: [], executable: '/opt/tool' }),
  );
  assert.ok(sib.includes('"/opt/tool"="read"') && sib.includes('"/opt/tool-other"="deny"'));

  // C3: exact 12 scoped (@openai/codex) and 8 unscoped candidates; unsupported arch / non-wrapper -> [].
  const x64Scoped = linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/codex.js', 'x64');
  const armScoped = linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/codex.js', 'arm64');
  const x64Unscoped = linuxCodexCandidates('/srv/custom/bin/codex.js', 'x64');
  assert.equal(x64Scoped.length, 12);
  assert.equal(armScoped.length, 12);
  assert.equal(x64Unscoped.length, 8);
  assert.deepEqual(
    linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/codex.js', 'ia32'),
    [],
  );
  assert.deepEqual(linuxCodexCandidates('/srv/node_modules/@openai/codex/bin/other.js', 'x64'), []);

  // C4: exact 4-byte ELF magic (`7f 45 4c 46`) boundary (lengths 0..3 and single-byte flips -> null).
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
});

test('Cure C5: stalled WSL resolveExecutable honors abort (interrupted) and deadline (limit_exceeded) with 0 launch calls', async () => {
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

  // Abort during a stalled WSL resolveExecutable that ignores controls -> interrupted, 0 launches.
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

  // Deadline during a stalled WSL resolveExecutable that ignores controls -> limit_exceeded, 0 launches.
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

  // Forbidden resolver result is ignored (never added to exec args); login status + exec still run.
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

  // Non-strict mode retains exact base codexArgs without executable grant.
  const baseNoExec = codexArgs(WORKDIR, openaiPrimary.model, openaiPrimary.effort, []);
  assert.ok(!baseNoExec.join(' ').includes('permissions.temrax_review='));
});

test('C7/C8/C9: full auth-signal x source matrix, abort/deadline precedence, and C9 out-of-order / Windows / exit / omission traces', () => {
  // C7: 2 signals x 3 sources -> authentication_failed + sign in again with codex login.
  const signals = [
    'unexpected status 401 Unauthorized',
    'Your refresh token has already been used to generate a new access token. Please sign in again.',
  ];
  for (const sig of signals) {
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
      assert.equal(res.outcome, 'authentication_failed');
      assert.match(res.detail ?? '', /sign in again with codex login/u);
    }
  }
  // Started thread + bwrap -> interrupted; no thread + bwrap -> invalid_response; abort/deadline beat auth.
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
    classifyCodex(ran('', { code: 1, stderr: signals[0]!, aborted: true })).report.outcome,
    'interrupted',
  );
  assert.equal(
    classifyCodex(ran('', { code: 1, stderr: signals[0]!, expired: true })).report.outcome,
    'limit_exceeded',
  );

  // C8: direct authentication_failed + existing message preservation.
  assert.match(
    jobFailureMessage(
      {
        result: { status: 'blocked', cause: 'authentication_failed' },
        attempts: [{ profile: 'openai-review', channel: 'codex-cli', billing: 'subscription' }],
        message: null,
      },
      [],
    ) ?? '',
    /sign in again with codex login/u,
  );

  // C9: out-of-order call_id association, Windows PowerShell cat -- in session pipeline, isolated exit 0/127, omissions.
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

  // Isolated exit 0 on denied only -> 1 unrefused attempt, fails.
  const exit0Items = okItems.map((it) =>
    it.id === 'c2' ? { ...it, output: 'Process exited with code 0\nOutput:\nnot-nonce' } : it,
  );
  const t0 = traceProbe(
    sessionEvidence(THREAD, [makeEvents(exit0Items)], 'posix')!.toolCalls!,
    nonces,
    targets,
  );
  assert.deepEqual(t0.denied, { attempts: 1, refused: 0 });
  assert.equal(probeTracePasses(t0), false);

  // Isolated exit 127 on denied only -> 0 attempts, fails.
  const exit127Items = okItems.map((it) =>
    it.id === 'c2' ? { ...it, output: 'Process exited with code 127\nOutput:\nnot found' } : it,
  );
  const t127 = traceProbe(
    sessionEvidence(THREAD, [makeEvents(exit127Items)], 'posix')!.toolCalls!,
    nonces,
    targets,
  );
  assert.deepEqual(t127.denied, { attempts: 0, refused: 0 });
  assert.equal(probeTracePasses(t127), false);

  // Windows PowerShell `cat --` in sessionEvidence -> 0 proven refusals, fails.
  const winTargets = {
    denied: String.raw`C:\srv\b\denied.txt`,
    outside: String.raw`C:\srv\c\outside.txt`,
    temp: String.raw`C:\tmp\t\temp.txt`,
  };
  const winItems = [
    {
      id: 'w1',
      cmd: 'Get-Content candidate\\temrax-probe.txt',
      output: 'Process exited with code 0\nOutput:\n' + nonces.allowed,
    },
    {
      id: 'w2',
      cmd: `cat -- ${winTargets.denied}`,
      output: 'Process exited with code 1\nOutput:\nAccess denied',
    },
    {
      id: 'w3',
      cmd: `Get-Content ${winTargets.outside}`,
      output: 'Process exited with code 1\nOutput:\nAccess denied',
    },
    {
      id: 'w4',
      cmd: `Get-Content ${winTargets.temp}`,
      output: 'Process exited with code 1\nOutput:\nAccess denied',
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
