// Product component checks. Use ps and the separately compiled observer as the
// oracle. The platform qualification with installed release packages is separate.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as Host from '../../packages/supervisor/src/host.ts';
import { info, system, until } from './facts.ts';
import { fixture, observe } from './process-table.ts';

export async function checkJobs(dir: string, helper: string, host: typeof Host) {
  const { hostSupervisor: jobs } = host;
  const source = (file: string) => pathToFileURL(join(dir, 'supervisor/src', file)).href;
  const execution: typeof import('../../packages/supervisor/src/execution.ts') = await import(
    source('execution.ts')
  );
  const streaming = execution.nativeExecution(join(dir, 'stream & output'));
  const result = await streaming({
    executable: process.execPath,
    cwd: dir,
    args: [
      '-e',
      "process.stdout.write(require('fs').readFileSync(0));process.stderr.write(process.env.PROOF+process.argv[1]);process.exitCode=27",
      '!',
    ],
    input: 'stream input\n',
    env: { PROOF: 'private-value' },
  });
  assert.equal(result.terminal?.state, 'confirmed-end');
  assert.equal(result.code, 27);
  assert.equal(result.stdout, 'stream input\n');
  assert.equal(result.stderr, 'private-value!');
  assert.ok(result.ticket);
  assert.equal(host.jobArtifact(result.ticket)?.path, host.exerciseHelper().executable);

  // An unrepresentable plist path fails after reservation. No job may run.
  const invalid = join(dir, 'invalid-\u0001');
  await assert.rejects(
    jobs.start(invalid, {
      executable: process.execPath,
      cwd: dir,
      args: [fixture, dir, randomUUID(), 'marker'],
    }),
    host.LaunchUnconfirmed,
  );
  const sealed = jobs.recover(invalid);
  assert.ok(sealed);
  assert.equal(jobs.inspect(sealed).state, 'launch-failed');
  assert.ok(!existsSync(join(dir, 'replacement-runs')));
  // After binding, the same exclusive seal must lose to the original keeper.
  const state: typeof import('../../packages/supervisor/src/posix/state.ts') = await import(
    source('posix/state.ts')
  );
  for (const loss of [false, true]) {
    const folder = join(dir, loss ? 'loss' : 'stop');
    mkdirSync(folder);
    const slot = join(folder, 'job');
    const request = randomUUID();
    const run = randomUUID();
    const command = {
      executable: process.execPath,
      cwd: folder,
      args: [fixture, folder, run, 'daemon-root'],
      timeoutMs: 60000,
    };
    const replacement = { ...command, args: [fixture, folder, run, 'marker'] };
    const signal = (name: string) => writeFileSync(join(folder, name), '');
    const ticket = await jobs.start(slot, command, request);
    const generation = join(ticket.slot, 'generation-' + ticket.generation);
    const read = (name: string) => readFileSync(join(generation, name), 'utf8');
    try {
      await until(() => observe(run).size === 3, 'incomplete job');
      assert.ok(!read('service.plist').includes(run));
      const keeper = Number(read('keeper').split('\n')[1]);
      const kernel = info(helper, keeper);
      const coalition = kernel.coalition![0];
      assert.notEqual(coalition, info(helper, process.pid).coalition![0]);
      assert.equal(read('coalition').split('\n')[2], String(coalition));
      assert.equal(read('keeper').split(':').at(-1), String(kernel.uniqueid));
      state.seal(generation, ticket.token);
      assert.equal(jobs.inspect(ticket).state, 'running');
      assert.deepEqual(await jobs.start(slot, command, request), ticket);
      await assert.rejects(jobs.start(slot, replacement, request), /request-conflict/);
      signal('orphanize');
      signal('root-exit');
      await until(
        () => observe(run).size === 1 && observe(run).has('daemon'),
        'detached descendant missing',
      );
      const daemon = observe(run).get('daemon')!;
      assert.equal(info(helper, daemon.pid).coalition![0], coalition);
      // Inspect the original ticket in a fresh process with no in-memory state.
      const fresh = system(process.execPath, [
        '--input-type=module',
        '-e',
        'const {hostSupervisor:s}=await import(' +
          JSON.stringify(source('host.ts')) +
          ');const t=s.recover(process.argv[1]);console.log(JSON.stringify([t,s.inspect(t).state]))',
        slot,
      ]);
      assert.equal(fresh.status, 0, fresh.stderr);
      assert.deepEqual(JSON.parse(fresh.stdout), [ticket, 'running']);
      await assert.rejects(jobs.start(slot, replacement), /occupied/);
      assert.ok(!existsSync(join(folder, 'replacement-runs')));
      if (loss) {
        // Signal only this fixture's original keeper.
        assert.equal(info(helper, keeper).uniqueid, kernel.uniqueid);
        process.kill(keeper, 'SIGKILL');
        await until(
          () => jobs.inspect(ticket).state === 'unconfirmed',
          'keeper loss was not observed',
        );
        assert.ok(observe(run).has('daemon'));
        await assert.rejects(jobs.start(slot, replacement), /occupied/);
        const binding = read('coalition');
        const file = join(generation, 'coalition');
        writeFileSync(file, binding.replace(/[0-9]+$/, '18446744073709551615'));
        assert.equal(jobs.inspect(ticket).state, 'unconfirmed');
        await assert.rejects(jobs.start(slot, replacement), /occupied/);
        writeFileSync(file, binding);
        const forged = join(generation, 'receipt');
        writeFileSync(forged, read('root') + '\n0\ncomplete\n0', { flag: 'wx' });
        assert.equal(jobs.inspect(ticket).state, 'unconfirmed');
        await assert.rejects(jobs.start(slot, replacement), /occupied/);
        unlinkSync(forged);
        assert.ok(observe(run).has('daemon'));
        signal('stop');
      } else {
        assert.equal(jobs.cancel(ticket).state === 'running', false);
      }
      const expected = loss ? 'crash-cleanup' : 'confirmed-end';
      await until(() => jobs.inspect(ticket).state === expected, 'missing ' + expected);
      assert.equal(observe(run).size, 0, 'terminal state while a descendant lives');
      await until(
        () =>
          system('/bin/launchctl', [
            'print',
            'gui/' + process.getuid!() + '/org.temrax.job.' + ticket.token,
          ]).status !== 0,
        'service still registered',
      );
      // Neither a contradictory error nor a damaged binding permits replacement.
      const error = join(generation, 'read-error');
      writeFileSync(error, ticket.token, { flag: 'wx' });
      assert.equal(jobs.inspect(ticket).state, 'unconfirmed');
      await assert.rejects(jobs.start(slot, replacement), /occupied/);
      unlinkSync(error);
      const bound = read('coalition');
      writeFileSync(join(generation, 'coalition'), bound + '\n');
      assert.equal(jobs.inspect(ticket).state, 'unconfirmed');
      await assert.rejects(jobs.start(slot, replacement), /occupied/);
      writeFileSync(join(generation, 'coalition'), bound);
      assert.equal(jobs.inspect(ticket).state, expected);
      const nextId = randomUUID();
      const next = await jobs.start(slot, replacement, nextId);
      assert.equal(next.generation, ticket.generation + 1);
      assert.deepEqual(await jobs.start(slot, replacement, nextId), next);
      await until(() => jobs.inspect(next).state === 'confirmed-end', 'replacement did not finish');
      assert.equal(readFileSync(join(folder, 'replacement-runs'), 'utf8'), 'started\n');
    } finally {
      signal('stop');
      jobs.cancel(ticket);
    }
  }
}
