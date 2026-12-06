// Injected helper failures through the real supervisor, per class and both sides of the release
// rule (claim 9): a job proven not started leaves its job directory free for the next job; a job
// that may have started stays an unconfirmed end and blocks it. Paths are the test's own.
import { freshHelperStore, testHelperStore } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeExecution, UnconfirmedEnd } from '../src/execution.ts';
import { HelperFailure, recordFirstCause } from '../src/helper.ts';
import { terminalStates } from '../src/host.ts';
import * as windows from '../src/windows/index.ts';
import * as posix from '../src/posix/index.ts';
import { keeperArguments, prepare } from '../src/windows/provision.ts';
import { blockRecord, injected, refusal, refusedSync } from './support/inject.ts';
import { helperOptions } from './support/host-guard.ts';

const onWindows = { skip: process.platform !== 'win32' };
const onLinux = { skip: process.platform !== 'linux' };
const supervisor = process.platform === 'win32' ? windows : posix;

// A job directory only the user may write, as the Windows supervisor requires for its helper.
function jobDirectory(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-helper-injected-'));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot!, 'System32');
    const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
      execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
      }),
    )![1]!;
    execFileSync(
      join(system, 'icacls.exe'),
      [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
      { stdio: 'ignore' },
    );
  }
  return folder;
}
const job = (cwd: string) => ({
  executable: process.execPath,
  cwd,
  args: ['-e', 'process.stdout.write("ran")'],
  env: {},
  input: '',
});
const wevtutil = (file: string) => file.toLowerCase().endsWith('\\wevtutil.exe');
type Call = (file: string, args: readonly string[], ...rest: unknown[]) => unknown;
// The keeper's verb, after the interpreter's options and the script (`-I -S -B keeper.py <verb>`).
const verb = (args: unknown) => (args as string[])[keeperArguments('', []).length];

// The next job in the same job directory runs to a confirmed end: the directory is free.
async function nextJobRuns(folder: string) {
  const result = await nativeExecution(folder)(job(folder));
  assert.equal(result.confirmedEnd, true);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'ran');
}
// The next job is refused while the earlier one may still run.
async function nextJobBlocked(folder: string) {
  await assert.rejects(nativeExecution(folder)(job(folder)), UnconfirmedEnd);
}

test(
  'Windows: a helper refused before any reservation is policy_blocked only with its record',
  helperOptions(onWindows),
  async (t) => {
    const folder = jobDirectory(t);
    const keeper = prepare(folder);
    const flat = createHash('sha256').update(readFileSync(keeper)).digest('hex').toUpperCase();
    for (const [log, outcome, evidence] of [
      [() => blockRecord(keeper, flat, new Date().toISOString()), 'policy_blocked', 'recorded'],
      [() => '', 'helper_start_failed', 'no_record'],
    ] as const) {
      await assert.rejects(
        injected(
          {
            spawnSync: (original, file, args, ...rest) =>
              file === keeper && verb(args) === 'birth'
                ? refusedSync(file)
                : (original as Call)(file, args as string[], ...rest),
            execFileSync: (original, file, ...rest) =>
              wevtutil(file) ? log() : (original as Call)(file, ...(rest as [string[]])),
          },
          () => nativeExecution(folder)(job(folder)),
        ),
        (error) => {
          assert.ok(error instanceof HelperFailure);
          assert.equal(error.record.outcome, outcome);
          assert.equal(error.record.evidence, evidence);
          assert.deepEqual(error.record.cause, {
            call: 'birth',
            executable: keeper,
            code: 'UNKNOWN',
            errno: -4094,
            status: null,
            signal: null,
            detail: null,
          });
          return true;
        },
      );
      // Nothing was reserved.
      assert.equal(windows.recover(folder), undefined);
    }
    await nextJobRuns(folder);
  },
);

test(
  'Windows: a refused keeper whose reservation is retired releases the job directory',
  helperOptions(onWindows),
  async (t) => {
    const folder = jobDirectory(t);
    const keeper = prepare(folder);
    await assert.rejects(
      injected(
        {
          spawn: (original, file, args, ...rest) => {
            if (file === keeper && verb(args) === 'stream') throw refusal(file);
            return (original as Call)(file, args as string[], ...rest);
          },
          execFileSync: (original, file, ...rest) =>
            wevtutil(file) ? '' : (original as Call)(file, ...(rest as [string[]])),
        },
        () => nativeExecution(folder)(job(folder)),
      ),
      (error) => {
        assert.ok(error instanceof HelperFailure);
        assert.equal(error.record.outcome, 'helper_start_failed');
        assert.equal(error.record.cause.call, 'stream');
        assert.equal(error.record.cause.code, 'UNKNOWN');
        return true;
      },
    );
    assert.equal(windows.inspect(windows.recover(folder)!).state, 'launch-failed');
    await nextJobRuns(folder);
  },
);

test(
  'Windows: a refused keeper whose reservation cannot be retired stays unconfirmed and blocks',
  helperOptions(onWindows),
  async (t) => {
    const folder = jobDirectory(t);
    const keeper = prepare(folder);
    await assert.rejects(
      injected(
        {
          spawn: (original, file, args, ...rest) => {
            if (file === keeper && verb(args) === 'stream') throw refusal(file);
            return (original as Call)(file, args as string[], ...rest);
          },
          spawnSync: (original, file, args, ...rest) =>
            file === keeper && ['seal', 'identity'].includes(verb(args)!)
              ? refusedSync(file)
              : (original as Call)(file, args as string[], ...rest),
          execFileSync: (original, file, ...rest) =>
            wevtutil(file) ? '' : (original as Call)(file, ...(rest as [string[]])),
        },
        () => nativeExecution(folder)(job(folder)),
      ),
      (error) => {
        assert.ok(error instanceof UnconfirmedEnd);
        assert.equal(error.helper?.outcome, 'helper_start_failed');
        assert.equal(error.helper?.cause.executable, keeper);
        // The launch's own failure is the first cause; the later seal and identity failures
        // never replace it.
        assert.equal(error.helper!.cause.call, 'stream');
        return true;
      },
    );
    const state = windows.inspect(windows.recover(folder)!);
    assert.ok(!['confirmed-end', 'launch-failed', 'crash-cleanup'].includes(state.state));
    // A later inspection, with the helper answering again, reads the first cause from the record.
    assert.equal('helper' in state ? state.helper?.cause.call : undefined, 'stream');
    await nextJobBlocked(folder);
  },
);

test(
  'Windows: a running job keeps its recorded cause in a refused start and a failed cancellation marker',
  helperOptions(onWindows),
  async (t) => {
    const folder = jobDirectory(t);
    const sleeper = {
      executable: process.execPath,
      cwd: folder,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
    };
    const ticket = await windows.start(folder, sleeper);
    const markerFails = <T>(body: () => T): T => {
      const original = fs.mkdirSync;
      fs.mkdirSync = ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
        if (String(path).includes('cancel-'))
          throw Object.assign(new Error('fixture: access denied'), { code: 'EACCES' });
        return original(path, options);
      }) as typeof original;
      syncBuiltinESMExports();
      try {
        return body();
      } finally {
        fs.mkdirSync = original;
        syncBuiltinESMExports();
      }
    };
    try {
      // Twins first, while the job has no recorded cause: the refusal names none, and a marker
      // that cannot be written is an error of its own.
      await assert.rejects(windows.start(folder, sleeper), (error) => {
        assert.equal((error as Error).message, 'occupied');
        assert.equal((error as { helper: unknown }).helper, null);
        return true;
      });
      assert.throws(() => markerFails(() => windows.cancel(ticket)), /fixture: access denied/u);
      // The job's first helper failure, recorded once in its generation folder.
      const kept = new HelperFailure({
        outcome: 'helper_start_failed',
        cause: {
          call: 'identity',
          executable: 'fixture-helper.exe',
          code: 'UNKNOWN',
          errno: -4094,
          status: null,
          signal: null,
          detail: null,
        },
        evidence: 'no_record',
        policy: null,
      }).record;
      recordFirstCause(join(folder, `generation-${ticket.generation}`), kept);
      const running = windows.inspect(ticket);
      assert.equal(running.state, 'running');
      assert.deepEqual('helper' in running && running.helper, kept);
      await assert.rejects(windows.start(folder, sleeper), (error) => {
        assert.equal((error as Error).message, 'occupied');
        assert.deepEqual((error as { helper: unknown }).helper, kept);
        return true;
      });
      const answered = markerFails(() => windows.cancel(ticket));
      assert.equal(answered.state, 'running');
      assert.deepEqual('helper' in answered && answered.helper, kept);
    } finally {
      windows.cancel(ticket);
      const until = Date.now() + 20000;
      while (Date.now() < until && !terminalStates.includes(windows.inspect(ticket).state))
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(terminalStates.includes(windows.inspect(ticket).state));
  },
);

test(
  'Linux: a keeper build that cannot start is helper_start_failed and reserves nothing',
  helperOptions(onLinux),
  async (t) => {
    const folder = jobDirectory(t);
    // A store of the test's own: the failed build is recorded there, not in the file's store.
    freshHelperStore(t);
    const refused = {
      record: {
        outcome: 'helper_start_failed',
        cause: {
          call: 'compile',
          executable: 'cc',
          code: 'ENOENT',
          errno: -2,
          status: null,
          signal: null,
          detail: null,
        },
        evidence: 'not_offered',
        policy: null,
      },
    };
    await assert.rejects(
      injected(
        {
          spawnSync: (original, file, args, ...rest) =>
            file === 'cc' && (args as string[])[0] !== '-v'
              ? refusedSync('cc', 'ENOENT', -2)
              : (original as Call)(file, args as string[], ...rest),
        },
        () => nativeExecution(folder)(job(folder)),
      ),
      (error) => {
        assert.ok(error instanceof HelperFailure);
        assert.deepEqual(error.record, refused.record);
        return true;
      },
    );
    assert.equal(posix.recover(folder), undefined);
    // Not rebuilt behind the caller's back: the recorded failure answers the next start, which
    // reserves nothing either.
    await assert.rejects(nativeExecution(folder)(job(folder)), (error) => {
      assert.ok(error instanceof HelperFailure);
      assert.deepEqual(error.record, refused.record);
      return true;
    });
    assert.equal(posix.recover(folder), undefined);
    // With a store that holds a working version the job directory is free.
    process.env.TEMRAX_HELPER_STORE = testHelperStore;
    await nextJobRuns(folder);
  },
);

test(
  'Linux: a keeper that never started is sealed and releases the job directory',
  helperOptions(onLinux),
  async (t) => {
    const folder = jobDirectory(t);
    await assert.rejects(
      injected(
        {
          spawn: (original, file, args, ...rest) =>
            (original as Call)(join(folder, 'no-such-keeper'), args as string[], ...rest),
        },
        () => nativeExecution(folder)(job(folder)),
      ),
      (error) => {
        assert.ok(error instanceof HelperFailure);
        assert.equal(error.record.outcome, 'helper_start_failed');
        assert.equal(error.record.cause.call, 'keeper');
        assert.equal(error.record.cause.code, 'ENOENT');
        assert.equal(error.record.evidence, 'not_offered');
        return true;
      },
    );
    assert.equal(posix.inspect(posix.recover(folder)!).state, 'launch-failed');
    await nextJobRuns(folder);
  },
);

test(
  'Linux: a keeper that never started and a seal that fails stay unconfirmed, never waited out',
  helperOptions(onLinux),
  async (t) => {
    const folder = jobDirectory(t);
    const original = fs.linkSync;
    // The seal's exclusive link fails as it would right after the process table ran out of files.
    fs.linkSync = ((from: string, to: string) => {
      if (String(to).endsWith('/keeper'))
        throw Object.assign(new Error('fixture EMFILE'), { code: 'EMFILE', errno: -24 });
      return original(from, to);
    }) as typeof original;
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        injected(
          {
            spawn: (original, _file, args, ...rest) =>
              (original as Call)(join(folder, 'no-such-keeper'), args as string[], ...rest),
          },
          () => nativeExecution(folder)(job(folder)),
        ),
        (error) => {
          assert.ok(error instanceof UnconfirmedEnd);
          assert.equal(error.helper?.cause.call, 'keeper');
          assert.equal(error.helper?.cause.code, 'ENOENT');
          return true;
        },
      );
    } finally {
      fs.linkSync = original;
      syncBuiltinESMExports();
    }
    await nextJobBlocked(folder);
  },
);

// A stand-in keeper that binds itself as the real one does and dies before any root.
const BIND_AND_DIE = [
  "const fs = require('node:fs');",
  'const [folder, token] = process.argv.slice(1);',
  "const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();",
  "const stat = fs.readFileSync('/proc/self/stat', 'utf8');",
  "const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];",
  "fs.writeFileSync(folder + '/keeper', [token, process.pid, boot + ':' + start].join('\\n'), { flag: 'wx' });",
  "process.stderr.write('fixture keeper diagnostic\\n', () => process.exit(2));",
].join(' ');

test(
  'Linux: a keeper that bound itself and failed stays unconfirmed and blocks',
  helperOptions(onLinux),
  async (t) => {
    const folder = jobDirectory(t);
    await assert.rejects(
      injected(
        {
          spawn: (original, _file, args, ...rest) =>
            (original as Call)(
              process.execPath,
              ['-e', BIND_AND_DIE, ...(args as string[])],
              ...rest,
            ),
        },
        () => nativeExecution(folder)(job(folder)),
      ),
      (error) => {
        assert.ok(error instanceof UnconfirmedEnd);
        assert.equal(error.helper?.outcome, 'helper_start_failed');
        assert.equal(error.helper?.cause.call, 'keeper');
        assert.equal(error.helper?.cause.status, 2);
        // The helper's own diagnostic before the launch was confirmed is part of the cause.
        assert.equal(error.helper?.cause.detail, 'fixture keeper diagnostic');
        return true;
      },
    );
    const state = supervisor.inspect(supervisor.recover(folder)!);
    assert.equal(state.state, 'unconfirmed');
    // The keeper's failure is the job's recorded first cause.
    assert.equal(state.state === 'unconfirmed' && state.helper?.cause.status, 2);
    await nextJobBlocked(folder);
  },
);
