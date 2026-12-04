// Kernel and launchd facts the supervision contract depends on, measured without privileges.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixture, observe } from './process-table.ts';

export interface ProcessFacts {
  readonly pid: number;
  readonly ppid?: number;
  readonly pgid?: number;
  readonly sid?: number;
  readonly status?: number;
  readonly uniqueid?: number;
  readonly puniqueid?: number;
  readonly coalition?: readonly [number, number];
  readonly coalitionError?: number;
  readonly uniqueError?: number;
  readonly error?: number;
}

export async function until(check: () => boolean, message: string, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(50);
  }
}

/** Compiles one of the proof's C programs with the host's compiler, for this proof only. */
export function compile(folder: string, name: 'probe' | 'keeper'): string {
  const output = join(folder, name);
  execFileSync(
    'cc',
    [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-o',
      output,
      fileURLToPath(new URL('./' + name + '.c', import.meta.url)),
    ],
    { stdio: ['ignore', 'inherit', 'inherit'], timeout: 60000 },
  );
  return output;
}

function lines(text: string): Record<string, unknown>[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function probe(helper: string, args: readonly string[]): Record<string, unknown>[] {
  return lines(execFileSync(helper, args, { encoding: 'utf8', timeout: 20000 }));
}

export function info(helper: string, pid: number): ProcessFacts {
  return probe(helper, ['info', String(pid)])[0] as unknown as ProcessFacts;
}

/** A background `watch` of one process's fork and exit events. */
function watcher(helper: string, pid: number, milliseconds: number) {
  const child = spawn(helper, ['watch', String(pid), String(milliseconds)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let text = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
  const done = new Promise<Record<string, unknown>[]>((resolve) =>
    child.once('exit', () => resolve(lines(text))),
  );
  return { ready: () => text.includes('"watching":true'), done };
}

export function system(command: string, args: readonly string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 20000 });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

/** Groups and sessions, reparenting, unique IDs and kqueue on a plain process tree. */
async function treeFacts(helper: string, folder: string) {
  const run = randomUUID();
  const signal = (name: string) => writeFileSync(join(folder, name), '');
  const root = spawn(process.execPath, [fixture, folder, run, 'root'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    detached: true,
  });
  let output = '';
  let eof = false;
  root.stdout
    .setEncoding('utf8')
    .on('data', (chunk: string) => (output += chunk))
    .once('end', () => (eof = true));
  try {
    await until(() => observe(run).size === 5, 'Incomplete fixture tree');
    const tree = observe(run);
    const pid = (role: string) => tree.get(role)!.pid;
    const before = Object.fromEntries(
      ['root', 'child', 'grandchild', 'bridge', 'orphan'].map((role) => [
        role,
        info(helper, pid(role)),
      ]),
    ) as Record<string, ProcessFacts>;
    const kqueue = probe(helper, ['track', String(pid('root'))])[0];
    const exitWatch = watcher(helper, pid('orphan'), 15000);
    await until(exitWatch.ready, 'Watcher not ready');
    signal('orphanize');
    await until(() => !observe(run).has('bridge'), 'Bridge still present');
    const orphanAfter = info(helper, pid('orphan'));
    process.kill(-before.root!.pgid!, 'SIGKILL');
    await until(() => {
      const live = observe(run);
      return !live.has('root') && !live.has('child') && !live.has('grandchild');
    }, 'Group members survived the group kill');
    const orphanSurvivedGroupKill = observe(run).has('orphan');
    const eofAfterGroupKill = eof;
    signal('probe-writer');
    await until(() => output.includes('orphan alive\n'), 'No write after the group kill');
    signal('stop');
    await until(() => eof && observe(run).size === 0, 'Missing EOF or a surviving process');
    const exitEvents = await exitWatch.done;

    // NOTE_FORK: what a watcher learns when a watched process starts a child.
    const forkRun = randomUUID();
    const forkFolder = join(folder, 'fork');
    mkdirSync(forkFolder);
    const forker = spawn(process.execPath, [fixture, forkFolder, forkRun, 'forker'], {
      stdio: 'ignore',
    });
    await until(() => observe(forkRun).has('forker'), 'Forker missing');
    const forkWatch = watcher(helper, forker.pid!, 4000);
    await until(forkWatch.ready, 'Fork watcher not ready');
    writeFileSync(join(forkFolder, 'fork'), '');
    await until(() => observe(forkRun).has('grandchild'), 'Forked child missing');
    const forkChild = info(helper, observe(forkRun).get('grandchild')!.pid);
    writeFileSync(join(forkFolder, 'stop'), '');
    const forkEvents = await forkWatch.done;
    await until(() => observe(forkRun).size === 0, 'Fork fixture survived');

    return {
      processes: before,
      orphanAfterBridgeExit: orphanAfter,
      orphanOwnSessionAndGroup:
        before.orphan!.sid !== before.root!.sid && before.orphan!.pgid !== before.root!.pgid,
      orphanReparentedTo: orphanAfter.ppid,
      orphanKeepsOriginalParentUniqueId: orphanAfter.puniqueid === before.bridge!.uniqueid,
      uniqueIdsInForkOrder:
        before.root!.uniqueid! < before.bridge!.uniqueid! &&
        before.bridge!.uniqueid! < before.orphan!.uniqueid! &&
        before.child!.uniqueid! < before.grandchild!.uniqueid!,
      orphanSurvivedGroupKill,
      eofAfterGroupKill,
      orphanWroteAfterGroupKill: output.includes('orphan alive\n'),
      kqueue,
      exitEventsOfNonChild: exitEvents,
      forkEvents,
      forkChild,
    };
  } finally {
    signal('stop');
  }
}

/** A launchd job description: run once, never restarted, its process group left alone. */
export function plist(label: string, args: readonly string[], folder: string, log: string): string {
  const text = (value: string) =>
    '<string>' +
    value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') +
    '</string>';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '<key>Label</key>' + text(label),
    '<key>ProgramArguments</key><array>' + args.map(text).join('') + '</array>',
    '<key>RunAtLoad</key><true/>',
    '<key>KeepAlive</key><false/>',
    '<key>AbandonProcessGroup</key><true/>',
    '<key>WorkingDirectory</key>' + text(folder),
    '<key>StandardOutPath</key>' + text(log),
    '<key>StandardErrorPath</key>' + text(log),
    '</dict></plist>',
    '',
  ].join('\n');
}

function coalitionLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /coalition|active count|^ID =|^type =|^state =|^name =/.test(line))
    .slice(0, 40);
}

/** A launchd job in the user's own domain: its coalition, its descendants and their fate. */
async function launchdFacts(helper: string, folder: string) {
  const run = randomUUID();
  const label = 'temrax.macos-proof.' + run;
  const file = join(folder, label + '.plist');
  writeFileSync(
    file,
    plist(label, [process.execPath, fixture, folder, run, 'job'], folder, join(folder, 'job.log')),
  );
  const uid = process.getuid!();
  const attempts: { domain: string; status: number | null; stderr: string }[] = [];
  let domain: string | undefined;
  for (const candidate of ['gui/' + uid, 'user/' + uid]) {
    const result = system('/bin/launchctl', ['bootstrap', candidate, file]);
    attempts.push({ domain: candidate, status: result.status, stderr: result.stderr });
    if (result.status === 0) {
      domain = candidate;
      break;
    }
  }
  if (!domain) return { attempts };
  const signal = (name: string) => writeFileSync(join(folder, name), '');
  const usage = (id: number | undefined) =>
    id === undefined ? undefined : probe(helper, ['usage', String(id)])[0];
  const print = () =>
    coalitionLines(system('/bin/launchctl', ['print', domain + '/' + label]).stdout);
  try {
    await until(() => observe(run).size === 5, 'Incomplete launchd job tree');
    signal('orphanize');
    await until(() => !observe(run).has('bridge'), 'Bridge still present');
    const tree = observe(run);
    const self = info(helper, process.pid);
    const job = info(helper, tree.get('job')!.pid);
    const members = Object.fromEntries(
      ['child', 'grandchild', 'orphan'].map((role) => [role, info(helper, tree.get(role)!.pid)]),
    ) as Record<string, ProcessFacts>;
    const jobCoalition = job.coalition?.[0];
    const running = {
      usage: [usage(jobCoalition), usage(job.coalition?.[1])],
      print: print(),
    };
    process.kill(job.pid, 'SIGKILL');
    await delay(1500);
    const afterKeeperLoss = {
      living: [...observe(run).keys()],
      orphan: info(helper, tree.get('orphan')!.pid),
      usage: usage(jobCoalition),
      print: print(),
    };
    const bootout = system('/bin/launchctl', ['bootout', domain + '/' + label]);
    await delay(1500);
    const afterBootout = {
      status: bootout.status,
      stderr: bootout.stderr,
      living: [...observe(run).keys()],
      usage: usage(jobCoalition),
    };
    signal('stop');
    await until(() => observe(run).size === 0, 'Launchd job tree survived the stop');
    await delay(500);
    return {
      attempts,
      domain,
      self,
      job,
      members,
      freshCoalition:
        jobCoalition !== undefined && jobCoalition !== 0 && jobCoalition !== self.coalition?.[0],
      descendantsInJobCoalition: Object.values(members).every(
        (member) =>
          member.coalition?.[0] === jobCoalition && member.coalition?.[1] === job.coalition?.[1],
      ),
      running,
      afterKeeperLoss,
      afterBootout,
      afterAllGone: { usage: usage(jobCoalition) },
    };
  } finally {
    signal('stop');
    system('/bin/launchctl', ['bootout', domain + '/' + label]);
  }
}

/** A job in the user's background domain, which exists without a graphical login too. */
async function userDomainFacts(helper: string, folder: string) {
  const run = randomUUID();
  const label = 'temrax.macos-proof.' + run;
  const file = join(folder, label + '.plist');
  const args = [process.execPath, fixture, folder, run, 'grandchild'];
  writeFileSync(file, plist(label, args, folder, join(folder, 'job.log')));
  const domain = 'user/' + process.getuid!();
  const bootstrap = system('/bin/launchctl', ['bootstrap', domain, file]);
  if (bootstrap.status !== 0) return { domain, status: bootstrap.status, stderr: bootstrap.stderr };
  try {
    await until(() => observe(run).has('grandchild'), 'User-domain job missing');
    const job = info(helper, observe(run).get('grandchild')!.pid);
    const self = info(helper, process.pid);
    return {
      domain,
      status: 0,
      job: job.coalition,
      self: self.coalition,
      freshCoalition: !!job.coalition?.[0] && job.coalition[0] !== self.coalition?.[0],
    };
  } finally {
    writeFileSync(join(folder, 'stop'), '');
    await until(() => observe(run).size === 0, 'User-domain job survived the stop');
    system('/bin/launchctl', ['bootout', domain + '/' + label]);
  }
}

export function environment(helper: string) {
  const text = (command: string, args: readonly string[]) => system(command, args).stdout;
  return {
    macos: text('/usr/bin/sw_vers', ['-productVersion']),
    build: text('/usr/bin/sw_vers', ['-buildVersion']),
    machine: text('/usr/bin/uname', ['-m']),
    nodeArch: process.arch,
    node: process.version,
    image: process.env.ImageOS ?? 'local',
    imageVersion: process.env.ImageVersion ?? 'local',
    adminGroupMember: text('/usr/bin/id', ['-Gn']).split(' ').includes('admin'),
    systemIntegrityProtection: system('/usr/bin/csrutil', ['status']).stdout,
    compiler: text('/usr/bin/cc', ['--version']).split('\n')[0],
    boot: probe(helper, ['boot'])[0],
  };
}

export async function measureFacts(folder: string, helper: string) {
  assert.equal(process.platform, 'darwin');
  const tree = join(folder, 'tree');
  const launchd = join(folder, 'launchd');
  const user = join(folder, 'user');
  mkdirSync(tree);
  mkdirSync(launchd);
  mkdirSync(user);
  return {
    environment: environment(helper),
    tree: await treeFacts(helper, tree),
    launchd: await launchdFacts(helper, launchd),
    userDomain: await userDomainFacts(helper, user),
  };
}
