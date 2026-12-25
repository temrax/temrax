// The runner of one test command: `node <this file> <command as JSON> [<tool file>] --report=<file>`
// in the checkout, inside the supervisor (`docs/design/test-commands.md`). It removes the reports
// of earlier runs, starts the command, copies the reports it left to the private folder beside the
// index, writes the index and ends with the exit code of the command. A command that could not be
// started leaves an index that says why and exit code 0: the run is blocked, never red or green.
// The tool file among the arguments only binds its content into the environment profile.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  readSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { removeEntry } from '@temrax/core';
import type { ReportPlace } from '@temrax/schema/config';
import { treePaths } from '@temrax/verify';
import { expectedReports, STDOUT_REPORT, type CopiedReport, type ReportIndex } from './judge.ts';
import { below, requiredModules, RUN_FOLDER } from './patterns.ts';
import { searchFiles, trackedAmong } from './report-files.ts';

export interface RunnableCommand {
  readonly name: string;
  readonly cwd: string;
  /** The file to start: absolute, or relative to `cwd` for a wrapper script. */
  readonly start: string;
  /** The real file behind `start` when the run was planned; `null` for a wrapper script. */
  readonly file: string | null;
  readonly args: readonly string[];
  readonly reports: 'stdout' | readonly ReportPlace[];
  readonly git: string;
  /** Only the workflow runner requests a bounded diagnostic in its private state. */
  readonly tail?: string;
}

const REPORT_FLAG = '--report=';
const MAXIMUM_REPORT = 64 * 1024 * 1024;
/**
 * What the Windows command interpreter would change in an argument of a script. A backslash at the
 * end is among it: the script itself and a program it starts read it before a quote in two ways.
 */
export const UNSAFE_FOR_SCRIPTS = /["%!^&|<>\r\n]|\\$/u;

export const isWindowsScript = (file: string) => /\.(?:cmd|bat)$/iu.test(file);

/** The program and arguments that start `file`; a Windows script needs its interpreter. */
function invocation(file: string, args: readonly string[]) {
  if (process.platform !== 'win32' || !isWindowsScript(file))
    return { file, args: [...args], verbatim: false };
  if (file.includes('%') || args.some((arg) => UNSAFE_FOR_SCRIPTS.test(arg)))
    throw new Error('an argument holds a character the command interpreter changes');
  const quoted = [file, ...args].map((arg) => `"${arg}"`).join(' ');
  return {
    file: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/s', '/c', `"${quoted}"`],
    verbatim: true,
  };
}

function start(
  command: RunnableCommand,
  folder: string,
  fresh: string,
  log: number,
  output: number | null,
): Promise<{ readonly pid: number | null; readonly exit: number; readonly endedAt: number }> {
  const file = command.start.startsWith('./') ? join(folder, command.start) : command.start;
  const args = command.args.map((arg) => arg.replaceAll('{reports}', () => fresh));
  const { file: program, args: vector, verbatim } = invocation(file, args);
  return new Promise((resolve, reject) => {
    const child = spawn(program, vector, {
      cwd: folder,
      // The output of a large build would exceed what the supervisor keeps, so it goes to a file.
      stdio: [
        'ignore',
        output ?? (command.tail ? 'pipe' : log),
        command.tail ? 'pipe' : log,
      ],
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
    });
    let tail = Buffer.alloc(0);
    const limit = 1024 * 1024 + 1;
    const keep = (chunk: Buffer) => {
      try {
        writeSync(log, chunk);
      } catch {
        // Best-effort mirror to the output file when piping for team summary.
      }
      tail = Buffer.concat([tail, chunk.subarray(-limit)]).subarray(-limit);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.once('error', reject);
    // Wait for trailing output, but never for a build server that inherited the pipes.
    child.once('exit', (code, signal) => {
      const endedAt = Date.now();
      const finish = () => {
        if (command.tail) {
          try {
            // A stdout report goes straight to disk. Keep room for compiler diagnostics on stderr.
            if (output !== null && tail.length < limit) {
              const size = fstatSync(output).size;
              const end = Buffer.alloc(Math.min(size, limit - tail.length));
              const count = readSync(output, end, 0, end.length, size - end.length);
              tail = Buffer.concat([end.subarray(0, count), tail]);
            }
            rmSync(command.tail, { force: true });
            writeFileSync(command.tail, tail, { flag: 'wx' });
          } catch {
            // An unavailable diagnostic cannot change the command's verdict.
          }
        }
        resolve({
          pid: child.pid ?? null,
          exit: code ?? 128 + (constants.signals[signal!] ?? 0),
          endedAt,
        });
      };
      if (!command.tail) return finish();
      const timeout = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 2000);
      child.once('close', () => {
        clearTimeout(timeout);
        finish();
      });
    });
  });
}

/** Runs `command` in the checkout `root` and answers the exit code of the runner. */
export async function runCommand(
  command: RunnableCommand,
  report: string,
  root: string,
): Promise<number> {
  const folder = command.cwd === '.' ? root : join(root, ...command.cwd.split('/'));
  const own = report.replace(/\.json$/u, '');
  const fresh = join(own, 'new');
  const copies = join(own, 'copies');
  const startedAt = Date.now();
  const finish = (rest: Partial<ReportIndex>, ran?: Awaited<ReturnType<typeof start>>): number => {
    const index: ReportIndex = {
      schemaVersion: 1,
      kind: 'command-reports',
      command: command.name,
      refusal: null,
      problems: [],
      exit: ran?.exit ?? null,
      process: {
        runner: process.pid,
        parent: process.ppid,
        command: ran?.pid ?? null,
        startedAt,
        endedAt: ran?.endedAt ?? Date.now(),
      },
      expected: [],
      reports: [],
      ...rest,
    };
    writeFileSync(report, JSON.stringify(index), { flag: 'wx' });
    return ran?.exit ?? 0;
  };
  const refuse = (why: string) => finish({ refusal: `The command did not start: ${why}` });

  removeEntry(own, { recursive: true });
  mkdirSync(fresh, { recursive: true });
  mkdirSync(copies);
  if (!isRealFolder(root, folder)) return refuse(`"${command.cwd}" is missing or a link.`);

  const places = command.reports === 'stdout' ? [] : command.reports;
  const inCheckout = places.filter((place) => !place.files.startsWith(RUN_FOLDER));
  const tracked = below(
    command.cwd,
    await treePaths({ repository: root, git: command.git }, 'HEAD'),
  );
  const expected = places.map((place) => expectedReports(place, requiredModules(place, tracked)));
  const old = new Set<string>();
  for (const place of inCheckout) {
    const { files, unreadable } = await searchFiles(folder, place.files);
    if (unreadable.length > 0)
      return refuse(`"${unreadable[0]}" cannot be read, so an old report may lie there.`);
    for (const path of files) old.add(path);
  }
  const [kept] = trackedAmong([...old], tracked);
  if (kept !== undefined) return refuse(`Git tracks the file "${kept}" at the place of a report.`);
  for (const path of old)
    try {
      rmSync(join(folder, path), { force: true });
    } catch {
      return refuse(`the old report "${path}" cannot be deleted.`);
    }

  const log = openSync(join(own, 'output'), 'ax');
  const output =
    command.reports === 'stdout' ? openSync(join(copies, '0'), command.tail ? 'wx+' : 'wx') : null;
  let ran: Awaited<ReturnType<typeof start>>;
  try {
    if (command.file !== null && realpathSync.native(command.start) !== command.file)
      return refuse(`"${command.start}" leads to another program than when the run was planned.`);
    ran = await start(command, folder, fresh, log, output);
  } catch (error) {
    return refuse(`${(error as Error).message}.`);
  } finally {
    closeSync(log);
    if (output !== null) closeSync(output);
  }

  const reports: CopiedReport[] = [];
  const problems: string[] = [];
  const add = (path: string, bytes: Uint8Array) =>
    reports.push({
      path,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  // A file two entries match is copied, read and counted once.
  const found = new Map<string, string>();
  const unread = new Set<string>();
  if (output !== null) found.set(STDOUT_REPORT, join(copies, '0'));
  for (const { files } of places) {
    const [base, prefix] = files.startsWith(RUN_FOLDER) ? [fresh, RUN_FOLDER] : [folder, ''];
    const search = await searchFiles(base, files.slice(prefix.length));
    for (const path of search.files) found.set(prefix + path, join(base, path));
    for (const path of search.unreadable) unread.add(prefix + path);
  }
  for (const path of unread)
    problems.push(`"${path}" cannot be read, so a report that lies there is missing.`);
  for (const [path, file] of found)
    try {
      if (lstatSync(file).size > MAXIMUM_REPORT) throw new Error('larger than 64 MiB');
      const bytes = readFileSync(file);
      if (path !== STDOUT_REPORT)
        writeFileSync(join(copies, String(reports.length)), bytes, { flag: 'wx' });
      add(path, bytes);
    } catch (error) {
      problems.push(`The report "${path}" cannot be read: ${(error as Error).message}.`);
    }
  return finish(
    { expected: command.reports === 'stdout' ? 'stdout' : expected, reports, problems },
    ran,
  );
}

/** Whether `folder` is a real folder at its own name below the checkout, reached without a link. */
function isRealFolder(root: string, folder: string): boolean {
  try {
    return (
      lstatSync(folder).isDirectory() &&
      realpathSync.native(folder) === join(realpathSync.native(root), folder.slice(root.length))
    );
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const [text, ...rest] = process.argv.slice(2);
  const report = rest.at(-1);
  if (text === undefined || !report?.startsWith(REPORT_FLAG)) process.exitCode = 2;
  else
    process.exitCode = await runCommand(
      JSON.parse(text) as RunnableCommand,
      report.slice(REPORT_FLAG.length),
      process.cwd(),
    );
}
