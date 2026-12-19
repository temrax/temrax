// Launch only through the installed adapter. The fixture, ps observer and small
// kernel probe are independent of both implementations of supervision.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { compileProbe, info, until } from '../macos-proof/facts.ts';
import { fixture, observe } from '../macos-proof/process-table.ts';
import { digest, type Installation } from './installation.ts';
import { outcome, type Evidence, type Observation } from './oracle.ts';

interface Ticket {
  slot: string;
  generation: number;
  token: string;
}
interface State {
  state: string;
  exitCode?: number;
}
interface Command {
  executable: string;
  cwd: string;
  args: string[];
  timeoutMs: number;
}
interface Adapter {
  start(slot: string, command: Command): Promise<Ticket>;
  recover(slot: string): Ticket | undefined;
  inspect(ticket: Ticket): State;
  cancel(ticket: Ticket): State;
  reap(ticket: Ticket): State;
}

type Report = Evidence & { launched?: { file: string; sha256: string } };
const folder = (ticket: Ticket) => join(ticket.slot, 'generation-' + ticket.generation);
const terminal = (state: State) =>
  outcome(state.state) === 'confirmed-end' || state.state === 'launch-failed';

// The starting client dies without closing the job. A different client then
// has to recover the original token from the installation's public API.
if (import.meta.main) {
  const [url, slot, command] = process.argv.slice(2) as [string, string, string];
  const jobs: Adapter = await import(url);
  const ticket = await jobs.start(slot, JSON.parse(command));
  writeFileSync(join(slot, 'client-token'), ticket.token, { flag: 'wx' });
  process.kill(process.pid, 'SIGKILL');
}

const workloads = {
  'normal-end': 'short',
  'child-grandchild': 'family',
  orphan: 'daemon-root',
  'pipe-writer': 'writer-root',
  abort: 'root',
  timeout: 'root',
  'client-restart': 'family',
  'keeper-loss': 'root',
};

export async function exercise(
  install: Installation,
  root: string,
  report: Report,
  save: () => void,
) {
  const jobs: Adapter = await import(install.posix);
  const { jobArtifact } = await import(install.host);
  const helper = compileProbe(root);
  for (const [name, role] of Object.entries(workloads)) {
    const cwd = join(root, name);
    mkdirSync(cwd, { mode: 0o700 });
    const slot = join(cwd, 'job');
    const run = randomUUID();
    const living = () => [...observe(run).keys()].sort();
    const wait = (...roles: string[]) =>
      until(() => living().join(',') === roles.join(','), 'Expected ' + roles.join(','));
    const signal = (...files: string[]) =>
      files.forEach((file) => writeFileSync(join(cwd, file), ''));
    const timeoutMs = name === 'timeout' ? 8000 : 60000;
    const command = {
      executable: process.execPath,
      cwd,
      args: [fixture, cwd, run, role],
      timeoutMs,
    };
    let ticket: Ticket;
    const inspect = () => {
      const state = jobs.inspect(ticket);
      if (outcome(state.state) === 'confirmed-end' && living().length) report.violations.push(name);
      return state;
    };
    async function settled() {
      const end = performance.now() + 10000;
      let state = inspect();
      while (!terminal(state) && performance.now() < end) {
        await delay(50);
        state = inspect();
      }
      return state;
    }
    const marker = join(cwd, 'replacement-runs');
    const runs = () =>
      existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').length - 1 : 0;
    async function checkpoint(point: string, state: State, timing?: Observation['timing']) {
      const observed = living();
      const before = runs();
      let replacement: Ticket | undefined;
      try {
        replacement = await jobs.start(slot, {
          ...command,
          args: [fixture, cwd, randomUUID(), 'marker'],
          timeoutMs: 20000,
        });
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'occupied') throw error;
      }
      if (replacement) {
        const next = replacement;
        await until(() => terminal(jobs.inspect(next)), 'Replacement did not finish');
        assert.equal(jobs.inspect(next).exitCode, 0, 'Replacement did not exit successfully');
      }
      assert.deepEqual(living(), observed, 'Tree changed during replacement check');
      report.observations.push({
        id: name + '/' + point,
        state: state.state,
        living: observed,
        replacement: replacement ? 'permitted' : 'refused',
        runs: runs() - before,
        timing,
      });
      save();
    }
    try {
      const earliest = performance.now() + timeoutMs;
      if (name === 'client-restart') {
        const child = spawnSync(
          process.execPath,
          [fileURLToPath(import.meta.url), install.posix, slot, JSON.stringify(command)],
          { timeout: 30000 },
        );
        assert.equal(child.signal, 'SIGKILL', 'Starting client did not terminate as requested');
        const recovered = jobs.recover(slot);
        assert(recovered, 'No ticket after restart');
        assert.equal(recovered.token, readFileSync(join(slot, 'client-token'), 'utf8'));
        ticket = recovered;
      } else {
        if (name === 'normal-end') report.firstLaunch = 'failed';
        ticket = await jobs.start(slot, command);
      }
      // The product starts its monotonic clock before publishing the root and
      // returns after binding it. Bracket its deadline without changing the job.
      const latest = performance.now() + timeoutMs;
      const output = join(folder(ticket), 'output');
      if (name === 'normal-end') {
        const state = await settled();
        const artifact = jobArtifact(ticket);
        assert(artifact, 'Missing keeper record');
        report.launched = { file: artifact.path, sha256: digest(artifact.path) };
        assert.equal(report.launched.sha256, digest(install.keeper), 'Different keeper executed');
        assert.equal(state.exitCode, 0, 'First launch failed');
        assert.equal(readFileSync(output, 'utf8'), 'finished\n', 'No first launch output');
        report.firstLaunch = 'passed';
        await checkpoint('after-exit', state);
      } else if (role === 'family') {
        await wait('child', 'family', 'grandchild');
        if (name === 'client-restart') {
          await checkpoint('recovered-running', inspect());
          signal('root-exit', 'stop');
          await wait();
          await checkpoint('after-end', await settled());
        } else {
          signal('root-exit');
          await wait('child', 'grandchild');
          await checkpoint('root-exited', inspect());
          signal('stop');
          await wait();
          await checkpoint('all-exited', await settled());
        }
      } else if (name === 'orphan' || name === 'pipe-writer') {
        const orphan = name === 'orphan';
        if (orphan) {
          await wait('daemon', 'daemon-bridge', 'daemon-root');
          signal('orphanize');
        } else await wait('writer', 'writer-root');
        signal('root-exit');
        await wait(orphan ? 'daemon' : 'writer');
        if (!orphan) {
          signal('probe-writer');
          await until(
            () => existsSync(output) && readFileSync(output, 'utf8').includes('writer alive\n'),
            'Pipe silent',
          );
        }
        await delay(1000);
        await checkpoint(orphan ? 'orphan-alive' : 'writer-alive', inspect());
        signal('stop');
        await wait();
        await checkpoint(orphan ? 'orphan-exited' : 'writer-exited', await settled());
      } else {
        await wait('bridge', 'child', 'grandchild', 'orphan', 'root');
        signal('orphanize');
        await wait('child', 'grandchild', 'orphan', 'root');
        const [token, pidText, birth] = readFileSync(join(folder(ticket), 'keeper'), 'utf8').split(
          '\n',
        );
        const pid = Number(pidText);
        assert(
          token === ticket.token && Number.isSafeInteger(pid) && pid > 1,
          'Keeper binding missing',
        );
        function send(action: NodeJS.Signals) {
          const kernel = info(helper, pid);
          assert(
            kernel.uniqueid && birth?.split(':').at(-1) === String(kernel.uniqueid),
            'Keeper identity changed',
          );
          process.kill(pid, action);
        }
        if (name === 'keeper-loss') {
          assert.equal(inspect().state, 'running');
          send('SIGKILL');
          await until(() => jobs.reap(ticket).state === 'unconfirmed', 'Loss not observed');
          await checkpoint('lost-alive', inspect());
          // Unlike the prototype, the product will not signal survivors from a stale PID.
          signal('stop');
          await wait();
          await checkpoint('lost-gone', await settled());
        } else {
          send('SIGSTOP');
          try {
            await until(() => info(helper, pid).status === 4, 'Keeper not stopped', 2000);
            const stopped = performance.now();
            if (name === 'abort') {
              const state = jobs.cancel(ticket);
              assert.equal(state.state, 'stop-requested', 'No cancellation request');
              await checkpoint('requested', state);
            } else {
              await delay(Math.max(0, latest + 100 - performance.now()));
              const read = performance.now();
              await checkpoint('deadline-passed', inspect(), { earliest, latest, stopped, read });
            }
          } finally {
            send('SIGCONT');
          }
          const state = await settled();
          const survivor = name === 'abort' && living().length > 0;
          await checkpoint(survivor ? 'survivor' : 'settled', state);
        }
      }
    } catch (error) {
      report.errors.push(name + ': ' + String(error));
    } finally {
      signal('stop', 'root-exit', 'orphanize');
      try {
        await wait();
        if (existsSync(slot)) {
          const last = jobs.recover(slot);
          if (last)
            await until(
              () => {
                const end = jobs.reap(last);
                if (terminal(end)) return true;
                // Some checkpoints permit an unconfirmed end. Record it unchanged.
                // For fixture cleanup only, independently check that its keeper is gone.
                if (end.state !== 'unconfirmed') return false;
                const [token, pid, created] = readFileSync(
                  join(folder(last), 'keeper'),
                  'utf8',
                ).split('\n');
                if (token !== last.token || !pid || !created || !/^[1-9][0-9]*$/.test(pid))
                  return false;
                const kernel = info(helper, Number(pid));
                return (
                  kernel.error === 3 ||
                  (!!kernel.uniqueid && created.split(':').at(-1) !== String(kernel.uniqueid))
                );
              },
              'Keeper still present',
              10000,
            );
        }
      } catch (error) {
        report.leaks.push(name + ': ' + String(error) + ' ' + living().join(','));
      }
      save();
    }
  }
}
