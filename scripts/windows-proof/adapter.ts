import { checkEarlyCancel, checkState } from './state-evidence.ts';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { cancel, inspect, recover, start } from '../../packages/supervisor/src/windows/index.ts';
import type { Command, Ticket } from '../../packages/supervisor/src/windows/index.ts';
import { readArtifactRecord } from '../../packages/supervisor/src/artifact.ts';
import { provision } from '../../packages/supervisor/src/windows/provision.ts';
import { fixture, observe, sameProcess, systemTool } from './process-table.ts';

const exec = promisify(execFile);
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-job-proof-'));
const run = randomUUID();
const slot = join(scratch, 'slot');
// The proof's own helper store: the supervisor provisions its helper there, not in the user's.
const helpers = join(scratch, 'helpers');
process.env.TEMRAX_HELPER_STORE = helpers;
const client = fileURLToPath(new URL('./adapter-client.ts', import.meta.url));
const command = (args: readonly string[]): Command => ({
  executable: process.execPath,
  args,
  cwd: scratch,
});
const short = command(['-e', 'process.stdout.write("finished")']);
const replacementMarker = join(scratch, 'replacement-runs');
const replacement = command([
  '-e',
  "require('node:fs').appendFileSync(process.argv[1], 'started\\n')",
  replacementMarker,
]);
const signal = (name: string) => writeFileSync(join(scratch, name), '');
const folder = (t: Ticket) => join(t.slot, 'generation-' + t.generation);
const cases: string[] = [];
const tickets: Ticket[] = [];

async function until(check: () => boolean, message: string, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(55);
  }
}
function protect() {
  const output = execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
  });
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(output)?.[1];
  assert(sid);
  execFileSync(systemTool('icacls.exe'), [scratch, '/setowner', '*' + sid]);
  execFileSync(systemTool('icacls.exe'), [
    scratch,
    '/inheritance:r',
    '/grant:r',
    '*' + sid + ':(OI)(CI)F',
  ]);
  mkdirSync(slot);
  execFileSync(systemTool('icacls.exe'), [slot, '/setowner', '*' + sid]);
  mkdirSync(helpers);
  execFileSync(systemTool('icacls.exe'), [helpers, '/setowner', '*' + sid]);
}
async function direct(spec: Command) {
  const ticket = await start(slot, spec);
  tickets.push(ticket);
  return ticket;
}
async function completed(t: Ticket) {
  await until(() => inspect(t).state === 'confirmed-end', 'Missing terminal receipt');
}
async function blocked() {
  await assert.rejects(start(slot, replacement), /occupied/);
  assert.equal(existsSync(replacementMarker), false);
}
async function proof() {
  protect();
  const evidence = join(scratch, 'evidence');
  mkdirSync(evidence);
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
    execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }),
  )![1]!;
  execFileSync(systemTool('icacls.exe'), [evidence, '/setowner', '*' + sid]);
  checkEarlyCancel(slot, replacement);
  assert.equal(existsSync(replacementMarker), false);
  await checkState(evidence, scratch, replacement);
  assert.equal(existsSync(replacementMarker), false);
  cases.push(
    'Pre-intent death, post-intent witness loss, incomplete and stale receipts, and output failure passed their controls.',
  );
  const compiler = join(
    process.env.SystemRoot!,
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  const group = join(scratch, 'GroupWitness.exe');
  execFileSync(
    compiler,
    ['/nologo', '/out:' + group, fileURLToPath(new URL('./GroupWitness.cs', import.meta.url))],
    { cwd: scratch, env: { ...process.env, TEMP: scratch, TMP: scratch }, windowsHide: true },
  );
  const groupTicket = await direct({ executable: group, args: ['contained'], cwd: scratch });
  await until(
    () => ['member.ready', 'leader.ready'].every((f) => existsSync(join(scratch, f))),
    'Console receivers missing',
  );
  const identity = inspect(groupTicket);
  assert(identity.state === 'running' && identity.root);
  // The detached sender has its own group and attaches to the receivers' console.
  const sender = spawn(group, ['sender', String(identity.root!.pid)], {
    cwd: scratch,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  const code = await new Promise((resolve, reject) => {
    sender.once('error', reject);
    sender.once('exit', resolve);
  });
  assert.equal(code, 0);
  signal('group.stop');
  await completed(groupTicket);
  const groupEnd = inspect(groupTicket);
  assert(groupEnd.state === 'confirmed-end' && groupEnd.exitCode === 0);
  cases.push(
    'Addressed root and member received the break. The independent sender received only its own break.',
  );

  const specPath = join(scratch, 'command.json');
  writeFileSync(specPath, JSON.stringify(command([fixture, scratch, run, 'root'])));
  const starts = await Promise.allSettled(
    [1, 2].map(() =>
      exec(process.execPath, [client, 'start', slot, specPath], { windowsHide: true }),
    ),
  );
  const winner = starts.filter((s) => s.status === 'fulfilled');
  const loser = starts.filter((s) => s.status === 'rejected');
  assert.equal(winner.length, 1);
  assert.equal(loser.length, 1);
  assert.match(String(loser[0]!.reason.stderr), /occupied/);
  const tree = JSON.parse(winner[0]!.value.stdout) as Ticket;
  tickets.push(tree);
  await until(() => observe(run).size === 5, 'Incomplete OS fixture');
  const initial = observe(run);
  assert.equal(initial.get('grandchild')!.parent, initial.get('branch')!.pid);
  assert.equal(initial.get('orphan')!.parent, initial.get('bridge')!.pid);
  assert.equal(initial.get('branch')!.parent, initial.get('root')!.pid);
  assert.equal(initial.get('bridge')!.parent, initial.get('root')!.pid);
  signal('orphanize');
  await until(() => !observe(run).has('bridge'), 'Orphan parent survived');
  signal('probe-writer');
  await until(
    () => readFileSync(join(folder(tree), 'output'), 'utf8').includes('orphan writer alive'),
    'Missing orphan pipe write',
  );
  const resumed = recover(slot);
  assert.deepEqual(resumed, tree);
  const live = inspect(tree);
  assert(live.state === 'running' && live.root?.pid === initial.get('root')!.pid);
  assert(sameProcess(initial.get('orphan')!, observe(run).get('orphan')));
  assert.equal(inspect({ ...tree, token: randomUUID() }).state, 'unconfirmed');
  assert.equal(cancel(groupTicket).state, 'confirmed-end');
  await blocked();
  cases.push(
    'Independent monitor recovered the same generation, root and orphan. Concurrent admission and stale cancellation left it running.',
  );
  const fresh = await exec(process.execPath, [client, 'cancel', slot], { windowsHide: true });
  assert.deepEqual(JSON.parse(fresh.stdout).ticket, tree);
  await completed(tree);
  assert.equal(observe(run).size, 0);
  cases.push(
    'Cancellation removed the live root, branch, grandchild and detached orphan from the OS process table.',
  );

  const peer = join(scratch, 'PipeWitness.exe');
  execFileSync(
    compiler,
    ['/nologo', '/out:' + peer, fileURLToPath(new URL('./PipeWitness.cs', import.meta.url))],
    { cwd: scratch, env: { ...process.env, TEMP: scratch, TMP: scratch }, windowsHide: true },
  );
  const ordinary = await direct({ executable: peer, args: ['ordinary-root'], cwd: scratch });
  await until(() => existsSync(join(scratch, 'grandchild.ready')), 'Ordinary grandchild missing');
  const grandchild = Number(readFileSync(join(scratch, 'grandchild.ready'), 'utf8'));
  const ordinaryState = inspect(ordinary);
  assert(ordinaryState.state === 'running' && ordinaryState.root);
  const rootPid = ordinaryState.root.pid;
  await until(() => {
    try {
      process.kill(rootPid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }, 'Ordinary root still alive');
  process.kill(grandchild, 0);
  await blocked();
  signal('release.grandchild');
  await completed(ordinary);
  cases.push('An ordinary grandchild held admission after its root exited.');

  const pipe = 'temrax-writer-' + run;
  const holding = exec(peer, ['hold', pipe], {
    cwd: scratch,
    windowsHide: true,
    timeout: 25000,
  }).then(
    () => 0,
    () => 1,
  );
  try {
    await until(() => existsSync(join(scratch, 'peer.ready')), 'Pipe peer missing');
    const output = await direct({ executable: peer, args: ['share', pipe], cwd: scratch });
    await until(
      () => existsSync(join(scratch, 'writer.held')) && existsSync(join(folder(output), 'empty')),
      'Writer or zero-member proof missing',
    );
    assert.deepEqual(inspect(output), { state: 'unconfirmed', reason: 'writer-outstanding' });
    await blocked();
    signal('release.writer');
    assert.equal(await holding, 0);
    await completed(output);
    cases.push(
      'An independent writer held the pipe after the last member exited. Replacement waited for its release.',
    );
  } finally {
    signal('release.writer');
    signal('witness.stop');
    await holding;
  }

  const nested = join(scratch, 'nested');
  mkdirSync(nested);
  const nestedSid = /"(S-1-[0-9-]+)"\s*$/i.exec(
    execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }),
  )![1]!;
  execFileSync(systemTool('icacls.exe'), [nested, '/setowner', '*' + nestedSid]);
  writeFileSync(specPath, JSON.stringify(short));
  const confined = await direct(command([client, 'start', nested, specPath]));
  await completed(confined);
  const nestedTicket = recover(nested);
  assert(nestedTicket);
  await completed(nestedTicket);
  assert.equal(readFileSync(join(folder(nestedTicket), 'output'), 'utf8'), 'finished');
  cases.push('A nested workload completed inside the enclosing job.');

  const crashWitness = join(scratch, 'CrashWitness.exe');
  execFileSync(
    compiler,
    [
      '/nologo',
      '/out:' + crashWitness,
      fileURLToPath(new URL('./CrashWitness.cs', import.meta.url)),
    ],
    { cwd: scratch, windowsHide: true, env: { ...process.env, TEMP: scratch, TMP: scratch } },
  );
  for (const mode of ['close', 'hold', 'wrong-type']) {
    const crashRun = randomUUID();
    const work = join(scratch, crashRun);
    mkdirSync(work);
    let witness: Promise<void> | undefined;
    try {
      const crashTree = await direct(command([fixture, work, crashRun, 'root']));
      await until(() => observe(crashRun).size === 5, 'Missing crash fixture processes');
      writeFileSync(join(work, 'orphanize'), '');
      await until(
        () => !observe(crashRun).has('bridge'),
        'Crash fixture orphan still has its parent',
      );
      const observed = observe(crashRun);
      assert(observed.has('orphan') && observed.has('grandchild'));
      // The witness stops only the helper running the version this job recorded.
      const recorded = readArtifactRecord(folder(crashTree))!.path;
      witness = exec(
        crashWitness,
        [slot, String(crashTree.generation), crashTree.token, mode, recorded],
        { cwd: work, windowsHide: true, timeout: 50000 },
      ).then(() => {});
      // Keep the native witness outcome available even if it fails before the ready file appears.
      void witness.catch(() => {});
      await until(() => existsSync(join(work, 'helper.exited')), 'Helper crash was not witnessed');
      if (mode === 'hold')
        assert(sameProcess(observed.get('orphan')!, observe(crashRun).get('orphan')));
      if (mode === 'wrong-type') {
        const pending = inspect(crashTree);
        assert.equal(pending.state === 'unconfirmed' && pending.reason, 'cleanup-pending');
        // The cleanup ran and could not confirm an empty job: its answer is the kept cause.
        assert.equal(pending.state === 'unconfirmed' && pending.helper?.cause.call, 'cleanup');
        assert.equal(pending.state === 'unconfirmed' && pending.helper?.cause.status, 4);
        await blocked();
        writeFileSync(join(work, 'release.job'), '');
        await witness;
      }
      await until(
        () => inspect(crashTree).state === 'crash-cleanup',
        'Missing automatic crash cleanup',
      );
      assert.equal(observe(crashRun).size, 0);
      const afterCrash = await direct(short);
      await completed(afterCrash);
      assert.equal(readFileSync(join(folder(afterCrash), 'output'), 'utf8'), 'finished');
    } finally {
      writeFileSync(join(work, 'release.job'), '');
      writeFileSync(join(work, 'stop'), '');
      await witness;
      await until(() => observe(crashRun).size === 0, 'Crash fixture cleanup incomplete');
    }
  }
  cases.push(
    'After actual helper death, absent-job and still-open-job recovery removed the observed descendants and admitted a replacement.',
  );

  const requestId = randomUUID();
  const successor = await start(slot, replacement, requestId);
  tickets.push(successor);
  assert.deepEqual(await start(slot, replacement, requestId), successor);
  await completed(successor);
  assert.equal(readFileSync(replacementMarker, 'utf8'), 'started\n');
  await completed(await direct(short));
  assert.deepEqual(await start(slot, replacement, requestId), successor);
  await assert.rejects(start(slot, short, requestId), /request-conflict/);
  assert.equal(readFileSync(replacementMarker, 'utf8'), 'started\n');
  cases.push(
    'A confirmed end admitted one observed replacement. Retrying after another generation returned the original ticket.',
  );
}
try {
  await proof();
  // The keeper every case ran: the current version of the proof's helper store.
  const { path: keeper, sha256 } = provision();
  console.log(
    JSON.stringify({ windows: release(), node: process.version, keeper, sha256, cases }, null, 2),
  );
} finally {
  signal('stop');
  signal('group.stop');
  signal('witness.stop');
  for (const ticket of tickets) cancel(ticket);
  await until(() => observe(run).size === 0, 'Fixture cleanup incomplete');
  rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
