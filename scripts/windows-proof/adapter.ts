import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
import { fixture, observe, sameProcess, systemTool } from './process-table.ts';

const exec = promisify(execFile);
const scratch = mkdtempSync(join(tmpdir(), 'temrax-job-proof-'));
const run = randomUUID();
const slot = join(scratch, 'slot');
const client = fileURLToPath(new URL('./adapter-client.ts', import.meta.url));
const command = (args: readonly string[]): Command => ({
  executable: process.execPath,
  args,
  cwd: scratch,
});
const short = command(['-e', 'process.stdout.write("finished")']);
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
  await assert.rejects(start(slot, short), /occupied/);
}
async function proof() {
  protect();
  if (process.argv.includes('--expect-host-refusal')) {
    await assert.rejects(start(slot, short), /host-job-retained/);
    assert.equal(recover(slot), undefined);
    cases.push('Enclosing job retained the keeper. The slot remained unreserved.');
    return;
  }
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
  const sender = await import('node:child_process').then(({ spawn }) =>
    spawn(group, ['sender', String(identity.root!.pid)], {
      cwd: scratch,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    }),
  );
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

  const successor = await direct(short);
  await completed(successor);
  assert.equal(readFileSync(join(folder(successor), 'output'), 'utf8'), 'finished');
  cases.push('A confirmed end admitted one successor and preserved the output.');
}
try {
  await proof();
  console.log(JSON.stringify({ windows: release(), node: process.version, cases }, null, 2));
} finally {
  signal('stop');
  signal('group.stop');
  for (const ticket of tickets) cancel(ticket);
  await until(() => observe(run).size === 0, 'Fixture cleanup incomplete');
  rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
