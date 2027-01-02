// The runner of one test command: `node <this file> <command as JSON> [<tool file>] --report=<file>`
// in the checkout, inside the supervisor (`docs/design/test-commands.md`). It removes the reports
// of earlier runs, starts the command, copies the reports it left to the private folder beside the
// index and writes the index. Normally the runner returns the command's exit code. A refusal
// leaves the reason in the index and exit code 0 so verification blocks without a retry.
// The tool file among the arguments only binds its content into the environment profile.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { constants } from 'node:os';
import { basename, join } from 'node:path';
import { removeEntry } from '@temrax/core';
import type { ReportPlace } from '@temrax/schema/config';
import { hasFixedSecret } from '@temrax/schema/json-text';
import {
  containingSubmodule,
  gitEnvironment,
  gitSettings,
  trackedEntries,
  worktreeCaseCheck,
  type TrackedEntry,
} from '@temrax/verify';
import { pythonPath } from '../python-checkout.ts';
import { cures } from '../cures.ts';
import { reportReader } from './formats/index.ts';
import { UnreadableReport } from './formats/types.ts';
import { expectedReports, STDOUT_REPORT, type CopiedReport, type ReportIndex } from './judge.ts';
import { below, requiredModules, RUN_FOLDER } from './patterns.ts';
import { searchFiles, trackedAmong } from './report-files.ts';
import { isCheckFormat } from './settings.ts';
import { criterionName, Observations, type Reported } from './values.ts';

export interface RunnableCommand {
  readonly name: string;
  readonly cwd: string;
  /** The file to start: absolute, or relative to `cwd` for a wrapper script. */
  readonly start: string;
  /** The real file behind `start` when the run was planned; `null` for a wrapper script. */
  readonly file: string | null;
  readonly args: readonly string[];
  readonly format: string;
  readonly reports: 'stdout' | readonly ReportPlace[];
  readonly git: string;
  /** When true (used only by `verify check`), also guard report cleanup against staged index paths. */
  readonly protectIndex?: boolean;
  readonly pythonFolders?: readonly string[];
}

export type NestedRepoCheck =
  | { readonly kind: 'repo'; readonly path: string }
  | { readonly kind: 'unreadable'; readonly path: string };

/**
 * Checks whether a checkout-relative `path` lies inside another repository: below a gitlink
 * in `links` (HEAD or index, even when `.git` is missing) or below any folder between `root`
 * and the file holding a `.git` entry. Probes each folder at most once; unreadable folders refuse.
 */
export function nestedRepositoryOf(
  root: string,
  path: string,
  links: readonly TrackedEntry[],
  cache: Map<string, 'clean' | 'repo' | 'unreadable'>,
  probe: (file: string) => unknown = lstatSync,
): NestedRepoCheck | null {
  const child = containingSubmodule(links, path);
  if (child !== undefined) return { kind: 'repo', path: child };
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const rel = parts.slice(0, i).join('/');
    let state = cache.get(rel);
    if (state === undefined) {
      try {
        probe(join(root, ...parts.slice(0, i), '.git'));
        state = 'repo';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        state = code === 'ENOENT' || code === 'ENOTDIR' ? 'clean' : 'unreadable';
      }
      cache.set(rel, state);
    }
    if (state === 'repo') return { kind: 'repo', path: rel };
    if (state === 'unreadable') return { kind: 'unreadable', path: rel };
  }
  return null;
}

export function indexedEntries(root: string, git: string): readonly TrackedEntry[] {
  const stdout = execFileSync(git, [...gitSettings, 'ls-files', '--stage', '-z'], {
    cwd: root,
    encoding: 'utf8',
    env: gitEnvironment(),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const entries: TrackedEntry[] = [];
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const match = /^([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) [0-3]\t(.+)$/su.exec(record);
    if (!match) throw new Error('unexpected git ls-files --stage output');
    entries.push({ mode: match[1]!, object: match[2]!, path: match[3]! });
  }
  return entries;
}

const REPORT_FLAG = '--report=';
const MAXIMUM_REPORT = 64 * 1024 * 1024;
const GRADLE_XML_PLACE = /^((?:.*\/)?)build\/test-results\/.+\.xml$/u;
const GRADLE_BINARY_FILE = /^(?:(.*)\/)?build\/test-results\/([^/]+)\/binary\/.+$/u;
const GRADLE_XML_FILE = /^(?:(.*)\/)?build\/test-results\/([^/]+)\/(?!binary\/).+\.xml$/u;
/**
 * What the Windows command interpreter would change in an argument of a script. A backslash at the
 * end is among it: the script itself and a program it starts read it before a quote in two ways.
 */
export const UNSAFE_FOR_SCRIPTS = /["%!^&|<>\r\n]|\\$/u;

/** The Gradle `binary/` file patterns matching the configured checkout report places. */
function gradleBinaryPatterns(places: readonly ReportPlace[]): readonly string[] {
  const patterns = new Set<string>();
  for (const { files } of places) {
    const match = GRADLE_XML_PLACE.exec(files);
    if (!match) continue;
    const prefix = match[1]!.replace(/^\{module\}\//u, '**/');
    patterns.add(`${prefix}build/test-results/*/binary/**/*`);
  }
  return [...patterns];
}

/** All checkout file patterns that `run-command` deletes before starting a configured command. */
export function cleanupPatternsOf(reports: RunnableCommand['reports']): readonly string[] {
  const inCheckout = (reports === 'stdout' ? [] : reports).filter(
    (place) => !place.files.startsWith(RUN_FOLDER),
  );
  return [...inCheckout.map((place) => place.files), ...gradleBinaryPatterns(inCheckout)];
}

/**
 * Compares Gradle tasks that wrote binary test results against the XML task folders collected
 * for the same module. A single redirected task still leaves one XML folder for one binary task;
 * fewer XML folders than binary tasks means at least one task's XML reports were disabled, moved
 * outside the configured pattern, or overwritten by another task.
 */
function missingGradleXmlProblems(
  binaryFiles: ReadonlySet<string>,
  collectedPaths: Iterable<string>,
): readonly string[] {
  const binaryByModule = new Map<string, Set<string>>();
  for (const path of binaryFiles) {
    const match = GRADLE_BINARY_FILE.exec(path);
    if (!match) continue;
    const mod = match[1] ?? '.';
    const tasks = binaryByModule.get(mod) ?? new Set<string>();
    tasks.add(match[2]!);
    binaryByModule.set(mod, tasks);
  }
  if (binaryByModule.size === 0) return [];
  const xmlByModule = new Map<string, Set<string>>();
  for (const path of collectedPaths) {
    const match = GRADLE_XML_FILE.exec(path);
    if (!match) continue;
    const mod = match[1] ?? '.';
    const folders = xmlByModule.get(mod) ?? new Set<string>();
    folders.add(match[2]!);
    xmlByModule.set(mod, folders);
  }
  const problems: string[] = [];
  for (const [mod, binaryTasks] of [...binaryByModule.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const xmlTasks = xmlByModule.get(mod) ?? new Set<string>();
    if (xmlTasks.size >= binaryTasks.size) continue;
    const place = mod === '.' ? '' : ` in "${mod}"`;
    const tasks = [...binaryTasks].sort();
    if (xmlTasks.size === 0) {
      problems.push(
        tasks.length === 1
          ? `Gradle task "${tasks[0]}"${place} wrote binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.`
          : `Gradle ran ${tasks.length} test tasks (${tasks.join(', ')})${place} with binary test results, but no XML report was found; XML reports may be disabled or written outside the configured report path.`,
      );
    } else {
      const folders = [...xmlTasks].sort();
      problems.push(
        `Gradle ran ${tasks.length} test tasks (${tasks.join(', ')})${place} with binary test results, but XML reports were found in only ${folders.length} ${folders.length === 1 ? 'folder' : 'folders'} (${folders.join(', ')}); XML reports may be disabled, moved, or overwriting another task's folder.`,
      );
    }
  }
  return problems;
}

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

const maximumProofBytes = 1024 * 1024;

/** A project may replace its output. Never follow a link or allocate from an unchecked size. */
function collectProof(path: string, values: Observations): void {
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > maximumProofBytes)
    return values.unreadable();
  const file = openSync(
    path,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = fstatSync(file);
    if (
      !opened.isFile() ||
      opened.ino !== before.ino ||
      opened.dev !== before.dev ||
      opened.size !== before.size
    )
      return values.unreadable();
    const bytes = Buffer.alloc(opened.size);
    if (readSync(file, bytes) !== bytes.length || fstatSync(file).size !== bytes.length)
      return values.unreadable();
    values.lines(bytes);
  } finally {
    closeSync(file);
  }
}

function finishProof(
  own: string,
  destination: string,
  proof: string,
  values: Observations,
  exit?: number,
): void {
  try {
    if (realpathSync.native(own) !== destination) return values.unreadable();
    try {
      if (exit === 0) collectProof(proof, values);
    } finally {
      if (realpathSync.native(own) === destination) rmSync(proof, { force: true });
      else values.unreadable();
    }
  } catch {
    // The run still owns a replacement (for example a directory) until normal cleanup.
    values.unreadable();
  }
}

function mayReportValues(format: string, bytes: Buffer): boolean {
  if (format === 'go-json') return bytes.includes('"attr"');
  return (
    format === 'junit-xml' && (bytes.includes('<property') || bytes.includes('<!-- duration_ms '))
  );
}

function checkEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (upper === 'TEMRAX_PROOF' || upper === 'TEMRAX_IMAGE_REPORTS') continue;
    env[key] = value;
  }
  return env;
}

function checkValues(name: string): Reported {
  return {
    problem: null,
    names:
      criterionName.test(name) && !hasFixedSecret([name])
        ? [{ name, seen: ['passed'], withheld: null }]
        : [],
  };
}

const PNPM_TOOL = /^pnpm(?:\.(?:cmd|bat|exe|cjs|mjs|js))?$/iu;

function isPnpmCommand(command: Pick<RunnableCommand, 'start' | 'file'>): boolean {
  return (
    PNPM_TOOL.test(basename(command.start)) ||
    (command.file !== null && PNPM_TOOL.test(basename(command.file)))
  );
}

function withPnpmVerifyDepsDisabled(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'pnpm_config_verify_deps_before_run') continue;
    next[key] = value;
  }
  next['pnpm_config_verify_deps_before_run'] = 'false';
  return next;
}

function start(
  command: RunnableCommand,
  folder: string,
  fresh: string,
  proof: string | null,
  log: number,
  output: number | null,
): Promise<{
  readonly pid: number | null;
  readonly exit: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly endedAt: number;
}> {
  const file = command.start.startsWith('./') ? join(folder, command.start) : command.start;
  const args = command.args.map((arg) => arg.replaceAll('{reports}', () => fresh));
  const { file: program, args: vector, verbatim } = invocation(file, args);
  const baseEnv =
    proof === null
      ? checkEnvironment()
      : { ...process.env, TEMRAX_IMAGE_REPORTS: join(fresh, 'images'), TEMRAX_PROOF: proof };
  const env = isPnpmCommand(command) ? withPnpmVerifyDepsDisabled(baseEnv) : baseEnv;
  return new Promise((resolve, reject) => {
    const child = spawn(program, vector, {
      cwd: folder,
      env: command.pythonFolders
        ? {
            ...env,
            ...pythonPath(
              env,
              command.pythonFolders.map((path) => join(folder, path)),
            ),
          }
        : env,
      // The output of a large build would exceed what the supervisor keeps, so it goes to a file.
      stdio: ['ignore', output ?? log, log],
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
    });
    child.once('error', reject);
    // `exit`, not `close`: a process the command left behind must not hide its result.
    child.once('exit', (code, signal) =>
      resolve({
        pid: child.pid ?? null,
        exit: code,
        signal: signal ?? null,
        endedAt: Date.now(),
      }),
    );
  });
}

/** Runs `command` in the checkout `root` and answers the exit code of the runner. */
export async function runCommand(
  command: RunnableCommand,
  report: string,
  root: string,
): Promise<number> {
  const isCheck = isCheckFormat(command.format);
  const folder = command.cwd === '.' ? root : join(root, ...command.cwd.split('/'));
  const own = report.replace(/\.json$/u, '');
  const fresh = join(own, 'new');
  const copies = join(own, 'copies');
  const proof = join(own, 'proof');
  const values = new Observations();
  const startedAt = Date.now();
  const finish = (rest: Partial<ReportIndex>, ran?: Awaited<ReturnType<typeof start>>): number => {
    const exit =
      rest.exit !== undefined
        ? rest.exit
        : ran === undefined
          ? null
          : (ran.exit ?? 128 + (constants.signals[ran.signal!] ?? 0));
    const index: ReportIndex = {
      schemaVersion: 1,
      kind: 'command-reports',
      command: command.name,
      refusal: null,
      problems: [],
      exit,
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
      ...(exit === 0 && ran?.signal === null && !rest.refusal
        ? { values: isCheck ? checkValues(command.name) : values.result() }
        : {}),
    };
    writeFileSync(report, JSON.stringify(index), { flag: 'wx' });
    // A refused report cannot become a red test that a retry might turn green.
    // The index still records the command's actual exit for the user.
    return index.refusal !== null ? 0 : (exit ?? 0);
  };
  const refuse = (why: string) => finish({ refusal: `The command did not start: ${why}` });

  removeEntry(own, { recursive: true });
  mkdirSync(fresh, { recursive: true });
  if (!isCheck) mkdirSync(join(fresh, 'images'));
  mkdirSync(copies);
  if (!isRealFolder(root, folder)) return refuse(`"${command.cwd}" is missing or a link.`);
  if (isCheck && command.reports !== 'stdout')
    return refuse('format "exit-code" requires "reports": "stdout".');

  const places = isCheck || command.reports === 'stdout' ? [] : command.reports;
  const inCheckout = places.filter((place) => !place.files.startsWith(RUN_FOLDER));
  const binaryPatterns = isCheck ? [] : gradleBinaryPatterns(inCheckout);
  let expected: readonly ReturnType<typeof expectedReports>[] = [];
  if (!isCheck) {
    const entries = await trackedEntries({ repository: root, git: command.git }, 'HEAD');
    const tracked = below(
      command.cwd,
      entries
        .filter((e) => e.mode !== '040000')
        .map((e) => e.path)
        .sort(),
    );
    const links = entries.filter((e) => e.mode === '160000');
    expected = places.map((place) => expectedReports(place, requiredModules(place, tracked)));
    const old = new Set<string>();
    const cleanupPatterns = cleanupPatternsOf(command.reports);
    for (const pattern of cleanupPatterns) {
      const { files, unreadable } = await searchFiles(folder, pattern);
      if (unreadable.length > 0)
        return refuse(`"${unreadable[0]}" cannot be read, so an old report may lie there.`);
      for (const path of files) {
        const full = command.cwd === '.' ? path : command.cwd + '/' + path;
        const child = containingSubmodule(links, full);
        if (child !== undefined)
          return refuse(
            `The old report "${path}" belongs to submodule "${child}". Keep reports outside the submodule.`,
          );
        old.add(path);
      }
    }
    let cleanupTracked = tracked;
    if (command.protectIndex && old.size > 0) {
      let currentEntries: typeof entries;
      let staged: readonly TrackedEntry[];
      try {
        currentEntries = await trackedEntries({ repository: root, git: command.git }, 'HEAD');
        staged = indexedEntries(root, command.git);
      } catch {
        return refuse('Git state could not be read before cleaning reports.');
      }
      const cleanupLinks = [
        ...links,
        ...currentEntries.filter((e) => e.mode === '160000'),
        ...staged.filter((e) => e.mode === '160000'),
      ];
      const repoCache = new Map<string, 'clean' | 'repo' | 'unreadable'>();
      for (const path of old) {
        const full = command.cwd === '.' ? path : command.cwd + '/' + path;
        const nested = nestedRepositoryOf(root, full, cleanupLinks, repoCache);
        if (nested?.kind === 'unreadable')
          return refuse(`"${nested.path}" cannot be read, so another repository may lie there.`);
        if (nested?.kind === 'repo')
          return refuse(
            `The old report "${path}" belongs to another repository "${nested.path}". Keep reports outside other repositories.`,
          );
      }
      cleanupTracked = below(
        command.cwd,
        [
          ...new Set([
            ...currentEntries.filter((e) => e.mode !== '040000').map((e) => e.path),
            ...staged.map((e) => e.path),
          ]),
        ].sort(),
      );
    }
    const [kept] = trackedAmong([...old], cleanupTracked);
    if (kept !== undefined)
      return refuse(`Git tracks the file "${kept}" at the place of a report.`);
    for (const path of old)
      try {
        rmSync(join(folder, path), { force: true });
      } catch {
        return refuse(`the old report "${path}" cannot be deleted.`);
      }
  }

  const log = openSync(join(own, 'output'), 'ax');
  const output =
    !isCheck && command.reports === 'stdout' ? openSync(join(copies, '0'), 'wx') : null;
  let ran: Awaited<ReturnType<typeof start>> | undefined;
  try {
    if (command.file !== null && realpathSync.native(command.start) !== command.file)
      return refuse(`"${command.start}" leads to another program than when the run was planned.`);
    if (isCheck) {
      ran = await start(command, folder, fresh, null, log, null);
    } else {
      const destination = realpathSync.native(own);
      writeFileSync(proof, '', { flag: 'wx', mode: 0o600 });
      try {
        ran = await start(command, folder, fresh, proof, log, output);
      } finally {
        finishProof(own, destination, proof, values, ran?.exit ?? undefined);
      }
    }
  } catch (error) {
    return refuse(`${(error as Error).message}.`);
  } finally {
    closeSync(log);
    if (output !== null) closeSync(output);
  }

  if (isCheck) {
    if (ran.signal !== null || ran.exit === null)
      return finish(
        {
          refusal:
            ran.signal !== null
              ? `The check was stopped by signal ${ran.signal}.`
              : 'The check ended without an exit code.',
          exit: null,
          expected: 'none',
          reports: [],
          problems: [],
        },
        ran,
      );
    return finish({ expected: 'none', reports: [], problems: [] }, ran);
  }

  const check =
    command.format === 'junit-xml' || command.format === 'jest-json'
      ? worktreeCaseCheck({ repository: root, git: command.git })
      : null;
  if (check === 'unreadable') return finish({ refusal: cures.unknownWorktrees }, ran);
  // A nested checkout and the observations share one reading of the hashed bytes.
  const reader = reportReader(command.format);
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
      const collect = ran.exit === 0 && mayReportValues(command.format, bytes);
      if (reader && (check || collect)) {
        const sources = new Set<string>();
        try {
          const cases = reader(
            bytes,
            undefined,
            check ? sources : undefined,
            collect ? 'command' : undefined,
          );
          if (collect) values.cases(cases);
        } catch (error) {
          // The judge diagnoses unreadable copies. Their partial results never count.
          if (!(error instanceof UnreadableReport)) throw error;
          if (collect) values.unreadable();
          sources.clear();
        }
        const match = check?.(folder, sources);
        if (match === 'unreadable') return finish({ refusal: cures.unknownWorktrees }, ran);
        if (match) return finish({ refusal: cures.otherWorktree }, ran);
      }
      add(path, bytes);
    } catch (error) {
      problems.push(`The report "${path}" cannot be read: ${(error as Error).message}.`);
    }
  if (binaryPatterns.length > 0) {
    const binaryFiles = new Set<string>();
    const binaryUnread = new Set<string>();
    for (const pattern of binaryPatterns) {
      const search = await searchFiles(folder, pattern);
      for (const path of search.files) binaryFiles.add(path);
      for (const path of search.unreadable) binaryUnread.add(path);
    }
    for (const path of binaryUnread)
      if (!unread.has(path))
        problems.push(`"${path}" cannot be read, so a report that lies there is missing.`);
    problems.push(...missingGradleXmlProblems(binaryFiles, found.keys()));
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
