// What one start of a command costs on Windows in processes, and what each of them protects. The
// programs are counted where Node creates them; keeper, checker, folders and jobs are real.
import { freshHelperStore, privateTestFolder } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import timers, { setTimeout as delay } from 'node:timers/promises';
import { disposableFolder } from '../src/disposable.ts';
import { nativeExecution } from '../src/execution.ts';
import { contentDigest, publishHost } from '../src/artifact.ts';
import { HelperFailure, LaunchUnconfirmed } from '../src/helper.ts';
import { identityProbe, provisionCurrentHelper } from '../src/host.ts';
import { checkOwnedFolder, checkOwnedFolders, createOwnedFolder } from '../src/windows/folders.ts';
import { cancel, inspect, recover, start, seenRunning } from '../src/windows/index.ts';
import type { Ticket } from '../src/windows/index.ts';
import { keeperArguments, windowsBuilder } from '../src/windows/provision.ts';
import { injected, refusedSync } from './support/inject.ts';

const onWindows = { skip: process.platform !== 'win32' };
type Call = (file: string, args: unknown, ...rest: unknown[]) => unknown;

/** What a call starts: the keeper's verb, or the program's name. */
function program(file: string, args: unknown): string {
  const name = basename(file).toLowerCase();
  return name === 'python.exe' ? String((args as string[])[keeperArguments('', []).length]) : name;
}

/** Runs `body` and gives the programs this process created meanwhile, in order. */
async function counted<T>(body: () => Promise<T> | T): Promise<{ result: T; started: string[] }> {
  const started: string[] = [];
  const note = (original: unknown, file: string, args: unknown, ...rest: unknown[]) => {
    started.push(program(file, args));
    return (original as Call)(file, args, ...rest);
  };
  const result = await injected({ spawn: note, spawnSync: note, execFileSync: note }, body);
  return { result, started };
}

function world(t: TestContext) {
  freshHelperStore(t);
  const slot = privateTestFolder('temrax-start-once-');
  t.after(() => rmSync(slot, { recursive: true, force: true, maxRetries: 5 }));
  const command = { executable: process.execPath, cwd: slot, args: ['-e', ''] };
  provisionCurrentHelper();
  return { slot, command };
}

async function ended(ticket: Ticket): Promise<void> {
  const until = Date.now() + 60_000;
  while (inspect(ticket).state !== 'confirmed-end') {
    assert.ok(Date.now() < until, 'the job has no confirmed end');
    await delay(50);
  }
}

const requestOf = (ticket: Ticket) =>
  readFileSync(join(ticket.slot, `generation-${ticket.generation}`, 'request'), 'utf8').split('\n');

test(
  'a helper is asked for the creation time of this process until one answer is exact, then never again',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const answers: [string, (file: string) => unknown][] = [
      ['a call that did not run', (file) => refusedSync(file)],
      ['no creation time', () => ({ status: 0, signal: null, stdout: 'unknown', stderr: '' })],
    ];
    for (const [what, answer] of answers)
      await injected(
        {
          spawnSync: (original, file, args, ...rest) =>
            program(file, args) === 'birth'
              ? answer(file)
              : (original as Call)(file, args, ...rest),
        },
        async () => {
          await assert.rejects(start(slot, command), HelperFailure, what);
          assert.equal(recover(slot), undefined, what + ': nothing reserved');
        },
      );
    const births = (started: string[]) => started.filter((name) => name === 'birth').length;
    const first = await counted(() => start(slot, command));
    assert.equal(births(first.started), 1);
    await ended(first.result);
    const second = await counted(() => start(slot, command));
    assert.equal(births(second.started), 0);
    await ended(second.result);
    // A helper in another store has not answered yet: it runs once before a reservation names it.
    freshHelperStore(t);
    provisionCurrentHelper();
    const other = await counted(() => start(slot, command));
    assert.equal(births(other.started), 1);
    await ended(other.result);
    // Windows' own answer for this process, asked anew, is what every request recorded.
    const { pid, created } = identityProbe().current();
    for (const ticket of [first.result, second.result, other.result])
      assert.deepEqual(requestOf(ticket).slice(3), [String(pid), created]);
  },
);

test(
  'the kept creation time answers for no other process: a reused number is another process',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, command);
    await ended(ticket);
    const { pid, created } = identityProbe().current();
    // A reservation nothing has bound, made by a process of the given number and creation time.
    const reserved = (generation: number, born: string): Ticket => {
      const folder = join(slot, `generation-${generation}`);
      const token = randomUUID();
      mkdirSync(folder);
      writeFileSync(
        join(folder, 'request'),
        [randomUUID(), token, 'invented-fingerprint', pid, born].join('\n'),
      );
      return { slot, generation, token };
    };
    // Its maker lives, as Windows says: the launch may still come.
    assert.deepEqual(inspect(reserved(2, created)), { state: 'unconfirmed', reason: 'starting' });
    // The same number with another creation time: that maker has ended, so the launch never comes.
    const earlier = String(BigInt(created) - 1n);
    assert.deepEqual(inspect(reserved(3, earlier)), { state: 'launch-failed' });
  },
);

const keeperVerbs = ['birth', 'identity', 'seal', 'cleanup'];
const asked = (started: string[]) => started.filter((name) => keeperVerbs.includes(name));
const quick = (cwd: string, script: string) => ({
  executable: process.execPath,
  cwd,
  args: ['-e', script],
  env: {},
  input: '',
});

test(
  'a job waited for by the process that started it costs no helper call from start to confirmed end',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    await ended(await start(slot, command));
    const { result, started } = await counted(() =>
      nativeExecution(slot)(quick(slot, 'setTimeout(() => process.stdout.write("ran"), 700)')),
    );
    assert.equal(result.confirmedEnd, true);
    assert.equal(result.stdout, 'ran');
    assert.deepEqual(asked(started), []);
    assert.equal(started.filter((name) => name === 'stream').length, 1);
  },
);

test(
  'a keeper that dies without a receipt is proven ended by the helper before its job is cleaned up',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, { ...command, args: ['-e', 'setInterval(() => {}, 1000)'] });
    const keeper = Number(
      readFileSync(join(slot, 'generation-1', 'keeper'), 'utf8').split('\n')[1],
    );
    // The living twin: the same job answers without a helper call while its keeper runs.
    const alive = await counted(() => inspect(ticket));
    assert.equal(alive.result.state, 'running');
    assert.deepEqual(asked(alive.started), []);
    assert.equal(seenRunning(ticket), true);
    process.kill(keeper);
    // Wait for Node to report the exit before counting calls to the helper.
    const until = Date.now() + 60_000;
    while (seenRunning(ticket) && Date.now() < until) await delay(20);
    assert.equal(seenRunning(ticket), false);
    let after = await counted(() => inspect(ticket));
    while (after.result.state !== 'crash-cleanup' && Date.now() < until) {
      await delay(50);
      after = await counted(() => inspect(ticket));
    }
    assert.equal(after.result.state, 'crash-cleanup');
    // Its end first, then the empty job, then the end of its root: each by the helper itself.
    assert.deepEqual(asked(after.started), ['identity', 'cleanup', 'identity']);
    assert.equal(seenRunning(ticket), false);
  },
);

test(
  'a keeper record that names another process than the one started here is asked of the helper',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, { ...command, args: ['-e', 'setInterval(() => {}, 1000)'] });
    const record = join(slot, 'generation-1', 'keeper');
    const own = readFileSync(record, 'utf8');
    try {
      const { pid, created } = identityProbe().current();
      writeFileSync(record, [ticket.token, pid, created].join('\n'));
      const other = await counted(() => inspect(ticket));
      assert.equal(other.result.state, 'running');
      assert.deepEqual(asked(other.started), ['identity']);
      assert.equal(seenRunning(ticket), false);
      // The right process under another ticket, and no record at all.
      writeFileSync(record, own.replace(ticket.token, randomUUID()));
      assert.equal(seenRunning(ticket), false);
      rmSync(record);
      assert.equal(seenRunning(ticket), false);
      writeFileSync(record, own);
      assert.equal(seenRunning(ticket), true);
    } finally {
      writeFileSync(record, own);
      cancel(ticket);
      await ended(ticket);
    }
  },
);

test(
  'a standing receipt needs no identity, and counts only beside the unchanged recorded helper',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, command);
    await ended(ticket);
    while (seenRunning(ticket)) await delay(20);
    const intact = await counted(() => inspect(ticket));
    assert.equal(intact.result.state, 'confirmed-end');
    assert.deepEqual(asked(intact.started), []);
    const script = join(dirname(provisionCurrentHelper().path), 'keeper.py');
    const bytes = readFileSync(script);
    writeFileSync(script, Buffer.concat([bytes, Buffer.from('#')]));
    const unavailable = { state: 'unconfirmed', reason: 'artifact-unavailable' };
    assert.deepEqual(inspect(ticket), unavailable);
    writeFileSync(script, bytes);
    assert.equal(inspect(ticket).state, 'confirmed-end');
    // Without the receipt the keeper's identity decides again: it ended and left no witness.
    rmSync(join(slot, 'generation-1', 'receipt'));
    rmSync(join(slot, 'generation-1', 'request'));
    const lost = await counted(() => inspect(ticket));
    assert.deepEqual(lost.result, { state: 'unconfirmed', reason: 'witness-lost' });
    assert.deepEqual(asked(lost.started), ['identity']);
  },
);

const scripts = (started: string[]) => started.filter((name) => name === 'cscript.exe').length;
const icacls = (folder: string, ...args: string[]) =>
  execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [folder, ...args], {
    stdio: 'ignore',
    windowsHide: true,
  });

test(
  'one start of the checker answers for several folders and names the one it refuses',
  onWindows,
  async (t) => {
    const root = freshHelperStore(t);
    const folders = ['first', 'zweiter ä 中', 'third', 'fourth'].map((name) => join(root, name));
    for (const folder of folders) createOwnedFolder(folder);
    assert.equal(scripts((await counted(() => checkOwnedFolders(folders))).started), 1);
    for (const folder of folders) {
      icacls(folder, '/grant', '*S-1-1-0:(W)');
      const refused = await counted(() =>
        assert.throws(
          () => checkOwnedFolders(folders),
          (error) =>
            error instanceof HelperFailure &&
            error.record.cause.call === 'owner-check' &&
            error.record.cause.detail ===
              'not owned by the user alone, or writable by others: ' + folder,
          folder,
        ),
      );
      assert.equal(scripts(refused.started), 1);
      icacls(folder, '/remove:g', '*S-1-1-0');
      // Nothing is kept: the same question right after the cure is asked anew and passes.
      assert.equal(scripts((await counted(() => checkOwnedFolders(folders))).started), 1);
    }
  },
);

test(
  'a new work folder is checked with the folders above it at once and refused when one of them is open',
  onWindows,
  async (t) => {
    const home = freshHelperStore(t);
    rmdirSync(disposableFolder('temrax-merge', home));
    const { result: folder, started } = await counted(() => disposableFolder('temrax-merge', home));
    // An elevated process also sets the owner of its new folder, once those above it have passed.
    assert.deepEqual(
      started,
      started.includes('icacls.exe')
        ? ['cscript.exe', 'icacls.exe', 'cscript.exe']
        : ['cscript.exe'],
    );
    checkOwnedFolder(folder);
    rmdirSync(folder);
    const work = join(home, '.temrax', 'state', 'tmp');
    for (const open of [work, dirname(work)]) {
      icacls(open, '/grant', '*S-1-1-0:(W)');
      const refused = await counted(() =>
        assert.throws(
          () => disposableFolder('temrax-merge', home),
          (error) =>
            error instanceof HelperFailure &&
            error.record.cause.detail ===
              'not owned by the user alone, or writable by others: ' + open,
        ),
      );
      // Below an open folder no owner is set: another user may have put something else there.
      assert.deepEqual(refused.started, ['cscript.exe']);
      assert.deepEqual(readdirSync(work), []);
      icacls(open, '/remove:g', '*S-1-1-0');
    }
    rmdirSync(disposableFolder('temrax-merge', home));
    // A checker that ends without naming a folder is a failure and no refusal to cure.
    const begun: string[] = [];
    await injected(
      {
        execFileSync: (original, file, args, ...rest) => {
          begun.push(program(file, args));
          if (begun.at(-1) !== 'cscript.exe') return (original as Call)(file, args, ...rest);
          throw Object.assign(new Error('ended'), { status: 1, stdout: 'part', stderr: '' });
        },
      },
      () => assert.throws(() => disposableFolder('temrax-merge', home), HelperFailure),
    );
    assert.deepEqual(begun, ['cscript.exe']);
    assert.deepEqual(readdirSync(work), []);
  },
);

test(
  'a standing version is provisioned with one folder question; a changed or open one never is',
  onWindows,
  async (t) => {
    const store = freshHelperStore(t);
    const artifact = provisionCurrentHelper();
    const again = await counted(provisionCurrentHelper);
    assert.deepEqual(again.result, artifact);
    assert.deepEqual(again.started, ['cscript.exe']);
    const version = dirname(artifact.path);
    const refusedFor = (detail: string) => (error: unknown) =>
      error instanceof HelperFailure && error.record.cause.detail === detail;
    for (const open of [store, dirname(version), version]) {
      icacls(open, '/grant', '*S-1-1-0:(W)');
      assert.throws(
        provisionCurrentHelper,
        refusedFor('not owned by the user alone, or writable by others: ' + open),
      );
      icacls(open, '/remove:g', '*S-1-1-0');
    }
    const script = join(version, 'keeper.py');
    const bytes = readFileSync(script);
    writeFileSync(script, Buffer.concat([bytes, Buffer.from('#')]));
    assert.throws(provisionCurrentHelper, refusedFor('invalid-helper-artifact'));
    // Its digest record changed along with it: complete, but no version this release names.
    const record = join(version, 'sha256');
    writeFileSync(record, contentDigest(windowsBuilder, version));
    assert.throws(provisionCurrentHelper, refusedFor('artifact-unavailable'));
    writeFileSync(record, artifact.sha256);
    writeFileSync(script, bytes);
    assert.deepEqual(provisionCurrentHelper(), artifact);
  },
);

test('a version put back from its retired folder is checked anew', onWindows, async (t) => {
  freshHelperStore(t);
  const artifact = provisionCurrentHelper();
  const version = dirname(artifact.path);
  const retired = join(dirname(version), `retired-${artifact.key}-${randomUUID()}`);
  const refusedVersion = (error: unknown) =>
    error instanceof HelperFailure &&
    error.record.cause.detail === 'not owned by the user alone, or writable by others: ' + version;
  // Another installation takes the version away right after its folders have passed.
  const taken = (open: boolean) => {
    let isTaken = false;
    return injected(
      {
        execFileSync: (original, file, args, ...rest) => {
          const answer = (original as Call)(file, args, ...rest);
          if (!isTaken && program(file, args) === 'cscript.exe') {
            isTaken = true;
            renameSync(version, retired);
            if (open) icacls(retired, '/grant', '*S-1-1-0:(W)');
          }
          return answer;
        },
      },
      provisionCurrentHelper,
    );
  };
  assert.deepEqual(await taken(false), artifact);
  await assert.rejects(taken(true), refusedVersion);
  icacls(version, '/remove:g', '*S-1-1-0');
  // The folder at that name changes at the same moment: the first answer no longer holds.
  let isOpened = false;
  const opened = injected(
    {
      execFileSync: (original, file, args, ...rest) => {
        const answer = (original as Call)(file, args, ...rest);
        if (!isOpened && program(file, args) === 'cscript.exe') {
          isOpened = true;
          icacls(version, '/grant', '*S-1-1-0:(W)');
        }
        return answer;
      },
    },
    provisionCurrentHelper,
  );
  await assert.rejects(opened, refusedVersion);
  assert.equal(isOpened, true);
});

test(
  'a receipt that appears while the helper answers counts only beside the unchanged helper',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, command);
    await ended(ticket);
    while (seenRunning(ticket)) await delay(20);
    const receipt = join(slot, 'generation-1', 'receipt');
    const text = readFileSync(receipt);
    const script = join(dirname(provisionCurrentHelper().path), 'keeper.py');
    const bytes = readFileSync(script);
    const appearing = (change: () => void) => {
      rmSync(receipt);
      return injected(
        {
          spawnSync: (original, file, args, ...rest) => {
            const answer = (original as Call)(file, args, ...rest);
            if (program(file, args) === 'identity') {
              writeFileSync(receipt, text);
              change();
            }
            return answer;
          },
        },
        () => inspect(ticket),
      );
    };
    assert.equal((await appearing(() => {})).state, 'confirmed-end');
    const changed = await appearing(() => writeFileSync(script, Buffer.concat([bytes, bytes])));
    assert.deepEqual(changed, { state: 'unconfirmed', reason: 'artifact-unavailable' });
    writeFileSync(script, bytes);
    assert.equal(inspect(ticket).state, 'confirmed-end');
  },
);

test(
  'a failed question about a keeper that runs is no failure of its launch',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await injected(
      {
        spawn: (original, file, args, ...rest) => {
          const child = (original as Call)(file, args, ...rest) as ChildProcess;
          setImmediate(() => child.emit('error', Object.assign(new Error('kill EPERM'), {})));
          return child;
        },
      },
      () => start(slot, command),
    );
    await ended(ticket);
  },
);

const generations = (slot: string) =>
  readdirSync(slot).filter((name) => name.startsWith('generation-'));

test(
  'a start asks about folders at three moments and checks the helper before reservation and launch',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    await ended(await start(slot, command));
    const other = privateTestFolder('temrax-start-once-');
    t.after(() => rmSync(other, { recursive: true, force: true, maxRetries: 5 }));
    const { result, started } = await counted(() => start(other, command));
    assert.deepEqual(started, ['cscript.exe', 'cscript.exe', 'cscript.exe', 'file']);
    await ended(result);
  },
);

test(
  'a helper or folder changed before a start refuses it before any reservation, until it is cured',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    await ended(await start(slot, command));
    const version = dirname(provisionCurrentHelper().path);
    const variant = dirname(version);
    const script = join(version, 'keeper.py');
    const bytes = readFileSync(script);
    const added = join(version, 'sitecustomize.py');
    const fresh = privateTestFolder('temrax-start-once-');
    t.after(() => rmSync(fresh, { recursive: true, force: true, maxRetries: 5 }));
    const changes: [string, () => void, () => void][] = [
      [
        'a changed script',
        () => writeFileSync(script, Buffer.concat([bytes, Buffer.from('#')])),
        () => writeFileSync(script, bytes),
      ],
      ['an added file', () => writeFileSync(added, ''), () => rmSync(added)],
      ...[dirname(variant), variant, version, join(variant, 'refs'), fresh].map(
        (folder): [string, () => void, () => void] => [
          'a foreign writer of ' + folder,
          () => icacls(folder, '/grant', '*S-1-1-0:(W)'),
          () => icacls(folder, '/remove:g', '*S-1-1-0'),
        ],
      ),
    ];
    for (const [what, change, cure] of changes) {
      change();
      const { started } = await counted(() =>
        assert.rejects(start(fresh, command), HelperFailure, what),
      );
      assert.deepEqual(generations(fresh), [], what);
      assert.ok(!started.includes('file'), what);
      cure();
    }
    // With everything cured the same start runs, as the first job of the directory.
    const ticket = await start(fresh, command);
    assert.equal(ticket.generation, 1);
    await ended(ticket);
  },
);

test(
  'a version that changes while the first references folder is made reserves nothing',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const version = dirname(provisionCurrentHelper().path);
    const references = join(dirname(version), 'refs');
    assert.equal(existsSync(references), false);
    let isChanged = false;
    await injected(
      {
        execFileSync: (original, file, args, ...rest) => {
          const answer = (original as Call)(file, args, ...rest);
          if (!isChanged && existsSync(references)) {
            isChanged = true;
            icacls(version, '/grant', '*S-1-1-0:(W)');
          }
          return answer;
        },
      },
      () => assert.rejects(start(slot, command), HelperFailure),
    );
    assert.equal(isChanged, true);
    assert.deepEqual(generations(slot), []);
    icacls(version, '/remove:g', '*S-1-1-0');
    await ended(await start(slot, command));
  },
);

test(
  'a helper or folder changed between the reservation and the launch is never started',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    await ended(await start(slot, command));
    const version = dirname(provisionCurrentHelper().path);
    const script = join(version, 'keeper.py');
    const bytes = readFileSync(script);
    const changes: [string, () => void, () => void][] = [
      [
        'a changed script',
        () => writeFileSync(script, Buffer.concat([bytes, Buffer.from('#')])),
        () => writeFileSync(script, bytes),
      ],
      [
        'a foreign writer',
        () => icacls(version, '/grant', '*S-1-1-0:(W)'),
        () => icacls(version, '/remove:g', '*S-1-1-0'),
      ],
      ['nothing', () => {}, () => {}],
    ];
    for (const [what, change, cure] of changes) {
      const fresh = privateTestFolder('temrax-start-once-');
      t.after(() => rmSync(fresh, { recursive: true, force: true, maxRetries: 5 }));
      const host = {
        ...publishHost,
        rename(from: string, to: string) {
          publishHost.rename(from, to);
          change();
        },
      };
      const { result, started } = await counted(() =>
        start(fresh, command, randomUUID(), host).catch((error: unknown) => error),
      );
      cure();
      assert.deepEqual(generations(fresh), ['generation-1'], what);
      if (what === 'nothing') {
        await ended(result as Ticket);
        continue;
      }
      // The reservation stands, so the refusal is an unproven launch and names its ticket.
      assert.ok(result instanceof LaunchUnconfirmed, what);
      assert.ok(!started.includes('file'), what);
      assert.deepEqual(asked(started), [], what);
      assert.deepEqual(inspect(result.cause as Ticket), {
        state: 'unconfirmed',
        reason: 'starting',
      });
    }
  },
);

test(
  'a refusing helper store is named before an unproven earlier job in the directory',
  onWindows,
  async (t) => {
    const { slot, command } = world(t);
    const ticket = await start(slot, command);
    await ended(ticket);
    rmSync(join(slot, 'generation-1', 'receipt'));
    rmSync(join(slot, 'generation-1', 'request'));
    await assert.rejects(start(slot, command), /^Error: occupied$/u);
    const version = dirname(provisionCurrentHelper().path);
    icacls(version, '/grant', '*S-1-1-0:(W)');
    await assert.rejects(start(slot, command), HelperFailure);
    icacls(version, '/remove:g', '*S-1-1-0');
    assert.deepEqual(generations(slot), ['generation-1']);
  },
);

test('a launch is looked at after 5 and 10 ms and then every 25 ms', onWindows, async (t) => {
  const { slot, command } = world(t);
  await ended(await start(slot, command));
  const pauses: unknown[] = [];
  const original = timers.setTimeout;
  const mock = t.mock.method(timers, 'setTimeout', ((ms: number, ...rest: []) => {
    pauses.push(ms);
    return original(ms, ...rest);
  }) as typeof original);
  syncBuiltinESMExports();
  let ticket: Ticket;
  try {
    ticket = await start(slot, command);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await ended(ticket);
  // A keeper needs an interpreter first, so no launch is confirmed within the first pauses.
  assert.deepEqual(pauses.slice(0, 2), [5, 10]);
  assert.ok(pauses.length > 2);
  assert.deepEqual([...new Set(pauses.slice(2))], [25]);
});
