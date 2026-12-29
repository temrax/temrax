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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  dispatch,
  environmentCredentials,
  ProviderRegistry,
  type ProviderAdapter,
} from '@temrax/router';
import { nativeExecution, SlotOccupied } from '@temrax/supervisor/execution';
import { HELPER_STORE_VARIABLE, helperStore } from '@temrax/supervisor/host';
import * as windows from '@temrax/supervisor/windows';
import { config, catalog, profile } from '../../router/test/support/fixtures.ts';
import { personalHost } from '../../router/test/support/personal-host.ts';
import { bound } from '../../router/test/support/view.ts';
import { freshHelperStore } from '../../supervisor/test/support/helper-store.ts';
import { run } from '../src/cli.ts';
import { readView } from '../src/job-run.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { makeHost } from './support/world.ts';

const isWindows = process.platform === 'win32';
const onlyWindows = { skip: !isWindows };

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

function childEnv(): Record<string, string> {
  return isWindows
    ? { SystemRoot: process.env.SystemRoot!, PATH: process.env.PATH ?? '' }
    : { PATH: '/usr/local/bin:/usr/bin:/bin' };
}

function withStore(t: TestContext, folder: string): void {
  const priorStore = process.env[HELPER_STORE_VARIABLE];
  const priorTest = process.env['TEMRAX_TEST_HELPER_STORE'];
  process.env[HELPER_STORE_VARIABLE] = folder;
  process.env['TEMRAX_TEST_HELPER_STORE'] = folder;
  t.after(() => {
    if (priorStore === undefined) delete process.env[HELPER_STORE_VARIABLE];
    else process.env[HELPER_STORE_VARIABLE] = priorStore;
    if (priorTest === undefined) delete process.env['TEMRAX_TEST_HELPER_STORE'];
    else process.env['TEMRAX_TEST_HELPER_STORE'] = priorTest;
  });
}

function gitExecutable(): string {
  if (!isWindows) return '/usr/bin/git';
  return execFileSync(join(process.env.SystemRoot!, 'System32', 'where.exe'), ['git.exe'], {
    encoding: 'utf8',
    windowsHide: true,
  })
    .split(/\r?\n/u)[0]!
    .trim();
}

test('dispatch surfaces SlotOccupied as slot_occupied (not end_unconfirmed) and cleans up checkout', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-v1348-dispatch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts, { recursive: true, mode: 0o700 });

  const slot = join(root, 'slots', 'native');
  const occupiedError = new SlotOccupied({
    slot,
    generation: 42,
    since: '2026-12-29T17:39:40.000Z',
    state: 'running',
    reason: null,
  });

  // 1. SlotOccupied during attempt removes disposable checkout and returns slot_occupied + message.
  const adapter: ProviderAdapter = {
    id: 'stub-cli',
    provider: 'stub',
    operations: ['review'],
    billing: 'subscription',
    usageFormat: 'stub-usage',
    readsView: 'checkout',
    execution: {
      read: true,
      write: false,
      workLocation: { kind: 'native', path: 'fixture-workspace' },
      providerSession: 'custom',
      confirmedEnd: true,
    },
    async attempt() {
      throw occupiedError;
    },
  };
  const result = await dispatch(
    {
      operation: 'review',
      configuredRoute: 'subscription-only',
      callerProvider: null,
      profiles: [profile('stub-profile', 'stub', 'example-stub-model')],
      bound: bound('review', 'local stub'),
    },
    {
      registry: new ProviderRegistry([adapter]),
      credentials: environmentCredentials({}),
      config,
      catalog,
      personalHost: personalHost(['stub']),
      cli: { checkoutRoot: checkouts, probe: async () => true },
    },
  );
  assert.equal(result.status, 'stopped');
  assert.equal(result.cause, 'slot_occupied');
  assert.ok(result.message?.includes('generation 42'));
  assert.ok(result.message?.includes('2026-12-29T17:39:40.000Z'));
  assert.deepEqual(readdirSync(checkouts), []);

  // 2. SlotOccupied during probe also returns slot_occupied (not probe_failed).
  const probeResult = await dispatch(
    {
      operation: 'review',
      configuredRoute: 'subscription-only',
      callerProvider: null,
      profiles: [profile('stub-profile', 'stub', 'example-stub-model')],
      bound: bound('review', 'local stub'),
    },
    {
      registry: new ProviderRegistry([adapter]),
      credentials: environmentCredentials({}),
      config,
      catalog,
      personalHost: personalHost(['stub']),
      cli: {
        checkoutRoot: checkouts,
        probe: async () => {
          throw occupiedError;
        },
      },
    },
  );
  assert.equal(probeResult.status, 'stopped');
  assert.equal(probeResult.cause, 'slot_occupied');
  assert.ok(probeResult.message?.includes('generation 42'));
});

test('readView waits for live Git slot holder and succeeds; returns scrubbed slot_occupied on refusal', async (t) => {
  freshHelperStore(t);
  const { host, root, home } = makeHost(t);
  const places = placesOf(home);
  createPrivateFolder(places.state, process.platform, process.env);

  const repository = join(root, 'repo');
  mkdirSync(repository, { mode: 0o700 });
  const git = gitExecutable();
  const gitEnv = {
    ...childEnv(),
    GIT_CEILING_DIRECTORIES: root,
    HOME: root,
    USERPROFILE: root,
  };
  const runGit = (...args: string[]) =>
    execFileSync(git, args, {
      cwd: repository,
      env: gitEnv,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  runGit('init', '-q', '-b', 'main', '.');
  writeFileSync(join(repository, 'file.txt'), 'v1\n');
  runGit('add', '--', 'file.txt');
  runGit('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'c1');
  const base = runGit('rev-parse', 'HEAD');
  writeFileSync(join(repository, 'file.txt'), 'v2\n');
  runGit('add', '--', 'file.txt');
  runGit('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'c2');
  const candidate = runGit('rev-parse', 'HEAD');

  // 1. Live holder in places.gitJobDirectory releases after ~1.2 s; readView waits & succeeds!
  const started = join(root, 'git-holder-started');
  const release = join(root, 'git-holder-release');
  const holder = nativeExecution(places.gitJobDirectory)({
    executable: process.execPath,
    cwd: root,
    args: [
      '-e',
      `const fs=require('node:fs');fs.writeFileSync(process.argv[1],'1');` +
        `const until=Date.now()+30000;const loop=()=>{if(fs.existsSync(process.argv[2])||Date.now()>=until)return;setTimeout(loop,25);};loop();`,
      started,
      release,
    ],
    env: childEnv(),
    input: '',
    deadline: Date.now() + 60_000,
  });

  const waitUntil = Date.now() + 15_000;
  while (!existsSync(started) && Date.now() < waitUntil) await delay(25);
  assert.equal(existsSync(started), true);
  const timer = setTimeout(() => writeFileSync(release, 'go'), 1200);
  t.after(() => clearTimeout(timer));

  const stderrLines: string[] = [];
  const waitingHost = {
    ...host,
    output: (_channel: 'stdout' | 'stderr', bytes: Uint8Array) => {
      stderrLines.push(new TextDecoder().decode(bytes));
    },
  };
  const viewResult = await readView(
    waitingHost,
    places,
    { repository, base, candidate, git },
    { exclude: [], secretPatterns: [] },
    Date.now() + 60_000,
  );
  const holderRes = await holder;
  assert.equal(holderRes.confirmedEnd, true);
  assert.equal('view' in viewResult, true);
  assert.ok(stderrLines.some((line) => /Waiting for job directory/u.test(line)));
  assert.ok(stderrLines.every((line) => !line.includes(home)));

  // 2. SlotOccupied from execution returns cause `slot_occupied` and scrubs home path to `~`.
  const occupiedHost = {
    ...host,
    execution: () => async () => {
      throw new SlotOccupied({
        slot: places.gitJobDirectory,
        generation: 9,
        since: '2026-12-29T17:44:00.000Z',
        state: 'unconfirmed',
        reason: 'artifact-unavailable',
      });
    },
  };
  const refused = await readView(
    occupiedHost,
    places,
    { repository, base, candidate, git },
    { exclude: [], secretPatterns: [] },
    Date.now() + 60_000,
  );
  assert.equal('cause' in refused, true);
  if ('cause' in refused) {
    assert.equal(refused.cause, 'slot_occupied');
    assert.equal(refused.failure.class, 'slot_occupied');
    assert.ok(refused.message?.includes('generation 9'));
    assert.ok(refused.message?.includes('~'));
    assert.ok(!refused.message?.includes(home));
  }
});

test(
  'Windows temrax doctor honestly reports artifact-unavailable, active job, and same-digest recovery without mutating',
  onlyWindows,
  async (t) => {
    const { host, root, home, lines } = makeHost(t);
    const storeA = join(root, 'store-a');
    const storeB = join(root, 'store-b');
    createPrivateFolder(storeA, process.platform, process.env);
    createPrivateFolder(storeB, process.platform, process.env);
    const places = placesOf(home);
    createPrivateFolder(places.state, process.platform, process.env);

    // Run gen 1 with store A, then delete store A and switch to ordinary store B.
    withStore(t, storeA);
    const ended = await nativeExecution(places.nativeJobDirectory)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', ''],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(ended.confirmedEnd, true);

    const artifactFile = join(places.nativeJobDirectory, 'generation-1', 'artifact');
    const originalArtifact = readFileSync(artifactFile, 'utf8');
    const parsed = JSON.parse(originalArtifact) as { path: string; sha256: string };
    rmSync(storeA, { recursive: true, force: true });
    withStore(t, storeB);

    const runDoctor = async () => {
      await run(['doctor'], host);
      const report = JSON.parse(lines.at(-1)!) as {
        checks: {
          id: string;
          status: string;
          reason: string | null;
          detail: Record<string, unknown>;
        }[];
        operatorSteps: string[];
      };
      return {
        report,
        native: report.checks.find((c) => c.id === 'jobs.native')!,
      };
    };

    // 1. Deleted temp store + matching digest in store B: doctor passes without mutating!
    const before1 = listing(places.nativeJobDirectory);
    const recovered = await runDoctor();
    assert.equal(recovered.native.status, 'passed');
    assert.equal(recovered.native.reason, null);
    assert.equal(recovered.native.detail['state'], 'confirmed-end');
    assert.equal(typeof recovered.native.detail['since'], 'string');
    assert.deepEqual(listing(places.nativeJobDirectory), before1);

    // 2. Unrecoverable missing helper (different digest): doctor blocks honestly instead of windows_recovers_on_start!
    const otherDigest = parsed.sha256.startsWith('0')
      ? '1' + parsed.sha256.slice(1)
      : '0' + parsed.sha256.slice(1);
    writeFileSync(artifactFile, JSON.stringify({ path: parsed.path, sha256: otherDigest }));
    const before2 = listing(places.nativeJobDirectory);
    const stuck = await runDoctor();
    assert.equal(stuck.native.status, 'blocked');
    assert.equal(stuck.native.reason, 'end_unconfirmed');
    assert.equal(stuck.native.detail['reason'], 'artifact-unavailable');
    assert.equal(stuck.native.detail['generation'], 1);
    assert.equal(typeof stuck.native.detail['since'], 'string');
    const step = stuck.report.operatorSteps.find((s) => s.includes(places.nativeJobDirectory));
    assert.ok(step !== undefined);
    assert.match(step, /install that version again/u);
    assert.match(step, /restart the computer/u);
    assert.ok(step.includes(`move ${places.nativeJobDirectory} aside (do not delete it)`));
    assert.deepEqual(listing(places.nativeJobDirectory), before2);

    // Restore original artifact record so gen 2 can run.
    writeFileSync(artifactFile, originalArtifact);

    // 3. Active running job: doctor reports job_active with place, since, and wait advice without cancelling!
    const readyFile = join(root, 'doc-live-ready');
    const releaseFile = join(root, 'doc-live-release');
    assert.equal(helperStore(), storeB);
    const ticket = await windows.start(places.nativeJobDirectory, {
      executable: process.execPath,
      cwd: root,
      args: [
        '-e',
        `const fs=require('node:fs');fs.writeFileSync(process.argv[1],'1');` +
          `const until=Date.now()+30000;const loop=()=>{if(fs.existsSync(process.argv[2])||Date.now()>=until)return;setTimeout(loop,25);};loop();`,
        readyFile,
        releaseFile,
      ],
      env: childEnv(),
      capture: { output() {}, closed() {} },
      timeoutMs: 30_000,
    });
    try {
      const waitUntil = Date.now() + 15_000;
      while (!existsSync(readyFile) && Date.now() < waitUntil) await delay(25);
      assert.equal(existsSync(readyFile), true);

      const active = await runDoctor();
      assert.equal(active.native.status, 'blocked');
      assert.equal(active.native.reason, 'job_active');
      assert.equal(active.native.detail['state'], 'running');
      assert.equal(active.native.detail['generation'], 2);
      assert.equal(typeof active.native.detail['since'], 'string');
      assert.ok(
        active.report.operatorSteps.some(
          (s) => s.includes(places.nativeJobDirectory) && /Wait for it to finish/u.test(s),
        ),
      );
      assert.equal(windows.inspect(ticket).state, 'running');
    } finally {
      writeFileSync(releaseFile, 'go');
      const endWait = Date.now() + 10_000;
      while (windows.inspect(ticket).state !== 'confirmed-end' && Date.now() < endWait) {
        await delay(50);
      }
      if (windows.inspect(ticket).state !== 'confirmed-end') windows.cancel(ticket);
    }

    // 4. Moving the stuck job directory aside (never deleting it) lets the next start create
    // generation-1 fresh under places.state and doctor pass cleanly.
    writeFileSync(artifactFile, JSON.stringify({ path: parsed.path, sha256: otherDigest }));
    const aside = `${places.nativeJobDirectory}-aside`;
    renameSync(places.nativeJobDirectory, aside);
    const freshAfterMove = await nativeExecution(places.nativeJobDirectory)({
      executable: process.execPath,
      cwd: root,
      args: ['-e', 'process.stdout.write("after-move")'],
      env: childEnv(),
      input: '',
      deadline: Date.now() + 60_000,
    });
    assert.equal(freshAfterMove.confirmedEnd, true);
    assert.equal(freshAfterMove.code, 0);
    assert.equal(freshAfterMove.ticket?.generation, 1);
    assert.equal(freshAfterMove.stdout, 'after-move');
    assert.equal(existsSync(join(aside, 'generation-1', 'artifact')), true);
    const afterMoveDoc = await runDoctor();
    assert.equal(afterMoveDoc.native.status, 'passed');
    assert.equal(afterMoveDoc.native.detail['generation'], 1);
  },
);
