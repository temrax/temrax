// One verification at a time in a checkout (claim 9 at the job directories of `temrax verify`): a
// job without a confirmed end blocks its own checkout and no other, a living owner refuses a second
// one, and an ended one leaves nothing. Processes, folders and job records are real; no network.
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { executionDefaults, slotStateLocation } from '@temrax/core/execution';
import { slotJobRoot, type Slots } from '@temrax/slots';
import {
  HelperFailure,
  helperStore,
  hostSupervisor,
  identityProbe,
  provisionCurrentHelper,
  withFolderChecks,
} from '@temrax/supervisor/host';
import { cancel, inspect, start } from '@temrax/supervisor/posix';
import { notedSlots, ownCheckout } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import { inspectJobDirectory } from '../src/job-directories.ts';
import { placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { freshHelperStore } from '../../supervisor/test/support/helper-store.ts';
import { makeHost } from './support/world.ts';

function world(t: TestContext) {
  const { host, root, home, lines } = makeHost(t);
  const checkout = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };
  const jobRoot = join(placesOf(home).state, 'verify', 'jobs');
  /** The folders of verifications there are, without the record of the owners. */
  const folders = () => readdirSync(jobRoot).filter((name) => name !== 'owners');
  const own = <T>(path: string, during: (jobs: string) => T | Promise<T>) =>
    ownCheckout(host, path, async ({ jobs }) => during(jobs));
  /** A verification whose adapter job left records that prove no end. */
  const leave = (path: string) =>
    own(path, (jobs) => {
      mkdirSync(join(jobs, 'adapter', 'generation-1'), { recursive: true });
      return jobs;
    });
  return { host, root, home, lines, checkout, jobRoot, folders, own, leave };
}
const busy = { name: 'CliRefusal', code: 'checkout_busy' };

// Delay one real keeper answer, or supply the failure Node reports when the start times out.
// The lock and the owner each ask for the caller's identity.
for (const scenario of [
  'slow start',
  'lock timeout',
  'owner timeout',
  'owner check timeout',
  'invalid answer',
  'incomplete folder check',
  'owner set denied',
  'policy block',
]) {
  test(
    'Windows checkout helper: ' + scenario,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const { own, checkout } = world(t);
      const repository = checkout('project');
      const helper = provisionCurrentHelper();
      const original = childProcess.spawnSync;
      let births = 0;
      childProcess.spawnSync = ((file: string, args?: readonly string[], options?: object) => {
        if (
          file !== helper.path ||
          args?.[4] !== 'birth' ||
          ++births !== (scenario === 'owner timeout' ? 2 : 1)
        )
          return original(file, args ?? [], options ?? {});
        if (scenario === 'slow start') {
          const delayStart =
            'import runpy,sys,time;time.sleep(6);sys.argv.pop(0);runpy.run_path(sys.argv[0],run_name="__main__")';
          return original(file, [...args.slice(0, 3), '-c', delayStart, ...args.slice(3)], options);
        }
        if (scenario === 'policy block')
          throw new HelperFailure({
            outcome: 'policy_blocked',
            cause: {
              call: 'birth',
              executable: helper.path,
              code: 'EACCES',
              errno: null,
              status: null,
              signal: null,
              detail: null,
            },
            evidence: 'recorded',
            policy: {
              log: 'Microsoft-Windows-CodeIntegrity/Operational',
              event: 3077,
              record: 1,
              time: '2026-01-01T00:00:00Z',
              policyName: 'test',
              policyId: 'test',
              status: 'blocked',
            },
          });
        if (scenario === 'owner check timeout')
          throw new HelperFailure({
            outcome: 'helper_start_failed',
            cause: {
              call: 'owner-check',
              executable: 'cscript.exe',
              code: 'ETIMEDOUT',
              errno: null,
              status: null,
              signal: 'SIGTERM',
              detail: 'not owned by the user alone, or writable by others: C:\\helpers',
            },
            evidence: 'not_queried',
            policy: null,
          });
        if (scenario === 'incomplete folder check')
          throw new HelperFailure({
            outcome: 'helper_start_failed',
            cause: {
              call: 'owner-check',
              executable: 'check-storage.js',
              code: null,
              errno: null,
              status: 0,
              signal: null,
              detail: 'incomplete folder check',
            },
            evidence: 'not_queried',
            policy: null,
          });
        if (scenario === 'owner set denied')
          throw new HelperFailure({
            outcome: 'helper_start_failed',
            cause: {
              call: 'owner-set',
              executable: 'icacls.exe',
              code: null,
              errno: null,
              status: 5,
              signal: null,
              detail: 'Access is denied.',
            },
            evidence: 'not_queried',
            policy: null,
          });
        if (scenario === 'invalid answer')
          return { status: 0, stdout: 'unknown', stderr: '', signal: null };
        return {
          status: null,
          signal: 'SIGTERM',
          error: Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' }),
        };
      }) as typeof original;
      syncBuiltinESMExports();
      try {
        if (scenario === 'slow start') {
          assert.equal(await own(repository, () => 'verified'), 'verified');
          assert.ok(births > 0);
        } else if (scenario === 'policy block') {
          await assert.rejects(own(repository, unexpectedVerification), {
            code: 'policy_blocked',
            message: 'Windows policy blocked the verification helper.',
          });
        } else {
          const asked = scenario === 'owner check timeout' ? 'C:\\helpers' : helperStore();
          const advice =
            'Run the command once more to rule out a one-off failure; if it ends the same way, run temrax doctor.';
          await assert.rejects(
            own(repository, () => assert.fail('unexpected verification')),
            {
              code: 'helper_start_failed',
              message:
                scenario === 'invalid answer' ||
                scenario === 'incomplete folder check' ||
                scenario === 'owner set denied'
                  ? `The Windows helper did not return a usable answer for ${asked}. ${advice}`
                  : `The Windows helper did not answer in time for ${asked}. ${advice}`,
            },
          );
        }
      } finally {
        childProcess.spawnSync = original;
        syncBuiltinESMExports();
      }
    },
  );
}

const onlyWindows = { skip: process.platform !== 'win32' };
const helperTimeout = () =>
  `The Windows helper did not answer in time for ${helperStore()}. Run the command once more to rule out a one-off failure; if it ends the same way, run temrax doctor.`;
const unexpectedVerification = () => assert.fail('unexpected verification');

test('Windows checkout: the storage reader timed out', onlyWindows, async (t) => {
  const { own, checkout } = world(t);
  const path = checkout('storage');
  provisionCurrentHelper();
  t.mock.method(Atomics, 'wait', () => 'timed-out');
  await assert.rejects(
    withFolderChecks(() => own(path, unexpectedVerification)),
    {
      code: 'helper_start_failed',
      message: helperTimeout(),
    },
  );
});

function failWindowsCall(t: TestContext, verb: string, failure?: HelperFailure) {
  const original = childProcess.spawnSync;
  let calls = 0;
  childProcess.spawnSync = ((file: string, args?: readonly string[], options?: object) => {
    if (basename(file) !== 'python.exe' || args?.[4] !== verb)
      return original(file, args ?? [], options ?? {});
    calls++;
    if (failure) throw failure;
    return {
      status: null,
      signal: 'SIGTERM',
      error: Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' }),
    };
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  });
  return () => calls;
}

const storageTimeout = () =>
  new HelperFailure({
    outcome: 'helper_start_failed',
    cause: {
      call: 'storage-reader',
      executable: 'python.exe',
      code: null,
      errno: null,
      status: null,
      signal: null,
      detail: 'storage check timed out',
    },
    evidence: 'not_queried',
    policy: null,
  });

test(
  'Windows checkout: owner identity timeout does not report busy or block others',
  onlyWindows,
  async (t) => {
    const { own, checkout, jobRoot } = world(t);
    const path = checkout('owner');
    await own(path, async () => {
      const record = join(jobRoot, 'owners', 'state.json');
      const before = readFileSync(record, 'utf8');
      failWindowsCall(t, 'identity');
      await assert.rejects(own(path, unexpectedVerification), {
        code: 'helper_start_failed',
        message: helperTimeout(),
      });
      assert.equal(readFileSync(record, 'utf8'), before);
      assert.equal(await own(checkout('other'), () => 'other checkout'), 'other checkout');
    });
  },
);

for (const phase of ['inspect', 'cancel']) {
  test(
    'Windows recovery: a timeout before ' + phase + ' stops immediately',
    onlyWindows,
    async (t) => {
      const { own, checkout, leave } = world(t);
      const path = checkout('prior');
      const folder = await leave(path);
      const job = join(folder, 'adapter');
      writeFileSync(
        join(folder, 'starter'),
        JSON.stringify({ pid: process.pid, created: '100000000000000000' }),
      );
      const recover = hostSupervisor.recover;
      let attempts = 0;
      t.mock.method(hostSupervisor, 'recover', (slot: string) => {
        if (slot !== job) return recover(slot);
        attempts++;
        if (phase === 'cancel' && attempts === 1)
          return { slot, generation: 1, token: randomUUID() };
        throw storageTimeout();
      });
      t.mock.method(hostSupervisor, 'inspect', () => ({ state: 'running' }));
      await assert.rejects(own(path, unexpectedVerification), {
        code: 'end_unconfirmed',
        message:
          'An earlier Temrax verification left a job without a confirmed end. ' + helperTimeout(),
      });
      assert.equal(attempts, phase === 'cancel' ? 2 : 1);
      assert.ok(existsSync(job));
    },
  );
}

for (const verb of ['seal', 'cleanup']) {
  test('Windows checkout: a timed out ' + verb + ' is not repeated', onlyWindows, async (t) => {
    const { own, checkout, leave } = world(t);
    const path = checkout('earlier');
    const generation = join(await leave(path), 'adapter', 'generation-1');
    const token = randomUUID();
    const ended = [process.pid, '100000000000000000'];
    writeFileSync(
      join(generation, 'request'),
      [randomUUID(), token, 'command', ...ended].join('\n'),
    );
    if (verb === 'cleanup') {
      writeFileSync(join(generation, 'keeper'), [token, ...ended].join('\n'));
      writeFileSync(join(generation, 'intent'), token + '\nlaunch');
    }
    const attempts = failWindowsCall(t, verb);
    await assert.rejects(own(path, unexpectedVerification), {
      code: 'end_unconfirmed',
      message:
        'An earlier Temrax verification left a job without a confirmed end. ' + helperTimeout(),
    });
    assert.equal(attempts(), 1);
    assert.ok(existsSync(generation));
  });
}

test(
  'Windows checkout: weakened helper store rights name that folder, not owners',
  onlyWindows,
  async (t) => {
    const store = freshHelperStore(t);
    const { own, checkout, jobRoot } = world(t);
    const path = checkout('helpers-acl');
    const icacls = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
    const acl = (...args: string[]) =>
      execFileSync(icacls, [store, ...args], { stdio: 'ignore', windowsHide: true });
    const expectWeakened = (error: unknown) => {
      assert.ok(error instanceof Error && error.name === 'CliRefusal');
      assert.equal((error as { code?: unknown }).code, 'helper_start_failed');
      assert.ok(error.message.includes(store), error.message);
      assert.match(error.message, /ownership.*access list/u);
      assert.ok(!error.message.includes(join(jobRoot, 'owners')), error.message);
      assert.doesNotMatch(error.message, /\bowners\b/u);
      assert.ok(!error.message.includes('usable answer'), error.message);
      return true;
    };

    assert.equal(await withFolderChecks(() => own(path, () => 'verified')), 'verified');

    // Bootstrap cscript path (before the storage reader starts).
    acl('/grant', '*S-1-1-0:(W)');
    try {
      await assert.rejects(
        withFolderChecks(() => own(path, unexpectedVerification)),
        expectWeakened,
      );
    } finally {
      acl('/remove:g', '*S-1-1-0');
    }
    assert.equal(await withFolderChecks(() => own(path, () => 'restored')), 'restored');

    // Active storage-reader path (after provisioning already started the reader).
    await withFolderChecks(async () => {
      provisionCurrentHelper();
      acl('/grant', '*S-1-1-0:(W)');
      try {
        await assert.rejects(own(path, unexpectedVerification), expectWeakened);
      } finally {
        acl('/remove:g', '*S-1-1-0');
      }
      assert.equal(await own(path, () => 'recovered'), 'recovered');
    });
  },
);

test(
  'a Windows ARM Node process cannot acquire a verification identity',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { own, checkout } = world(t);
    const path = checkout('arm');
    const original = Object.getOwnPropertyDescriptor(process, 'arch')!;
    try {
      Object.defineProperty(process, 'arch', { ...original, value: 'arm64' });
      await assert.rejects(
        own(path, () => assert.fail('unexpected verification')),
        {
          code: 'identity_unavailable',
          message: /x64 Node\.js.*optional dependencies/u,
        },
      );
    } finally {
      Object.defineProperty(process, 'arch', original);
    }
  },
);

test('two checkouts are owned at the same time, each with job directories of its own', async (t) => {
  const { checkout, folders, own } = world(t);
  const [first, second] = [checkout('first'), checkout('second')];
  await own(first, async (left) => {
    mkdirSync(join(left, 'adapter'), { recursive: true });
    await own(second, (right) => {
      assert.notEqual(left, right);
      assert.equal(dirname(left), dirname(right));
      mkdirSync(join(right, 'adapter'), { recursive: true });
    });
    // The second one tidied up on its way out and left the folder of the first one alone.
    assert.deepEqual(folders(), [basename(left)]);
  });
  assert.deepEqual(folders(), []);
});

test(
  'a later checkout can reuse an inode only after the earlier starter ended',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { checkout, own, leave, jobRoot } = world(t);
    const first = checkout('first');
    await delay(25);
    mkdirSync(join(first, '.git'));
    const prior = await leave(first);
    const next = checkout('next');
    await delay(25);
    mkdirSync(join(next, '.git'));
    const a = lstatSync(first, { bigint: true });
    const b = lstatSync(next, { bigint: true });
    if (!(
      a.birthtimeNs > 0n &&
      a.birthtimeNs < a.ctimeNs &&
      a.birthtimeNs < b.birthtimeNs &&
      b.birthtimeNs < b.ctimeNs
    )) {
      t.skip('no distinct directory birth times');
      return;
    }
    // Give the earlier record the same device and inode as the new checkout.
    const [path, , run] = basename(prior).split('-');
    const folder = await own(next, (jobs) => basename(jobs).split('-')[1]);
    const earlier = join(jobRoot, `${path}-${folder}-${run}`);
    renameSync(prior, earlier);
    const refused = (where: string) =>
      assert.rejects(
        own(where, () => assert.fail('started')),
        { code: 'end_unconfirmed' },
      );
    await refused(next);
    const starter = join(earlier, 'starter');
    const record = JSON.parse(readFileSync(starter, 'utf8'));
    record.created = record.created.replace(/[0-9]$/u, (digit: string) =>
      digit === '0' ? '1' : '0',
    );
    writeFileSync(starter, JSON.stringify(record));
    assert.equal(await own(next, () => 'started'), 'started');
    await refused(first);
    const birth = join(earlier, 'checkout-birth');
    assert.equal(readFileSync(birth, 'utf8'), `${a.birthtimeNs}\n`);
    for (const note of [`${b.birthtimeNs}\n`, '1', 'wrong\n']) {
      writeFileSync(birth, note);
      await refused(next);
    }
    rmSync(birth);
    await refused(next);
    assert.ok(existsSync(join(earlier, 'adapter', 'generation-1')));
  },
);

test('a second verification of the same checkout is refused, however the checkout is named', async (t) => {
  const { root, checkout, own } = world(t);
  const path = checkout('project');
  const link = join(root, 'link');
  symlinkSync(path, link, 'junction');
  const refused = () => assert.fail('started beside the first one');
  const told = { ...busy, message: /is running in this checkout\. Start again when it has ended/u };
  await own(path, async () => {
    for (const name of [path, `${path}/.`, link]) await assert.rejects(own(name, refused), told);
    if (process.platform === 'win32') await assert.rejects(own(path.toUpperCase(), refused), told);
  });
  // A refusal takes nothing from the first one, and its end lets the next one start.
  assert.equal(await own(link, () => 'started'), 'started');
});

test('a folder below the top of a work tree is the same checkout, another repository in it is not', async (t) => {
  const { checkout, own, leave } = world(t);
  const path = checkout('project');
  const [part, inner] = [join(path, 'packages', 'part'), join(path, 'vendor', 'inner')];
  for (const folder of [join(path, '.git'), part, join(inner, '.git')])
    mkdirSync(folder, { recursive: true });
  const refused = () => assert.fail('started in the same files');
  await own(path, async () => {
    await assert.rejects(own(part, refused), busy);
    assert.equal(await own(inner, () => 'started'), 'started');
  });
  await own(part, () => assert.rejects(own(path, refused), busy));
  await leave(part);
  await assert.rejects(own(path, refused), { code: 'end_unconfirmed' });
});

test('of several starts at the same moment exactly one owns the checkout', async (t) => {
  const { checkout, own } = world(t);
  const path = checkout('project');
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let refused = 0;
  const starts = Array.from({ length: 8 }, () =>
    own(path, () => held).then(
      () => 'owned',
      (error: { code?: string }) => {
        if (++refused === 7) release();
        return error.code;
      },
    ),
  );
  assert.deepEqual((await Promise.all(starts)).sort(), [
    ...Array.from({ length: 7 }, () => 'checkout_busy'),
    'owned',
  ]);
});

test('a job without a confirmed end blocks its checkout and no other', async (t) => {
  const { root, checkout, folders, jobRoot, own, leave } = world(t);
  const [path, other] = [checkout('project'), checkout('other')];
  const jobs = await leave(path);
  const run = basename(jobs).split('-')[2]!;
  const reports = join(dirname(jobRoot), `reports-${run.slice(0, 8)}-left`);
  mkdirSync(reports);
  // On Windows `inspectJobDirectory` diagnoses read-only without copying into `snapshot`.
  const snapshot = join(root, 'snapshot');
  mkdirSync(snapshot);
  const looked = inspectJobDirectory(join(jobs, 'adapter'), 'win32', snapshot);
  assert.deepEqual([looked.state, readdirSync(snapshot)], ['unconfirmed', []]);
  const blocked = {
    name: 'CliRefusal',
    code: 'end_unconfirmed',
    message: new RegExp(basename(jobs), 'u'),
  };
  const refused = () => assert.fail('replaced a job without a confirmed end');
  await assert.rejects(own(path, refused), blocked);
  // Another checkout works beside it and leaves the folder alone.
  assert.equal(await own(other, () => 'started'), 'started');
  assert.deepEqual([folders(), existsSync(reports)], [[basename(jobs)], true]);

  // What the job left reaches the folder after a move, and a new checkout at the old place.
  const moved = join(root, 'moved');
  renameSync(path, moved);
  await assert.rejects(own(moved, refused), blocked);
  mkdirSync(path);
  await assert.rejects(own(path, refused), blocked);

  // The operator ended the processes and moved the folder away.
  renameSync(jobs, join(root, 'aside'));
  assert.equal(await own(path, () => 'started'), 'started');
  assert.equal(existsSync(reports), false);
  assert.equal(await own(moved, () => 'started'), 'started');
});

test(
  'what a real job left after its keeper was lost blocks its checkout until it is moved away',
  compiledToyOptions({ skip: process.platform !== 'linux' }),
  async (t) => {
    const { root, checkout, folders, own } = world(t);
    const path = checkout('project');
    // The job outlives its keeper as an orphan. The test ends it itself.
    const probe = identityProbe();
    const { listing, orphan } = await own(path, async (jobs) => {
      const slot = join(jobs, 'listing');
      mkdirSync(slot, { recursive: true });
      const ticket = await start(slot, {
        executable: process.execPath,
        cwd: path,
        args: ['-e', 'require("node:fs").writeFileSync("up", ""); setTimeout(() => {}, 120000)'],
        timeoutMs: 180000,
      });
      const until = async (state: string) => {
        for (const end = Date.now() + 120_000; ; await delay(20)) {
          const seen = inspect(ticket);
          if (seen.state === state) return seen;
          assert.ok(Date.now() < end, `the job is ${seen.state}`);
        }
      };
      const running = await until('running');
      // The keeper knows the process before it lets it work. Only a working one outlives the keeper.
      for (const end = Date.now() + 120_000; !existsSync(join(path, 'up')); await delay(20)) {
        assert.equal(inspect(ticket).state, 'running', 'the job ended before beginning its work');
        assert.ok(Date.now() < end, 'the job did not begin its work');
      }
      assert.ok('root' in running && running.root);
      const orphan = running.root;
      t.after(() => {
        if (probe.state(orphan) === 'living') process.kill(orphan.pid, 'SIGKILL');
      });
      const keeper = readFileSync(join(slot, 'generation-1', 'keeper'), 'utf8').split('\n');
      process.kill(Number(keeper[1]), 'SIGKILL');
      await until('unconfirmed');
      return { listing: slot, orphan };
    });
    const refused = () => assert.fail('started beside the orphan');
    const named = {
      code: 'end_unconfirmed',
      message: new RegExp(basename(dirname(listing)), 'u'),
    };
    await assert.rejects(own(path, refused), named);
    assert.equal(probe.state(orphan), 'living');
    // It is found again after a move, and by a new checkout at the old place.
    const moved = join(root, 'moved');
    renameSync(path, moved);
    await assert.rejects(own(moved, refused), named);
    mkdirSync(path);
    await assert.rejects(own(path, refused), named);
    assert.equal(await own(checkout('other'), () => 'started'), 'started');
    assert.deepEqual(folders(), [basename(dirname(listing))]);
    renameSync(dirname(listing), join(root, 'aside'));
    assert.equal(await own(path, () => 'started'), 'started');
  },
);

test('a step without a confirmed end blocks its checkout, and its slot decides when it is over', async (t) => {
  const { root, home, checkout, folders, own } = world(t);
  const [path, other] = [checkout('project'), checkout('other')];
  const acquisition = 'a'.repeat(32);
  const slot = join(slotJobRoot(placesOf(home).state, 'two-words'), acquisition);
  // Its Temrax is gone. The records of the step lie at its load slot and prove no end.
  const leave = () =>
    own(path, (jobs) => {
      mkdirSync(join(jobs, `step-${acquisition}-two-words`), { recursive: true });
      mkdirSync(join(slot, 'generation-1'), { recursive: true });
      return jobs;
    });
  const jobs = await leave();
  await assert.rejects(
    own(path, () => assert.fail('started beside the step')),
    {
      code: 'end_unconfirmed',
      message: new RegExp(`${basename(jobs)}.step-${acquisition}-two-words$`, 'u'),
    },
  );
  assert.equal(await own(other, () => 'started'), 'started');
  assert.deepEqual(folders(), [basename(jobs)]);
  // The slot removes the records of a step once it has ended.
  rmSync(slot, { recursive: true });
  assert.equal(await own(path, () => 'started'), 'started');
  assert.deepEqual(folders(), []);

  // Or the operator moves away the folder that the message names. The slot keeps its own.
  const again = await leave();
  renameSync(join(again, `step-${acquisition}-two-words`), join(root, 'aside'));
  assert.equal(await own(path, () => 'started'), 'started');
  assert.ok(existsSync(slot));
});

test('a job from before the folders were divided still blocks every checkout', async (t) => {
  const { home, checkout, jobRoot, own } = world(t);
  const paths = [checkout('project'), checkout('other')];
  const refused = () => assert.fail('started');
  for (const name of ['adapter', 'listing']) {
    mkdirSync(join(jobRoot, name, 'generation-1'), { recursive: true });
    for (const path of paths)
      await assert.rejects(own(path, refused), {
        code: 'end_unconfirmed',
        message: new RegExp(`${name}$`, 'u'),
      });
    // An unused one proves nothing against anybody.
    rmSync(join(jobRoot, name, 'generation-1'), { recursive: true });
    for (const path of paths) assert.equal(await own(path, () => 'started'), 'started');
  }
  if (process.platform === 'win32') return;
  // One at its work belongs to an older Temrax, and nobody knows in which checkout.
  const job = { executable: process.execPath, cwd: home, timeoutMs: 60_000 };
  for (const name of ['adapter', 'listing']) {
    const ticket = await start(join(jobRoot, name), {
      ...job,
      args: ['-e', 'setTimeout(() => {}, 30000)'],
    });
    for (const path of paths)
      await assert.rejects(own(path, refused), {
        ...busy,
        message: /^An older version of Temrax/u,
      });
    for (cancel(ticket); inspect(ticket).state !== 'confirmed-end';) await delay(20);
    assert.equal(await own(paths[0]!, () => 'started'), 'started');
  }
});

test('records that change at this moment get time to say what became of their job', async (t) => {
  const { checkout, own, leave } = world(t);
  const path = checkout('project');
  const jobs = await leave(path);
  setTimeout(() => rmSync(join(jobs, 'adapter', 'generation-1'), { recursive: true }), 250);
  assert.equal(await own(path, () => 'started'), 'started');
});

test('the note of a step goes when its slot has let it go, whatever that leaves of the records', async (t) => {
  const { host, home, checkout } = world(t);
  const path = checkout('project');
  const acquisition = 'c'.repeat(32);
  const records = join(slotJobRoot(placesOf(home).state, 'default'), acquisition, 'generation-1');
  let confirmed = false;
  const slots = {
    acquire: async () => ({
      acquisition,
      release: async () => {
        if (!confirmed) throw new Error('run_active');
      },
    }),
  } as unknown as Slots;
  await ownCheckout(host, path, async (places) => {
    const noted = notedSlots(slots, places, 'default');
    const hold = await noted.acquire({ request: 'load' }, { label: 'test' });
    // Records that prove no end, as a removal leaves them that another program disturbed.
    mkdirSync(records, { recursive: true });
    // Beside the note of who started the verification (and Linux birth-time metadata when known).
    const real = realpathSync.native(path);
    let top = real;
    while (!existsSync(join(top, '.git')) && dirname(top) !== top) top = dirname(top);
    const { birthtimeNs, ctimeNs } = statSync(existsSync(join(top, '.git')) ? top : real, {
      bigint: true,
    });
    const hasBirth = process.platform === 'linux' && birthtimeNs > 0n && birthtimeNs < ctimeNs;
    const expectedBase = hasBirth ? ['checkout-birth'] : [];
    const notes = () =>
      readdirSync(places.jobs)
        .filter((name) => name !== 'starter')
        .sort();
    await assert.rejects(hold.release());
    assert.deepEqual(notes(), [...expectedBase, `step-${acquisition}-default`].sort());
    if (hasBirth) {
      assert.equal(readFileSync(join(places.jobs, 'checkout-birth'), 'utf8'), `${birthtimeNs}\n`);
    }
    confirmed = true;
    await hold.release();
    assert.deepEqual(notes(), expectedBase);
  });
  assert.equal(await ownCheckout(host, path, async () => 'started'), 'started');
});

test('an ended owner gives way at once, a living one does not; its folder goes too', async (t) => {
  const { jobRoot, home, checkout, folders, own } = world(t);
  const [path, gone] = [checkout('project'), checkout('gone')];
  const program = `
    import { mkdirSync } from 'node:fs';
    import { join } from 'node:path';
    const load = (name) => import(new URL(name, ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', '/')).href)}));
    const { ownCheckout } = await load('checkout-owner.ts');
    const { processHost } = await load('host.ts');
    const host = { ...processHost(), home: ${JSON.stringify(home)} };
    await ownCheckout(host, process.argv[1], async ({ jobs, reports }) => {
      mkdirSync(join(jobs, 'adapter'), { recursive: true });
      mkdirSync(reports);
      process.stdout.write('owned');
      await new Promise(() => setInterval(() => {}, 1000));
    });`;
  const start = async (repository: string) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program, repository], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => child.kill('SIGKILL'));
    const died = once(child, 'exit').then(() => assert.fail('the owner did not start'));
    await Promise.race([once(child.stdout, 'data'), died]);
    died.catch(() => {});
    return async () => {
      child.kill('SIGKILL');
      await once(child, 'exit');
    };
  };
  const [endFirst, endSecond] = [await start(path), await start(gone)];
  const reports = () =>
    readdirSync(join(placesOf(home).state, 'verify')).filter((name) => name.startsWith('reports-'));
  assert.equal(folders().length, 2);
  // Age ends nothing.
  for (const old of [
    join(jobRoot, 'owners', 'state.json'),
    ...folders().map((name) => join(jobRoot, name)),
  ])
    utimesSync(old, 0, 0);
  await assert.rejects(
    own(path, () => assert.fail('started beside a living owner')),
    busy,
  );
  // A third one tidies up and leaves both alone.
  await own(checkout('third'), () => null);
  assert.deepEqual([folders().length, reports().length], [2, 2]);
  await endFirst();
  await endSecond();
  // The checkout of the second one no longer exists. The next verification anywhere tidies up.
  rmSync(gone, { recursive: true });
  assert.equal(await own(path, () => 'started'), 'started');
  assert.deepEqual([folders(), reports()], [[], []]);
});

test('only a proven end takes an owner away, and leaving never changes a result', async (t) => {
  const { checkout, jobRoot, own } = world(t);
  const path = checkout('project');
  const file = join(jobRoot, 'owners', 'state.json');
  let during = '';
  const result = await own(path, (jobs) => {
    during = readFileSync(file, 'utf8');
    writeFileSync(file, '{}');
    return basename(jobs);
  });
  // The record could not be read on the way out. The process lives, but its verification is over.
  assert.equal(JSON.parse(during).owners.length, 1);
  writeFileSync(file, during);
  assert.equal(await own(path, () => 'started'), 'started');
  // The number of an owner that ended belongs to another process now: this one started later.
  const [owner] = JSON.parse(during).owners;
  const created = owner.created.replace(/[0-9]$/u, (digit: string) => (digit === '0' ? '1' : '0'));
  const reused = { ...owner, run: 'f'.repeat(16), created };
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, owners: [reused] }));
  assert.equal(await own(path, () => 'started'), 'started');
  // An owner nobody can judge stays: its number may belong to a process at its work.
  const [place, folder] = result.split('-');
  const unknown = { path: place, folder, run: '0'.repeat(16), pid: process.pid, created: 'x' };
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, owners: [unknown] }));
  await assert.rejects(
    own(path, () => assert.fail('started')),
    busy,
  );
});

test('a claim waits as long as another process holds the record of the owners', async (t) => {
  const { checkout, jobRoot, own } = world(t);
  const path = checkout('project');
  const owners = join(jobRoot, 'owners');
  const { pid, created } = await own(
    path,
    () => JSON.parse(readFileSync(join(owners, 'state.json'), 'utf8')).owners[0],
  );
  const token = randomUUID();
  writeFileSync(join(owners, `lock-${token}`), [token, pid, created].join('\n'));
  // It asks again and again, each time with a lock of its own that is gone at once.
  let asked = 0;
  const watcher = watch(owners, (_, name) => void (asked += Number(name?.startsWith('lock-'))));
  t.after(() => watcher.close());
  let entered = false;
  const claim = own(path, () => (entered = true));
  for (const end = Date.now() + 30_000; asked < 5; await delay(10))
    assert.ok(Date.now() < end, 'the claim did not ask');
  assert.equal(entered, false);
  rmSync(join(owners, `lock-${token}`));
  assert.equal(await claim, true);
});

test('a link in place of an ended folder goes, and what it leads to stays', async (t) => {
  const { root, checkout, jobRoot, folders, own } = world(t);
  const outside = join(root, 'outside');
  mkdirSync(join(outside, 'below'), { recursive: true });
  writeFileSync(join(outside, 'below', 'kept.txt'), 'kept');
  const path = checkout('project');
  const folder = basename(await own(path, (jobs) => jobs));
  symlinkSync(outside, join(jobRoot, folder), 'junction');
  const reports = join(dirname(jobRoot), `reports-${'a'.repeat(8)}-left`);
  symlinkSync(outside, reports, 'junction');
  await own(checkout('another'), () => null);
  assert.equal(readFileSync(join(outside, 'below', 'kept.txt'), 'utf8'), 'kept');
  assert.deepEqual(folders(), []);
  assert.equal(lstatSync(reports, { throwIfNoEntry: false }), undefined);
});

test('jobs and owners of verifications never lie in the state of the slots', async (t) => {
  const { home, checkout, jobRoot, own } = world(t);
  const jobs = await own(checkout('project'), (folder) => folder);
  const { state } = placesOf(home);
  // A project may call the state of its slots like the folder of the verifications.
  for (const name of [executionDefaults.slots.stateDir, 'verify', 'jobs', 'owners']) {
    const slots = slotStateLocation(state, name);
    for (const own of [jobs, join(jobRoot, 'owners')])
      for (const [outer, inner] of [
        [slots, own],
        [own, slots],
      ] as const)
        assert.ok(relative(outer, inner).startsWith('..'), `${inner} in ${outer}`);
  }
});

test('a record of the owners that does not read exactly is refused and stays', async (t) => {
  const { root, checkout, jobRoot, own } = world(t);
  const path = checkout('project');
  await own(path, () => null);
  const file = join(jobRoot, 'owners', 'state.json');
  const good = JSON.parse(readFileSync(file, 'utf8'));
  for (const text of ['', '{}', '[]', JSON.stringify({ ...good, owners: [{ path: 'x' }] })]) {
    writeFileSync(file, text);
    await assert.rejects(
      own(path, () => assert.fail('started')),
      {
        code: 'state_unreadable',
        message: /\(state_unreadable\).* move this folder away: .*owners$/u,
      },
    );
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  // A folder in the place of the record is no record either.
  rmSync(file);
  mkdirSync(file);
  await assert.rejects(
    own(path, () => assert.fail('started')),
    { code: 'state_unreadable' },
  );
  assert.deepEqual(readdirSync(file), []);
  // Neither is a file in the place of its folder.
  rmSync(dirname(file), { recursive: true });
  writeFileSync(dirname(file), 'no folder');
  await assert.rejects(
    own(path, () => assert.fail('started')),
    { code: 'state_unreadable', message: /move this folder away: .*owners$/u },
  );
  assert.equal(readFileSync(dirname(file), 'utf8'), 'no folder');
  // Neither is a link to a folder elsewhere, whatever lies in that.
  rmSync(dirname(file));
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'state.json'), JSON.stringify(good));
  symlinkSync(elsewhere, dirname(file), 'junction');
  await assert.rejects(
    own(path, () => assert.fail('started')),
    { code: 'state_unreadable' },
  );
  assert.deepEqual(readdirSync(elsewhere), ['state.json']);
});

test(
  'a job that outlives its Temrax keeps its folder and its reports until it has ended',
  {
    skip:
      process.platform === 'win32' &&
      'the job is one of the POSIX supervisor; verify-at-once.test.ts has this case on Windows',
  },
  async (t) => {
    const { host, home, checkout, own } = world(t);
    const [gone, other] = [checkout('gone'), checkout('other')];
    const verify = join(placesOf(home).state, 'verify');
    const left = await ownCheckout(host, gone, async ({ jobs, reports }) => {
      mkdirSync(join(jobs, 'adapter'), { recursive: true });
      mkdirSync(reports);
      assert.equal(dirname(reports), verify);
      const job = { executable: process.execPath, cwd: home, timeoutMs: 60_000 };
      const args = ['-e', 'setTimeout(() => {}, 30000)'];
      return { jobs, reports, ticket: await start(join(jobs, 'adapter'), { ...job, args }) };
    });
    rmSync(gone, { recursive: true });
    assert.equal(await own(other, () => 'started'), 'started');
    assert.deepEqual([existsSync(left.jobs), existsSync(left.reports)], [true, true]);
    assert.equal(inspect(left.ticket).state, 'running');
    for (cancel(left.ticket); inspect(left.ticket).state !== 'confirmed-end';) await delay(20);
    assert.equal(await own(other, () => 'started'), 'started');
    assert.deepEqual([existsSync(left.jobs), existsSync(left.reports)], [false, false]);
  },
);

test(
  'doctor inspects Windows verify job directories without mutating them',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { host, lines, checkout, leave } = world(t);
    const jobs = async () => {
      await run(['doctor'], host);
      const { checks, operatorSteps } = JSON.parse(lines.at(-1)!) as {
        checks: {
          id: string;
          status: string;
          reason: string | null;
          detail: Record<string, unknown>;
        }[];
        operatorSteps: string[];
      };
      const { status, reason, detail } = checks.find(({ id }) => id === 'jobs.verify')!;
      return { status, reason, detail, operatorSteps };
    };
    const empty = await jobs();
    assert.deepEqual(
      [empty.status, empty.reason, empty.detail],
      ['passed', null, { jobDirectories: 0 }],
    );
    const left = await leave(checkout('project'));
    const record = join(left, 'adapter', 'generation-1', 'record');
    writeFileSync(record, 'as it was');
    const stuck = await jobs();
    assert.equal(stuck.status, 'blocked');
    assert.equal(stuck.reason, 'end_unconfirmed');
    assert.equal(stuck.detail['reason'], 'record-unreadable');
    assert.deepEqual(stuck.detail['jobDirectories'], [join(left, 'adapter')]);
    assert.ok(stuck.operatorSteps.some((step) => step.includes(join(left, 'adapter'))));
    assert.equal(readFileSync(record, 'utf8'), 'as it was');
  },
);

test(
  'doctor names every folder with a job without a confirmed end',
  { skip: process.platform === 'win32' && 'inspection would run the recovery of the next start' },
  async (t) => {
    const { host, home, lines, checkout, own, leave } = world(t);
    const checkOf = async () => {
      await run(['doctor'], host);
      const report = JSON.parse(lines.at(-1)!) as {
        checks: { id: string; status: string; reason: string; detail: Record<string, unknown> }[];
        operatorSteps: string[];
      };
      return { ...report, jobs: report.checks.find(({ id }) => id === 'jobs.verify')! };
    };
    assert.equal((await checkOf()).jobs.status, 'passed');
    // A job at its work is no fault, and nobody is told to move its folder away.
    await own(checkout('busy'), async (jobs) => {
      const slot = join(jobs, 'adapter');
      mkdirSync(slot, { recursive: true });
      const job = { executable: process.execPath, cwd: home, timeoutMs: 60_000 };
      const ticket = await start(slot, { ...job, args: ['-e', 'setTimeout(() => {}, 30000)'] });
      // Beside it one that starts: its helper has not reported yet.
      const starting = join(jobs, 'listing');
      cpSync(slot, starting, { recursive: true });
      rmSync(join(starting, 'generation-1', 'keeper'));
      const during = await checkOf();
      assert.deepEqual([during.jobs.status, during.jobs.detail['jobDirectories']], ['passed', 2]);
      rmSync(starting, { recursive: true });
      assert.ok(!during.operatorSteps.some((step) => step.includes(jobs)));
      for (cancel(ticket); inspect(ticket).state !== 'confirmed-end';) await delay(20);
    });

    const left = [await leave(checkout('first')), await leave(checkout('second'))];
    // The records of a step lie at its slot. Named is the folder that lets the checkout go.
    const acquisition = 'b'.repeat(32);
    const step = await own(checkout('third'), (jobs) => {
      mkdirSync(join(jobs, `step-${acquisition}-default`), { recursive: true });
      const slots = slotJobRoot(placesOf(home).state, 'default');
      mkdirSync(join(slots, acquisition, 'generation-1'), { recursive: true });
      return join(jobs, `step-${acquisition}-default`);
    });
    // One from before the folders were divided blocks every checkout and is named as well.
    const shared = join(placesOf(home).state, 'verify', 'jobs', 'listing');
    mkdirSync(join(shared, 'generation-1'), { recursive: true });
    const directories = [...left.map((folder) => join(folder, 'adapter')), step, shared].sort();
    const { jobs, operatorSteps } = await checkOf();
    assert.deepEqual([jobs.status, jobs.reason], ['blocked', 'end_unconfirmed']);
    assert.deepEqual((jobs.detail['jobDirectories'] as string[]).toSorted(), directories);
    for (const directory of directories) {
      assert.ok(operatorSteps.some((step) => step.includes(directory)));
      assert.ok(existsSync(directory));
    }
  },
);
