// Proves or refutes that keeper.py, run by the unchanged python.exe of the pinned embeddable
// distribution, meets docs/delivery/windows-job-containment.md. The unchanged Windows adapter drives
// it (see adapter.ts); the cases are those of scripts/windows-proof/adapter.ts, with Node and
// Python fixtures only. WMI is the independent witness. Prints one JSON document; exits 1 on the
// first case that fails.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fixture, sameProcess, systemTool } from '../windows-proof/process-table.ts';
import { pythonAdapter } from './adapter.ts';
import { ci, owned, summary } from './folders.ts';
import { observe } from './process-table.ts';
import { PYTHON_SHA256, PYTHON_URL, PYTHON_VERSION, pythonRuntime } from './runtime.ts';

assert.equal(process.platform, 'win32');
const exec = promisify(execFile);
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-py-keeper-'));
// The product's helper store for this run: it must stay absent, since no keeper.exe is built.
const helperStore = join(scratch, 'helpers');
process.env.TEMRAX_HELPER_STORE = helperStore;
const runtime = await pythonRuntime();
const python = runtime.python;
process.env.TEMRAX_PY_KEEPER_PYTHON = python;
const { cancel, inspect, recover, start } = await pythonAdapter();
type Command = Parameters<typeof start>[1];
type Ticket = Awaited<ReturnType<typeof start>>;
const here = (name: string) => fileURLToPath(new URL('./' + name, import.meta.url));
const keeper = ['-I', '-S', '-B', here('keeper.py')];
const witnessArgs = (...args: string[]) => ['-I', '-S', '-B', here('witness.py'), ...args];

const run = randomUUID();
const slot = join(scratch, 'slot');
const signal = (name: string, folder = scratch) => writeFileSync(join(folder, name), '');
const folder = (t: Ticket) => join(t.slot, 'generation-' + t.generation);
const command = (args: readonly string[], cwd = scratch): Command => ({
  executable: process.execPath,
  args,
  cwd,
});
const short = command(['-e', 'process.stdout.write("finished")']);
const replacementMarker = join(scratch, 'replacement-runs');
const replacement = command([
  '-e',
  "require('node:fs').appendFileSync(process.argv[1], 'started\\n')",
  replacementMarker,
]);
const tickets: Ticket[] = [];
const caseFolders: string[] = [];
function caseFolder(name: string) {
  const path = join(scratch, name);
  mkdirSync(path);
  caseFolders.push(path);
  return path;
}
const starts: number[] = [];
const cases: { name: string; result: string; observation: string; durationMs: number }[] = [];
let started = performance.now();
function passed(name: string, observation: string) {
  cases.push({
    name,
    result: 'pass',
    observation,
    durationMs: Math.round(performance.now() - started),
  });
  started = performance.now();
}

async function until(check: () => boolean, message: string, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(55);
  }
}
async function direct(spec: Command, into = slot) {
  const since = performance.now();
  const ticket = await start(into, spec);
  starts.push(performance.now() - since);
  tickets.push(ticket);
  return ticket;
}
async function completed(t: Ticket) {
  await until(() => inspect(t).state === 'confirmed-end', 'Missing terminal receipt');
  return inspect(t);
}
async function blocked() {
  await assert.rejects(start(slot, replacement), /occupied/);
  assert.equal(existsSync(replacementMarker), false);
}
function witness(cwd: string, ...args: string[]) {
  return spawn(python, witnessArgs(...args), {
    cwd,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
}
function exited(child: ReturnType<typeof spawn>) {
  return new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
}
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

function signatures() {
  const names = ['python.exe', 'python315.dll', '_ctypes.pyd', 'libffi-8.dll', 'vcruntime140.dll'];
  const script =
    "$env:TEMRAX_FILES -split ';' | ForEach-Object { $s = Get-AuthenticodeSignature -LiteralPath $_; " +
    '[pscustomobject]@{ file = Split-Path -Leaf $_; status = [string]$s.Status; ' +
    "signer = ($s.SignerCertificate.Subject -replace ',.*$', ''); " +
    'timestamped = [bool]$s.TimeStamperCertificate } } | ConvertTo-Json -Compress';
  const env: Record<string, string | undefined> = {
    ...process.env,
    TEMRAX_FILES: names.map((n) => join(runtime.folder, n)).join(';'),
  };
  // Windows PowerShell started from PowerShell 7 inherits its module path and then cannot load
  // its own security module: it starts with its default module path instead.
  for (const name of Object.keys(env)) if (name.toLowerCase() === 'psmodulepath') delete env[name];
  const output = execFileSync(
    systemTool(join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const states = JSON.parse(output) as { file: string; status: string; signer: string }[];
  assert(
    states.every((state) => state.status !== ''),
    'signature state unreadable',
  );
  return states;
}
function smartAppControl(): string {
  const answer = spawnSync(
    systemTool('reg.exe'),
    [
      'query',
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy',
      '/v',
      'VerifiedAndReputablePolicyState',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 },
  );
  const value = /REG_DWORD\s+0x([0-9a-f]+)/i.exec(answer.stdout ?? '')?.[1];
  const states: Readonly<Record<string, string>> = {
    '0': 'off',
    '1': 'enforce',
    '2': 'evaluation',
  };
  return value === undefined ? 'absent' : (states[value] ?? value);
}
function timed(file: string, args: string[], count: number) {
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    const since = performance.now();
    const answer = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    times.push(performance.now() - since);
    assert.equal(answer.status, 0);
    assert.match(answer.stdout, /^[1-9]\d{16,17}$/);
  }
  return summary(times);
}
async function proof() {
  started = performance.now();
  owned(scratch, true);
  owned(slot);

  // Stream mode: input, environment and both output channels pass through the keeper.
  const streamed: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
  let closed = false;
  const streamTicket = await direct({
    ...command([
      '-e',
      'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write("out:"+s+":"+process.env.TEMRAX_PROBE);process.stderr.write("err");process.exitCode=3})',
    ]),
    env: { SystemRoot: process.env.SystemRoot!, TEMRAX_PROBE: 'p-py' },
    input: 'ping',
    capture: {
      output: (channel, bytes) => streamed[channel].push(bytes),
      closed: () => {
        closed = true;
      },
    },
  });
  const streamEnd = await completed(streamTicket);
  await until(() => closed, 'Stream not closed');
  assert(streamEnd.state === 'confirmed-end' && streamEnd.exitCode === 3);
  assert.equal(streamEnd.output, 'complete');
  assert.equal(Buffer.concat(streamed.stdout).toString(), 'out:ping:p-py');
  assert.equal(Buffer.concat(streamed.stderr).toString(), 'err');
  // The job recorded python.exe as its helper; the witnesses below check the helper's image too.
  const recorded = JSON.parse(readFileSync(join(folder(streamTicket), 'artifact'), 'utf8'));
  assert.equal(recorded.path, python);
  passed(
    'stream launch',
    'Input, the given environment and both output channels passed through the keeper; confirmed end with exit code 3.',
  );

  // Separate console group: only the addressed group receives CTRL_BREAK.
  const groupFolder = caseFolder('group');
  const groupTicket = await direct(
    { executable: python, args: witnessArgs('contained', run), cwd: groupFolder },
    slot,
  );
  await until(
    () => ['member.ready', 'leader.ready'].every((f) => existsSync(join(groupFolder, f))),
    'Console receivers missing',
  );
  const grouped = inspect(groupTicket);
  assert(grouped.state === 'running' && grouped.root);
  const sender = witness(groupFolder, 'sender', String(grouped.root.pid));
  assert.equal(await exited(sender), 0);
  signal('group.stop', groupFolder);
  const groupEnd = await completed(groupTicket);
  assert(groupEnd.state === 'confirmed-end' && groupEnd.exitCode === 0);
  passed(
    'group start',
    'A sender outside the job attached to the root console; the addressed root and its child each received one CTRL_BREAK, the sender only its own.',
  );

  // Grandchild and orphan; concurrent admission; restart; no replacement; forced end.
  const specPath = join(scratch, 'command.json');
  writeFileSync(specPath, JSON.stringify(command([fixture, scratch, run, 'root'])));
  const client = here('client.ts');
  const admissions = await Promise.allSettled(
    [1, 2].map(() =>
      exec(process.execPath, [client, 'start', slot, specPath], { windowsHide: true }),
    ),
  );
  const winner = admissions.filter((s) => s.status === 'fulfilled');
  const loser = admissions.filter((s) => s.status === 'rejected');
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
  passed(
    'grandchild and orphan',
    'One of two concurrent supervisors admitted the job. The detached orphan of an exited parent still wrote through the job pipe.',
  );
  const restarted = await exec(process.execPath, [client, 'inspect', slot], { windowsHide: true });
  const seen = JSON.parse(restarted.stdout) as {
    ticket: Ticket;
    observation: ReturnType<typeof inspect>;
  };
  assert.deepEqual(seen.ticket, tree);
  assert(seen.observation.state === 'running');
  assert.equal(seen.observation.root?.pid, initial.get('root')!.pid);
  assert(sameProcess(initial.get('orphan')!, observe(run).get('orphan')));
  assert.equal(inspect({ ...tree, token: randomUUID() }).state, 'unconfirmed');
  passed(
    'identity after restart',
    'A supervisor of its own recovered the same generation and root; WMI showed the same root and orphan. A foreign token stayed unconfirmed.',
  );
  await blocked();
  passed(
    'no replacement while running',
    'A replacement was refused as occupied and left no launch marker.',
  );
  const fresh = await exec(process.execPath, [client, 'cancel', slot], { windowsHide: true });
  assert.deepEqual(JSON.parse(fresh.stdout).ticket, tree);
  const treeEnd = await completed(tree);
  assert(treeEnd.state === 'confirmed-end' && treeEnd.exitCode === 1);
  assert.equal(observe(run).size, 0);
  passed(
    'forced end, then confirmed end',
    'A fresh supervisor cancelled; the keeper ended root, branch, grandchild and the detached orphan, then confirmed the end. WMI listed none of them.',
  );

  // An ordinary grandchild outlives its root: no ACTIVE_PROCESS_ZERO yet.
  const ordinaryFolder = caseFolder('ordinary');
  const ordinary = await direct({
    executable: python,
    args: witnessArgs('ordinary-root', run),
    cwd: ordinaryFolder,
  });
  await until(() => existsSync(join(ordinaryFolder, 'grandchild.ready')), 'Grandchild missing');
  const grandchild = Number(readFileSync(join(ordinaryFolder, 'grandchild.ready'), 'utf8'));
  const ordinaryState = inspect(ordinary);
  assert(ordinaryState.state === 'running' && ordinaryState.root);
  const ordinaryRoot = ordinaryState.root.pid;
  await until(() => gone(ordinaryRoot), 'Ordinary root still alive');
  assert(!gone(grandchild));
  assert.equal(inspect(ordinary).state, 'running');
  await blocked();
  signal('release.grandchild', ordinaryFolder);
  await completed(ordinary);
  passed(
    'grandchild after root exit',
    'The root exited while its grandchild lived; the job stayed running and refused a replacement until the grandchild ended.',
  );

  // A writer outside the job holds the pipe: EOF is missing after the job is empty.
  const pipeFolder = caseFolder('pipe');
  const pipe = 'temrax-py-writer-' + randomUUID();
  const holder = witness(pipeFolder, 'hold', pipe);
  const holding = exited(holder);
  try {
    await until(() => existsSync(join(pipeFolder, 'peer.ready')), 'Pipe peer missing');
    const output = await direct({
      executable: python,
      args: witnessArgs('share', pipe, run),
      cwd: pipeFolder,
    });
    await until(
      () =>
        existsSync(join(pipeFolder, 'writer.held')) && existsSync(join(folder(output), 'empty')),
      'Writer or zero-member record missing',
    );
    assert.deepEqual(inspect(output), { state: 'unconfirmed', reason: 'writer-outstanding' });
    await blocked();
    signal('release.writer', pipeFolder);
    assert.equal(await holding, 0);
    await completed(output);
  } finally {
    signal('release.writer', pipeFolder);
    signal('witness.stop', pipeFolder);
  }
  passed(
    'missing EOF',
    'A process outside the job held a duplicate of the output writer: the keeper recorded zero members, confirmed nothing and the adapter answered writer-outstanding until the writer closed.',
  );

  // The keeper has not observed the notification (it is suspended): no confirmed end.
  const pausedRun = randomUUID();
  const pausedFolder = caseFolder(pausedRun);
  const paused = await direct(command([fixture, pausedFolder, pausedRun, 'grandchild']));
  await until(() => observe(pausedRun).has('grandchild'), 'Paused root missing');
  const generation = folder(paused);
  assert.equal(await exited(witness(scratch, 'suspend', generation, paused.token)), 0);
  try {
    signal('stop', pausedFolder);
    await until(() => observe(pausedRun).size === 0, 'Paused root survived');
    const pending = inspect(paused);
    assert.equal(pending.state, 'running');
    assert.equal(existsSync(join(generation, 'empty')), false);
    await blocked();
  } finally {
    assert.equal(await exited(witness(scratch, 'resume', generation, paused.token)), 0);
  }
  await completed(paused);
  passed(
    'missing notification',
    'With the job empty but the keeper suspended before reading ACTIVE_PROCESS_ZERO, the job stayed running and refused a replacement; after resume the end was confirmed.',
  );

  // Helper loss: the job is gone, still held open, or its name taken by another object type.
  for (const mode of ['close', 'hold', 'wrong-type']) {
    const crashRun = randomUUID();
    const work = join(scratch, crashRun);
    mkdirSync(work);
    let crashed: Promise<number | null> | undefined;
    try {
      const crashTree = await direct(command([fixture, work, crashRun, 'root']));
      await until(() => observe(crashRun).size === 5, 'Missing crash fixture processes');
      signal('orphanize', work);
      await until(() => !observe(crashRun).has('bridge'), 'Crash fixture orphan has its parent');
      const observed = observe(crashRun);
      assert(observed.has('orphan') && observed.has('grandchild'));
      crashed = exited(witness(work, 'crash', folder(crashTree), crashTree.token, mode));
      void crashed.catch(() => {});
      await until(() => existsSync(join(work, 'helper.exited')), 'Helper crash not witnessed');
      if (mode === 'hold')
        assert(sameProcess(observed.get('orphan')!, observe(crashRun).get('orphan')));
      if (mode === 'wrong-type') {
        const pending = inspect(crashTree);
        assert.equal(pending.state === 'unconfirmed' && pending.reason, 'cleanup-pending');
        assert.equal(pending.state === 'unconfirmed' && pending.helper?.cause.call, 'cleanup');
        assert.equal(pending.state === 'unconfirmed' && pending.helper?.cause.status, 4);
        await blocked();
        signal('release.job', work);
        assert.equal(await crashed, 0);
      }
      await until(() => inspect(crashTree).state === 'crash-cleanup', 'Missing crash cleanup');
      assert.equal(observe(crashRun).size, 0);
      const after = await direct(short);
      await completed(after);
      assert.equal(readFileSync(join(folder(after), 'output'), 'utf8'), 'finished');
      if (mode !== 'wrong-type') {
        signal('release.job', work);
        assert.equal(await crashed, 0);
      }
    } finally {
      signal('release.job', work);
      signal('stop', work);
      await crashed;
      await until(() => observe(crashRun).size === 0, 'Crash fixture cleanup incomplete');
    }
  }
  passed(
    'helper loss and cleanup',
    'After the keeper was killed, an absent job and a job held open by another handle were emptied and reported crash-cleanup; a job name taken by an event stayed cleanup-pending (status 4) and blocked replacement until the name was free. Each time a replacement then ran.',
  );

  // A workload that cannot start: the keeper records launch-failed, a replacement may run.
  const notProgram = join(scratch, 'not-a-program.txt');
  writeFileSync(notProgram, 'text');
  await assert.rejects(direct({ executable: notProgram, args: [], cwd: scratch }));
  const failed = recover(slot)!;
  tickets.push(failed);
  assert.deepEqual(inspect(failed), { state: 'launch-failed' });
  passed('launch failure', 'A file Windows cannot start left a launch-failed receipt.');

  // The deadline ends the job through the keeper.
  const deadlineSince = performance.now();
  const deadline = await direct({
    ...command(['-e', 'setTimeout(() => {}, 60000)']),
    timeoutMs: 1500,
  });
  const deadlineEnd = await completed(deadline);
  assert(deadlineEnd.state === 'confirmed-end' && deadlineEnd.exitCode === 1);
  assert(performance.now() - deadlineSince < 15000);
  passed('deadline', 'A 1.5 s deadline terminated a 60 s workload and confirmed the end.');

  // Cancellation recorded before the helper binds: the root never resumes.
  const early = join(scratch, 'early');
  owned(early);
  const earlyGeneration = join(early, 'generation-1');
  const earlyAttempt = join(early, 'attempt-early');
  mkdirSync(earlyGeneration);
  mkdirSync(earlyAttempt);
  const earlyToken = randomUUID();
  const birth = execFileSync(python, [...keeper, 'birth', String(process.pid)], {
    encoding: 'utf8',
    windowsHide: true,
  });
  writeFileSync(
    join(earlyGeneration, 'request'),
    [
      randomUUID(),
      earlyToken,
      JSON.stringify([replacement.executable, replacement.cwd, replacement.args]),
      process.pid,
      birth,
    ].join('\n'),
  );
  const earlyTicket = recover(early)!;
  assert.equal(cancel(earlyTicket).state, 'stop-requested');
  execFileSync(
    python,
    [
      ...keeper,
      'keeper',
      earlyGeneration,
      earlyAttempt,
      earlyToken,
      replacement.executable,
      replacement.cwd,
      ...replacement.args,
    ],
    { cwd: scratch, windowsHide: true, timeout: 15000 },
  );
  const earlyEnd = inspect(earlyTicket);
  assert(earlyEnd.state === 'confirmed-end' && earlyEnd.exitCode === 1);
  assert.equal(existsSync(replacementMarker), false);
  passed(
    'cancel before binding',
    'A cancellation recorded before the keeper bound made it terminate the suspended root: confirmed end, exit code 1, no launch marker.',
  );

  // A nested workload: a supervisor inside the job starts its own keeper and job.
  const nested = join(scratch, 'nested');
  owned(nested);
  writeFileSync(specPath, JSON.stringify(short));
  const confined = await direct(command([client, 'start', nested, specPath]));
  await completed(confined);
  const nestedTicket = recover(nested);
  assert(nestedTicket);
  await completed(nestedTicket);
  assert.equal(readFileSync(join(folder(nestedTicket), 'output'), 'utf8'), 'finished');
  passed('nested job', 'A supervisor inside the job ran a nested job to a confirmed end.');

  // After a confirmed end exactly one replacement runs; a retried request returns its ticket.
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
  assert.equal(existsSync(helperStore), false, 'a compiled helper was provisioned');
  passed(
    'one replacement after a confirmed end',
    'The replacement ran once; a retry of its request, also after a later generation, returned the original ticket and a conflicting retry was refused.',
  );
}

const host = {
  windows: release(),
  node: process.version,
  runner: ci ? 'windows-latest' : 'local',
  smartAppControl: smartAppControl(),
};
let failure: unknown;
try {
  const probe = timed(python, [...keeper, 'birth', String(process.pid)], 20);
  await proof();
  const reference = ci
    ? JSON.parse(execFileSync(process.execPath, [here('reference.ts')], { encoding: 'utf8' }))
    : null;
  console.log(
    JSON.stringify(
      {
        ...host,
        python: {
          version: PYTHON_VERSION,
          url: PYTHON_URL,
          sha256: PYTHON_SHA256,
          archiveBytes: runtime.archiveBytes,
          unpackedBytes: runtime.unpackedBytes,
          files: runtime.files,
          signatures: signatures(),
        },
        probeCall: probe,
        jobStart: summary(starts),
        cases,
        helper: { executable: 'python.exe', script: 'keeper.py', compiledHelperBuilt: false },
        referenceKeeperExe: reference,
        verdict: 'every case passed',
      },
      null,
      2,
    ),
  );
} catch (error) {
  failure = error;
  console.error(JSON.stringify({ ...host, cases }, null, 2));
} finally {
  for (const place of [scratch, ...caseFolders])
    for (const name of [
      'stop',
      'group.stop',
      'witness.stop',
      'release.writer',
      'release.grandchild',
    ])
      signal(name, place);
  for (const ticket of tickets) {
    try {
      cancel(ticket);
    } catch {
      // Cleanup only.
    }
  }
  await until(() => observe(run).size === 0, 'Fixture cleanup incomplete', 30000).catch(
    (error: unknown) => {
      failure ??= error;
    },
  );
  rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
if (failure !== undefined) throw failure;
