// `temrax verify check` (V1.296): runs configured test commands once on the checkout as it stands,
// sharing `createSlotStepRunner`, command resolution, report binding, cleanup patterns, and
// report judging with `verify run`. Proves nothing for a delivery and writes zero delivery records.
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { evidenceSettings, identifyStep } from '@temrax/core/evidence';
import { verifyExecutionSettings } from '@temrax/core/execution';
import { checkoutOf } from '@temrax/core/project-files';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { BasePlan } from '@temrax/schema/verify';
import { openSlots, type Slots } from '@temrax/slots';
import * as vc from '@temrax/verify';
import { temraxCommand } from './cli-name.ts';
import { notedSlots, ownCheckout, runningStep } from './checkout-owner.ts';
import { commandStack } from './commands/adapter.ts';
import { watchCommands, type CommandAnswer } from './commands/answer.ts';
import { formatFailureReasons, lastLinesBounded, sanitizeLines } from './commands/failure-text.ts';
import { reportReader } from './commands/formats/index.ts';
import { indexPath } from './commands/judge.ts';
import { below, moduleOf } from './commands/patterns.ts';
import { resolveConfiguredCommand } from './commands/profile.ts';
import { searchFiles, trackedAmong } from './commands/report-files.ts';
import { cleanupPatternsOf, indexedEntries, nestedRepositoryOf } from './commands/run-command.ts';
import { COMMAND_STACK, commandsOf, settingsProblem } from './commands/settings.ts';
import { worktreeSetup } from './worktree-setup.ts';
import { cures, runCure, withLeftRunning } from './cures.ts';
import { refusedBy } from './git-version.ts';
import type { Host } from './host.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { phpUnitFiles } from './phpunit-files.ts';
import { placesOf } from './places.ts';
import * as pyEnv from './python-env.ts';
import { pythonFolders, pythonPath } from './python-checkout.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { vitestFilesTracker, type VitestFilesTracker } from './vitest-files.ts';
import { isInstalledStack } from './stacks.ts';
import * as vp from './verify-plan.ts';
import { reportArguments, verificationReports } from './verify-reports.ts';
import { withGuardedSlots } from './verify-slots.ts';

export const VERIFY_CHECK_OPTIONS: OptionSpec = {
  '--repository': 'value',
  '--command': 'list',
  '--git': 'value',
  '--node': 'value',
  '--python': 'value',
  '--playwright': 'value',
};

type Status = 'passed' | 'red' | 'not_run';
type Cases = { passed: number; failed: number; skipped: number };
type Watch = ReturnType<typeof watchCommands>;
type CheckResult = {
  name: string;
  status: Status;
  durationMs: number;
  exit?: number | null;
  reason?: string;
  cases?: Cases;
  failed?: readonly string[];
  reasons?: CommandAnswer['reasons'];
  problems?: readonly string[];
  stillRunning?: CommandAnswer['stillRunning'];
  output?: string;
  reports?: readonly string[];
  hint?: string;
};
type Target = {
  name: string;
  preflight?: CheckResult;
  run?: {
    beforeRun?: () => Promise<CheckResult | null>;
    listing?: { cmd: Parameters<vc.SlotStepRunner['run']>[1]; report: string };
    cmd: Parameters<vc.SlotStepRunner['run']>[1];
    stdoutReport?: string;
    capture?: boolean;
    watch?: () => Watch;
    judge: (c: vc.ClassifiedRun, out: Buffer, ms: number, w?: Watch) => Promise<CheckResult>;
  };
};
type Ctx = {
  host: Host;
  repo: vc.GitRepository;
  cfg: vc.BaseConfiguration;
  head: string;
  selected: readonly string[];
  profile: vp.Profile;
  places: vp.OwnedPlaces;
  reportRoot: string;
  outputDir: string;
  vitestFiles?: VitestFilesTracker;
  vitestCounts: Map<string, number>;
};

const adapt = (h: string) =>
  h
    .replaceAll(
      'Otherwise repair the cause on your branch (or if the command in temrax.config.json is wrong, update temrax.config.json on the default branch first), commit, push and run Temrax again.',
      'Otherwise fix the cause or update temrax.config.json, then run "temrax verify check" again.',
    )
    .replaceAll(
      'Repair the cause, commit, push and run Temrax again.',
      'Fix the cause or update temrax.config.json, then run "temrax verify check" again.',
    )
    .replaceAll('Nothing was merged. ', '')
    .replaceAll('run Temrax again', 'run "temrax verify check" again');
const refuse = (code: string, msg: string): never => {
  throw new CliRefusal(code, msg);
};
const blocked = (name: string, reason: string, hint: string, durationMs = 0): Target => ({
  name,
  preflight: { name, status: 'not_run', durationMs, exit: null, reason, problems: [hint], hint },
});
const sub = (root: string, rel: string) => (rel === '.' ? root : join(root, ...rel.split('/')));

// 1. Working-tree config, tools, and HEAD + staged entries
interface TrackedState {
  readonly paths: readonly string[];
  readonly links: readonly vc.TrackedEntry[];
}

async function trackedAndStaged(repo: vc.GitRepository, head: string): Promise<TrackedState> {
  const fromHead = await vc.trackedEntries(repo, head);
  let staged: readonly vc.TrackedEntry[];
  try {
    staged = indexedEntries(repo.repository, repo.git);
  } catch {
    refuse('source_unavailable', 'Git index could not be read.');
  }
  const paths = [
    ...new Set([
      ...fromHead.filter((e) => e.mode !== '040000').map((e) => e.path),
      ...staged!.map((e) => e.path),
    ]),
  ].sort();
  const links = [
    ...fromHead.filter((e) => e.mode === '160000'),
    ...staged!.filter((e) => e.mode === '160000'),
  ];
  return { paths, links };
}

function readWorkingConfig(repoDir: string): vc.BaseConfiguration {
  const file = join(repoDir, 'temrax.config.json');
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) refuse('source_unavailable', `No temrax.config.json. Run "${temraxCommand('init')}".`);
  if (!st!.isFile() || dirname(realpathSync.native(file)) !== realpathSync.native(repoDir))
    refuse('configuration_refused', 'temrax.config.json must be a regular file in checkout root.');
  let config;
  try {
    config = resolveConfig({
      project: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        readFileSync(file),
      ),
    });
  } catch (e) {
    if (e instanceof ConfigRefusal || e instanceof TypeError)
      throw new CliRefusal(
        'configuration_refused',
        'Invalid temrax.config.json.',
        e instanceof ConfigRefusal ? e.issue : undefined,
      );
    throw e;
  }
  const settings = evidenceSettings(config);
  const { adapter, checks } = settings.stack;
  if (!isInstalledStack(adapter)) refuse('adapter_unknown', `Adapter "${adapter}" not installed.`);
  if (adapter !== 'node' && (checks ?? []).length > 0)
    refuse('checks_unsupported', 'checks requires node adapter.');
  const problem = settingsProblem(settings.stack);
  if (problem) refuse(problem.stop, `temrax.config.json cannot be checked (${problem.stop}).`);
  return {
    config,
    settings,
    digest: createHash('sha256').update(vc.canonicalJson(config)).digest('hex'),
  };
}

function parseTools(host: Host, repoDir: string, options: ParsedOptions) {
  const tools = new Map<string, vc.ToolCommand>([['node', { executable: host.node, args: [] }]]);
  for (const [key, flag] of [
    ['node', '--node'],
    ['playwright', '--playwright'],
  ] as const) {
    const v = options.value(flag);
    if (v === undefined) continue;
    const p = hostPath(host, v, flag);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st?.isFile() && !st?.isSymbolicLink()) refuse('invalid_option', `${flag} names no file`);
    tools.set(key, { executable: p, args: [] });
  }
  const py = options.value('--python');
  if (py === undefined) return tools;
  try {
    const ok = pyEnv.checkedPythonEnvironment(
      repoDir,
      hostPath(host, py, '--python'),
      host.platform,
    );
    const f = ok.files.length ? { files: ok.files } : {};
    tools.set('python', { executable: ok.executable, args: [], ...f });
  } catch (e) {
    if (e instanceof CliRefusal) refuse('invalid_option', '--python names no trusted python');
    throw e;
  }
  return tools;
}

const SIGNAL_NAMES: Readonly<Record<number, string>> = {
  4: 'SIGILL',
  6: 'SIGABRT',
  7: 'SIGBUS',
  8: 'SIGFPE',
  9: 'SIGKILL',
  11: 'SIGSEGV',
};

function readTailBytes(path: string, limit: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, limit);
    const buf = Buffer.allocUnsafe(len);
    const read = len > 0 ? readSync(fd, buf, 0, len, size - len) : 0;
    return read === len ? buf : buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function diagnoseOutput(
  name: string,
  a: CommandAnswer | undefined,
  plat: NodeJS.Platform,
): string | null {
  let text = '';
  if (a?.output) {
    try {
      text = new TextDecoder('utf-8', { fatal: false }).decode(readTailBytes(a.output, 64 * 1024));
    } catch {
      /* fall back to problems */
    }
  }
  if (!text && a?.problems.length) text = a.problems.join('\n');
  if (!text) return null;
  const lines = sanitizeLines(text);
  const fatalRe =
    /(?:Fatal Python error:[^\n]*|Segmentation fault[^\n]*|Aborted\s*\(core dumped\)[^\n]*|Bus error[^\n]*|panic:[^\n]*|thread '[^']*' panicked at[^\n]*)/iu;
  const fatalIdx = lines.findIndex((l) => fatalRe.test(l));
  const sig =
    plat !== 'win32' && a?.exit !== null && a?.exit !== undefined && a.exit >= 129 && a.exit <= 192
      ? SIGNAL_NAMES[a.exit - 128]
      : undefined;
  if (fatalIdx >= 0 || sig) {
    const parts: string[] = [];
    if (fatalIdx >= 0) {
      const m = fatalRe.exec(lines[fatalIdx]!);
      parts.push((m ? m[0] : lines[fatalIdx]!).trim());
    }
    const start = fatalIdx >= 0 ? fatalIdx + 1 : 0;
    const frames: string[] = [];
    for (let i = start; i < lines.length && frames.length < 2; i += 1) {
      const t = lines[i]!.trim();
      if (
        /^File "/u.test(t) &&
        !/site-packages[/\\](?:_pytest|pluggy)|<frozen |node:internal\//u.test(t)
      )
        frames.push(t);
    }
    parts.push(...frames);
    const ext = lines.find((l) => /^Extension modules:/u.test(l.trim()))?.trim();
    if (ext) parts.push(ext);
    const why = parts.length ? `: ${parts.join(' · ').slice(0, 360)}` : '';
    const code = `${a?.exit ?? '?'}${sig ? `, ${sig}` : ''}`;
    const saved = a?.output ? ` Full output: "${a.output}".` : '';
    return `Command "${name}" crashed (exit ${code})${why}.${saved}`;
  }
  const specific = lines.find((l) =>
    /(?:^E\s+)?\b(?:ModuleNotFoundError|ImportError):/u.test(l.trim()),
  );
  if (specific) {
    const headline = specific.trim().replace(/^E\s+/u, '');
    return `Command "${name}" failed (exit ${a?.exit ?? '?'}): ${headline.slice(0, 240)}. Fix the cause or update temrax.config.json, then run "temrax verify check" again.`;
  }
  const errIdx = lines.findIndex((l) =>
    /\b(?:ECONNREFUSED|ENOENT|Cannot open display|Failed to open display|command not found|not recognized as an internal or external command)\b|^ERROR collecting /iu.test(
      l.trim(),
    ),
  );
  if (errIdx >= 0) {
    let headline = lines[errIdx]!.trim();
    if (/^ERROR collecting /iu.test(headline)) {
      const cause = lines
        .slice(errIdx + 1, errIdx + 20)
        .map((l) => l.trim())
        .find((l) => /\b(?:ModuleNotFoundError|ImportError|SyntaxError|NameError):/u.test(l));
      if (cause) headline = `${headline} — ${cause.replace(/^E\s+/u, '')}`;
    }
    return `Command "${name}" failed (exit ${a?.exit ?? '?'}): ${headline.slice(0, 240)}. Fix the cause or update temrax.config.json, then run "temrax verify check" again.`;
  }
  return null;
}

// 2. Outcome judging, setup hints, and terminal formatting
function notRunHint(
  name: string,
  reason: string,
  a: CommandAnswer | undefined,
  p: NodeJS.Platform,
) {
  if (reason === 'timed_out') return `Command "${name}" timed out. Check temrax.config.json.`;
  if (reason === 'interrupted') return `Command "${name}" was interrupted before it finished.`;
  if (reason === 'end_unconfirmed')
    return `Command "${name}" may still have a running process, so Temrax stopped before running the remaining commands; run "temrax doctor" to inspect the held slot before trying again.`;
  if (reason === 'report_tracked' && a?.problems.length) {
    if (/belongs to (?:submodule|another repository)/u.test(a.problems[0]!))
      return `${a.problems[0]} Keep reports outside other repositories or write reports to "{reports}", then run "temrax verify check" again.`;
    return `${a.problems[0]} Narrow the report pattern in temrax.config.json or write reports to "{reports}", or inspect the file and untrack it only if it is a disposable generated report, then run "temrax verify check" again.`;
  }
  if (reason === 'no_tests') return `Command "${name}" ran 0 tests. Check temrax.config.json.`;
  if (reason === 'command_failed') {
    const diagnosed = diagnoseOutput(name, a, p);
    if (diagnosed) return diagnosed;
    if (a?.exit && !a.problems.length)
      return `Command "${name}" exited with code ${a.exit}.${a.output ? ` Full output: "${a.output}".` : ''}`;
  }
  const k = a?.exit === 0 ? 'no_results' : 'red_evidence';
  const c1 = a ? runCure(k, [], [a], [], [], null, null, p) : null;
  const cure = c1 ?? (a ? runCure('no_results', [], [a], [], [], null, null, p) : null);
  return cure ? adapt(cure) : `Command "${name}" wrote no valid test report.`;
}

function judgeResult(...run: Parameters<typeof judgedRun>): CheckResult {
  const result = judgedRun(...run);
  // A command that ran and did not pass may have left something running.
  if (result.status !== 'passed' && result.reason !== 'launch_failed')
    result.hint = withLeftRunning(result.hint);
  return result;
}

function judgedRun(
  name: string,
  c: vc.ClassifiedRun,
  cases: Cases | null,
  a: CommandAnswer | undefined,
  ms: number,
  plat: NodeJS.Platform,
  repo: vc.GitRepository,
  cwd: string,
): CheckResult {
  const ended = c.outcome === 'ended' && c.cancel === null;
  const ok = cases && !cases.failed && cases.passed > 0 && (a?.exit ?? 0) === 0;
  if (ended && c.exit === 0 && ok) return { name, status: 'passed', durationMs: ms, cases };
  const res: CheckResult = { name, status: 'not_run', durationMs: ms, exit: a?.exit ?? c.exit };
  if (a?.problems.length) res.problems = a.problems;
  if (a?.output) res.output = a.output;
  if (ended && ((cases?.failed ?? 0) > 0 || a?.failed.length)) {
    const w = a?.reasons?.length ? '"reasons"' : a?.reports?.length ? '"reports"' : '"output"';
    const where = a?.reasons?.length || a?.reports?.length || a?.output ? w : '"failed"';
    const gap = a?.problems?.length ? ' Incomplete reports (see "problems").' : '';
    if (a?.reasons) res.reasons = a.reasons;
    if (a?.reports) res.reports = a.reports;
    const redCases = cases ?? { passed: 0, failed: a!.failed.length, skipped: 0 };
    const setup = worktreeSetup(repo, cwd, a?.reasons);
    res.hint = `Command "${name}" ran and reported failing tests — the command itself works; check whether they already fail today or need a local build, service, or fix. See ${where} in the JSON output.${gap}`;
    if (setup) res.hint += ` ${setup}`;
    return Object.assign(res, { status: 'red' as const, cases: redCases, failed: a?.failed ?? [] });
  }
  const trackedProblem = (a?.problems ?? []).some((x) =>
    /Git tracks the file|belongs to (?:submodule|another repository)/u.test(x),
  );
  const zero = (a?.problems ?? []).some((x) => /name no test\.|No test ran:/u.test(x));
  let reason = trackedProblem
    ? 'report_tracked'
    : zero || c.exit === 0
      ? 'no_tests'
      : 'command_failed';
  if (c.outcome === 'end_unconfirmed') reason = 'end_unconfirmed';
  else if (c.cancel === 'runtime_limit') reason = 'timed_out';
  else if (c.cancel !== null) reason = 'interrupted';
  else if (c.outcome !== 'ended') reason = 'launch_failed';
  if (a?.stillRunning.length) res.stillRunning = a.stillRunning;
  return Object.assign(res, { reason, hint: notRunHint(name, reason, a, plat) });
}

function preflightTarget(cmd: TestCommandConfig, err: vp.PlanStopped | CliRefusal): Target {
  if (err instanceof CliRefusal) return blocked(cmd.name, err.code, adapt(err.message));
  const raw = typeof err.detail['hint'] === 'string' ? err.detail['hint'] : null;
  const { stop, detail: d } = err;
  let hint = raw ? adapt(raw) : `Command "${cmd.name}" refused (${stop}).`;
  if (stop === 'tool_missing')
    hint = `${raw ?? cures.notOnPath(cmd.tool)} Or update "${cmd.name}" in temrax.config.json.`;
  else if (stop === 'report_tracked') {
    const trackedPath = String(d['path'] ?? '');
    const nestedRepo = typeof d['repository'] === 'string' ? d['repository'] : null;
    hint = nestedRepo
      ? `Temrax did not run "${cmd.name}" because ${JSON.stringify(trackedPath)} belongs to another repository "${nestedRepo}", which matches its report cleanup pattern (${String(d['files'] ?? '')}). Keep reports outside other repositories or write reports to "{reports}", then run "temrax verify check" again.`
      : `Temrax did not run "${cmd.name}" because Git tracks ${JSON.stringify(trackedPath)}, which matches its report cleanup pattern (${String(d['files'] ?? '')}). Narrow the report pattern in temrax.config.json or write reports to "{reports}", or inspect the file and untrack it only if it is a disposable generated report, then run "temrax verify check" again.`;
  } else if (stop === 'folder_missing')
    hint = `Folder "${String(d['folder'] ?? cmd.cwd ?? '.')}" has no tracked files.`;
  return blocked(cmd.name, stop, hint);
}

function formatLine(e: CheckResult): string {
  if (e.status === 'passed')
    return `PASS    ${e.name}: ${e.cases?.passed ?? 0} passed${e.cases?.skipped ? `, ${e.cases.skipped} skipped` : ''}`;
  if (e.status !== 'red') return `NOT RUN ${e.name} (${e.reason ?? 'failed'}): ${e.hint ?? ''}`;
  const head = `RED     ${e.name}: ${e.cases?.failed ?? 0} failed (${e.hint ?? ''})`;
  const ls = (e.reasons?.[0]?.reason ?? '').split(/\r?\n/u).filter((l) => l.trim());
  const strong = /\b(?:ECONNREFUSED|ENOENT|ModuleNotFoundError|ImportError)\b/iu;
  const re =
    /\b(?:AssertionError|TypeError|ReferenceError)\b|^\s*(?:error|panic|assertion|failed|exception)\b/iu;
  const line = (ls.find((l) => strong.test(l)) ?? ls.find((l) => re.test(l)) ?? ls[0])?.trim();
  return line ? `${head}\n        ${line.slice(0, 160)}` : head;
}

// 3. Target preparation (command & built-in stacks) and unified execution
function pickSelected<T>(items: readonly T[], names: readonly string[], label: (x: T) => string) {
  if (!names.length) return [...items];
  const known = new Set(items.map(label));
  for (const n of names) if (!known.has(n)) refuse('invalid_option', `Unknown --command "${n}".`);
  return items.filter((item) => names.includes(label(item)));
}

async function checkCleanupSafe(repoDir: string, cmd: TestCommandConfig, state: TrackedState) {
  const cwd = cmd.cwd ?? '.';
  const prefix = cwd === '.' ? '' : `${cwd.replace(/\/+$/u, '')}/`;
  const repoRel = (path: string) => `${prefix}${path}`;
  const own = below(cwd, state.paths);
  const folder = sub(repoDir, cwd);
  const repoCache = new Map<string, 'clean' | 'repo' | 'unreadable'>();
  for (const files of cleanupPatternsOf(cmd.reports)) {
    const direct = own.find((path) => moduleOf(files, path) !== null);
    if (direct)
      throw new vp.PlanStopped('report_tracked', {
        command: cmd.name,
        files,
        path: repoRel(direct),
      });
    const { files: onDisk, unreadable } = await searchFiles(folder, files);
    if (unreadable.length) refuse('source_unavailable', `"${unreadable[0]}" cannot be read.`);
    for (const path of onDisk) {
      const full = repoRel(path);
      const nested = nestedRepositoryOf(repoDir, full, state.links, repoCache);
      if (nested?.kind === 'unreadable')
        refuse(
          'source_unavailable',
          `"${nested.path}" cannot be read, so another repository may lie there.`,
        );
      if (nested?.kind === 'repo')
        throw new vp.PlanStopped('report_tracked', {
          command: cmd.name,
          files,
          path: full,
          repository: nested.path,
        });
    }
    const [hit] = trackedAmong(onDisk, own);
    if (hit)
      throw new vp.PlanStopped('report_tracked', {
        command: cmd.name,
        files,
        path: repoRel(hit),
      });
  }
}

function makeTarget(
  x: Ctx,
  name: string,
  tool: vc.ToolCommand,
  cwd: string,
  req: Parameters<typeof reportArguments>[1],
  hooks: Pick<NonNullable<Target['run']>, 'beforeRun' | 'listing' | 'capture' | 'watch' | 'judge'>,
  envOverride?: Readonly<Record<string, string>>,
): Target {
  const bound = reportArguments(x.reportRoot, req);
  if (!bound || !req.report) return blocked(name, 'report_binding_failed', 'Report path refused.');
  const file = sub(x.reportRoot, req.report.path);
  mkdirSync(dirname(file), { recursive: true });
  const args = [...tool.args, ...bound];
  const env = envOverride ?? x.profile.environment;
  const cmd = { executable: tool.executable, args, cwd, env, inherit: false as const };
  const stdout = req.report.stdout ? { stdoutReport: file } : {};
  return { name, run: { cmd, ...stdout, ...hooks } };
}

async function commandTargets(x: Ctx, treeId: string): Promise<Target[]> {
  const cmds = pickSelected(commandsOf(x.cfg.settings.stack), x.selected, (c) => c.name);
  const state = await trackedAndStaged(x.repo, x.head);
  if (!x.selected.length) x.vitestFiles = vitestFilesTracker(x.repo.repository, cmds, state.paths);
  const evHead = {
    protocol: 'temrax-stack' as const,
    version: 2 as const,
    tree: treeId,
    operation: 'evidence' as const,
  };
  const targets: Target[] = [];
  for (const command of cmds) {
    let tool: vc.ToolCommand;
    try {
      await checkCleanupSafe(x.repo.repository, command, state);
      const args = { host: x.host, candidate: x.repo, command, head: x.head, tree: state.paths };
      tool = resolveConfiguredCommand({
        ...args,
        environment: x.profile.environment,
        state: x.places.root,
        allowWorkingTreeIgnore: true,
        protectIndex: true,
      });
    } catch (e) {
      if (e instanceof vp.PlanStopped || e instanceof CliRefusal) {
        targets.push(preflightTarget(command, e));
        continue;
      }
      throw e;
    }
    const beforeRun = async (): Promise<CheckResult | null> => {
      try {
        const currentHead = await vc.resolveCommit(x.repo, 'HEAD');
        if (!currentHead)
          return blocked(
            command.name,
            'head_unresolved',
            'Create at least one commit before "temrax verify check".',
          ).preflight!;
        const currentState = await trackedAndStaged(x.repo, currentHead);
        await checkCleanupSafe(x.repo.repository, command, currentState);
        return null;
      } catch (e) {
        if (e instanceof vp.PlanStopped || e instanceof CliRefusal)
          return preflightTarget(command, e).preflight!;
        if (e instanceof vc.VerifyRefusal)
          return blocked(command.name, 'source_unavailable', 'Git state could not be read.')
            .preflight!;
        throw e;
      }
    };
    const files =
      !x.selected.length && cmds.length === 1
        ? phpUnitFiles(x.repo.repository, command, state.paths)
        : undefined;
    const step = identifyStep(vc.commandStep(command.name));
    const report = indexPath(command.name);
    const qual = { outcome: 'qualified' as const, reason: null };
    const req = { step, qualification: qual, report: { path: report, stdout: false } };
    const onLine = (l: string) => x.host.output('stderr', Buffer.from(`${l}\n`));
    const watch = () => watchCommands(x.reportRoot, [command], onLine, () => runningStep(x.places));
    const judge: NonNullable<Target['run']>['judge'] = async (c, _out, ms, w) => {
      const input = { step, report, exit: c.outcome === 'ended' ? c.exit : null };
      const ev = commandStack([command], x.reportRoot).answer({ ...evHead, input });
      const cases = ev.outcome === 'answered' ? ev.output.cases : null;
      const ended = c.outcome === 'ended' && c.cancel === null && c.exit === 0;
      const ok = ended && Boolean(cases?.passed && !cases.failed);
      const onCaseFile =
        ok && (files || x.vitestFiles)
          ? (file: string | undefined, name: string) => {
              files?.record(file);
              x.vitestFiles?.record(file, name);
            }
          : undefined;
      const ans = w?.answer({
        folder: x.outputDir,
        passed: ok ? new Set([command.name]) : new Set(),
        ...(onCaseFile ? { onCaseFile } : {}),
      }).commands?.[0];
      const result = judgeResult(
        command.name,
        c,
        cases,
        ans,
        ms,
        x.host.platform,
        x.repo,
        command.cwd ?? '.',
      );
      if (result.status === 'passed' && cases && ans && !ans.problems.length) {
        if (files) {
          const hint = files.notice(cases.passed + cases.skipped);
          if (hint) result.hint = hint;
        }
        if (x.vitestFiles) x.vitestCounts.set(command.name, cases.passed + cases.skipped);
      }
      return result;
    };
    targets.push(
      makeTarget(x, command.name, tool, x.repo.repository, req, { beforeRun, watch, judge }),
    );
  }
  return targets;
}

async function builtInTargets(x: Ctx, treeId: string): Promise<Target[]> {
  const stack = x.cfg.settings.stack.adapter;
  const tools = new Map(x.profile.tools);
  if (stack === 'python') {
    try {
      if (!tools.has('python')) {
        const o = {
          allowFlagHint: true,
          head: x.head,
          allowWorkingTreeIgnore: true,
        };
        const { environment: e, platform: p } = x.host;
        const py = pyEnv.resolvePythonEnvironment(x.repo, e, p, o);
        const files = py.files.length ? { files: py.files } : {};
        tools.set('python', { executable: py.executable, args: [], ...files });
      }
    } catch (e) {
      if (e instanceof CliRefusal) return [blocked('pytest', e.code, adapt(e.message))];
      throw e;
    }
  }
  const stepEnv =
    stack === 'python'
      ? {
          ...x.profile.environment,
          ...pythonPath(
            x.profile.environment,
            pythonFolders(x.repo, tools.get('python')!.executable, x.profile.environment),
          ),
          PYTHONDONTWRITEBYTECODE: '1',
        }
      : x.profile.environment;
  const profile: vp.Profile = { environment: stepEnv, tools };
  const opts = { profile, places: x.places, reportRoot: x.reportRoot };
  const adapter = vp.installedAdapter(x.host, x.repo, x.cfg, treeId, opts);
  const affected = await adapter.affected(await vc.treePaths(x.repo, x.head));
  const groups = affected.outcome === 'answered' ? affected.output.groups : [];
  if (!groups.length)
    return [
      blocked(stack, 'adapter_refused', stack === 'node' ? cures.noNodeTest : cures.noPythonTest),
    ];
  const stepsAns = await adapter.steps(groups);
  if (stepsAns.outcome !== 'answered')
    return [blocked(stack, 'adapter_refused', cures.testsUnread)];
  const entries = stepsAns.output.steps.map((e) => ({ ...e, step: identifyStep(e.step) }));
  const chosen = pickSelected(entries, x.selected, (e) => e.step.label);
  const plan = { steps: chosen.map((e) => e.step) } as Pick<BasePlan, 'steps'> as BasePlan;
  const bound = vp.boundLaunchers(x.repo.repository, plan, tools);
  return chosen.map((entry) => {
    const { step } = entry;
    const tool = tools.get(step.command.tool) ?? bound.launchers.get(step.command.tool);
    if (!tool)
      return blocked(step.label, 'tool_unresolved', cures.notInstalled([step.command.tool]));
    const req = { step, qualification: entry.qualification, report: entry.report };
    const judge: NonNullable<Target['run']>['judge'] = async (c, buf, ms) => {
      const ev =
        c.outcome === 'ended' ? await adapter.evidence(step, entry.report!.path, c.exit) : null;
      const cases = ev?.outcome === 'answered' ? ev.output.cases : null;
      const passedOk =
        c.outcome === 'ended' &&
        c.cancel === null &&
        c.exit === 0 &&
        Boolean(cases?.passed && !cases.failed);
      let output: string | undefined;
      if (!passedOk && buf.length > 0) {
        try {
          mkdirSync(x.outputDir, { recursive: true, mode: 0o700 });
          const safe = step.label.replace(/[^A-Za-z0-9._-]+/gu, '-');
          output = join(x.outputDir, `output-${safe}.log`);
          writeFileSync(output, buf, { mode: 0o600 });
        } catch {
          output = undefined;
        }
      }
      const failed: string[] = [];
      let reasons: CommandAnswer['reasons'];
      if (cases?.failed) {
        try {
          const reader = reportReader('junit-xml');
          const rawMessages = new Map<number, string>();
          const read = reader
            ? reader(readFileSync(sub(x.reportRoot, entry.report!.path)), (idx, msg) =>
                rawMessages.set(idx, msg),
              )
            : [];
          const entries: { index: number; name: string; message: string }[] = [];
          for (let i = 0; i < read.length; i += 1) {
            if (read[i]!.outcome !== 'failed') continue;
            const pos = failed.length;
            if (pos < 20) failed.push(read[i]!.id);
            const msg = rawMessages.get(i);
            if (msg && pos < 20) entries.push({ index: pos, name: read[i]!.id, message: msg });
          }
          const formatted = formatFailureReasons(entries);
          if (formatted.length > 0) reasons = formatted;
        } catch {
          /* fall back to saved output */
        }
      }
      const tail = lastLinesBounded(buf);
      const first =
        c.outcome === 'ended' && c.exit !== 0 ? `Ended with exit ${c.exit}.` : 'No passing tests.';
      const problems = cases?.failed ? [] : [first, ...(tail ? [tail] : [])];
      const ans: CommandAnswer = {
        name: step.label,
        exit: c.exit,
        failed,
        ...(reasons ? { reasons } : {}),
        flaky: [],
        problems,
        stillRunning: [],
        ...(output ? { output } : {}),
      };
      return judgeResult(step.label, c, cases, ans, ms, x.host.platform, x.repo, step.command.cwd);
    };
    let listing: NonNullable<Target['run']>['listing'];
    if (entry.listing) {
      const listTool = tools.get(entry.listing.tool) ?? bound.launchers.get(entry.listing.tool);
      if (!listTool)
        return blocked(step.label, 'tool_unresolved', cures.notInstalled([entry.listing.tool]));
      const listReport = sub(x.reportRoot, entry.listing.report);
      mkdirSync(dirname(listReport), { recursive: true });
      listing = {
        cmd: {
          executable: listTool.executable,
          args: [...listTool.args, ...entry.listing.args],
          cwd: sub(x.repo.repository, entry.listing.cwd),
          env: stepEnv,
          inherit: false as const,
        },
        report: listReport,
      };
    }
    const cwd = sub(x.repo.repository, step.command.cwd);
    return makeTarget(x, step.label, tool, cwd, req, { listing, capture: true, judge }, stepEnv);
  });
}

async function runTargets(
  targets: readonly Target[],
  slots: Slots,
  signal: AbortSignal,
  plat: NodeJS.Platform,
) {
  const runner = vc.createSlotStepRunner({ slots, signal });
  const commands: CheckResult[] = [];
  let released = true;
  try {
    for (const target of targets) {
      if (signal.aborted) break;
      if (target.preflight) {
        commands.push(target.preflight);
        continue;
      }
      const spec = target.run!;
      const t0 = Date.now();
      const acq = await runner.acquire({ window: false, label: 'verify-check' });
      if (acq === null) {
        const raw = runner.lastAcquireRefusal?.code ?? 'slot_refused';
        const reason = raw === 'cancelled' ? 'interrupted' : raw;
        commands.push(
          blocked(
            target.name,
            reason,
            notRunHint(target.name, reason, undefined, plat),
            Date.now() - t0,
          ).preflight!,
        );
        break;
      }
      if (spec.beforeRun) {
        const stopped = await spec.beforeRun();
        if (stopped) {
          commands.push({ ...stopped, durationMs: Date.now() - t0 });
          continue;
        }
      }
      if (spec.listing) {
        const listOut: Buffer[] = [];
        const lc = await runner.run(acq.hold, spec.listing.cmd, {
          output(ch: 'stdout' | 'stderr', b: Buffer) {
            if (ch === 'stdout') listOut.push(b);
          },
        });
        if (lc.outcome === 'ended' && lc.cancel === null && lc.exit === 0)
          writeFileSync(spec.listing.report, Buffer.concat(listOut));
        else if (signal.aborted || lc.outcome === 'end_unconfirmed' || lc.cancel === 'requested') {
          commands.push(await spec.judge(lc, Buffer.concat(listOut), Date.now() - t0));
          break;
        }
      }
      const stdout: Buffer[] = [];
      const out: Buffer[] = [];
      let bytes = 0;
      const sink =
        spec.stdoutReport || spec.capture
          ? {
              output(ch: 'stdout' | 'stderr', b: Buffer) {
                if (ch === 'stdout' && spec.stdoutReport) stdout.push(b);
                if (spec.capture && bytes < 1024 * 1024) {
                  out.push(b.subarray(0, 1024 * 1024 - bytes));
                  bytes += b.length;
                }
              },
            }
          : undefined;
      const watch = spec.watch?.();
      let c: vc.ClassifiedRun;
      try {
        c = await runner.run(acq.hold, spec.cmd, sink);
        if (spec.stdoutReport && c.outcome === 'ended')
          writeFileSync(spec.stdoutReport, Buffer.concat(stdout));
        commands.push(await spec.judge(c, Buffer.concat(out), Date.now() - t0, watch));
      } finally {
        watch?.[Symbol.dispose]();
      }
      if (signal.aborted || c.outcome === 'end_unconfirmed' || c.cancel === 'requested') break;
    }
  } finally {
    released = await runner.release();
  }
  return { commands, released, locked: runner.locked, releases: runner.releases };
}

function findCheckout(host: Host, options: ParsedOptions): string {
  const given = options.value('--repository');
  if (given !== undefined) return hostPath(host, given, '--repository');
  try {
    const found = checkoutOf(process.cwd());
    if (found !== null) return found;
  } catch {
    /* refused below */
  }
  return refuse(
    'checkout_refused',
    `Run in a Git checkout or use "${temraxCommand('verify check --repository <dir>')}".`,
  );
}

// 4. CLI entry point
export async function verifyCheck(
  host: Host,
  options: ParsedOptions,
  seams?: { readonly slots?: Slots },
): Promise<ExitCode> {
  const repository = findCheckout(host, options);
  const git = gitExecutable(host, options);
  const repo: vc.GitRepository = { repository, git };
  let head: string | null;
  try {
    const keys = await vc.untrustedConfigurationKeys(repo);
    if (keys.length) refuse('unsafe_git_configuration', cures.gitSettings(keys));
    head = await vc.resolveCommit(repo, 'HEAD');
  } catch (e) {
    if (e instanceof vc.VerifyRefusal) throw refusedBy(e, git, 'verification refused');
    throw e;
  }
  const cfg = readWorkingConfig(repository);
  const env = vp.stepEnvironment(host.platform, host.environment, cfg.settings.stack.environment);
  if (!env) refuse('environment_ambiguous', 'step environment variable given twice');
  const tools = parseTools(host, repository, options);
  if (!head) refuse('head_unresolved', 'Create at least one commit before "temrax verify check".');

  const selected = options.values('--command');
  const stateRoot = placesOf(host.home).state;
  const execCfg = verifyExecutionSettings(cfg.config);
  const outputDir = join(stateRoot, 'verify', 'check-output', randomBytes(8).toString('hex'));
  const stack = cfg.settings.stack.adapter;

  let vitestNotice: string | undefined;
  const { result: exec, interrupted } = await ownCheckout(host, repository, async (places) => {
    using reports = verificationReports(host);
    const reportRoot = reports.open(places.reports);
    const raw =
      seams?.slots ??
      notedSlots(openSlots({ stateRoot, settings: execCfg }), places, execCfg.slots.stateDir);
    return withGuardedSlots(raw, async (slots, signal) => {
      if (signal.aborted) return runTargets([], slots, signal, host.platform);
      const treeId = await vc.treeOf(repo, head!);
      const x: Ctx = {
        host,
        repo,
        cfg,
        head: head!,
        selected,
        profile: { environment: env!, tools },
        places,
        reportRoot,
        outputDir,
        vitestCounts: new Map(),
      };
      const targets =
        stack === COMMAND_STACK ? await commandTargets(x, treeId) : await builtInTargets(x, treeId);
      const ran = await runTargets(targets, slots, signal, host.platform);
      vitestNotice = x.vitestFiles?.notice(x.vitestCounts);
      return ran;
    });
  });

  const { commands } = exec;
  const cases: Cases = { passed: 0, failed: 0, skipped: 0 };
  const counts = { commands: commands.length, passed: 0, red: 0, notRun: 0, cases };
  for (const c of commands) {
    counts[c.status === 'not_run' ? 'notRun' : c.status] += 1;
    cases.passed += c.cases?.passed ?? 0;
    cases.failed += c.cases?.failed ?? 0;
    cases.skipped += c.cases?.skipped ?? 0;
  }
  const releaseRefused = !exec.released || exec.releases.length > 0;
  const bad = interrupted || releaseRefused || exec.locked.length > 0 || !counts.commands;
  const outcome: Status = bad || counts.notRun > 0 ? 'not_run' : counts.red > 0 ? 'red' : 'passed';
  const exit: ExitCode = outcome === 'passed' ? EXIT.passed : EXIT.domainBlocked;
  const n = counts.commands;
  const noun = n === 1 ? 'command' : 'commands';
  const extra: string[] = [];
  if (counts.passed > 0) extra.push(`${counts.passed} passed`);
  if (counts.red > 0) extra.push(`${counts.red} reported failing tests`);
  const detail = extra.length ? `; ${extra.join(', ')}` : '';
  let lead = `${counts.notRun} of ${n} configured ${noun} did not run${detail}. See the reason and hint for each command.`;
  if (interrupted) lead = 'Setup check was interrupted before finishing.';
  else if (commands.some((c) => c.reason === 'end_unconfirmed'))
    lead =
      'Temrax could not confirm that the test process exited, so the test slot stays locked; run "temrax doctor" to inspect it.';
  else if (releaseRefused || exec.locked.length > 0)
    lead =
      'Temrax could not confirm release of the test slot; run "temrax doctor" to inspect the slot state.';
  else if (outcome === 'passed')
    lead = `${cases.passed === 1 ? '1 test' : `${cases.passed} tests`} ran and passed${n === 1 ? '' : ` across ${n} commands`}. Checks only configured commands.`;
  else if (outcome === 'red')
    lead =
      counts.passed > 0
        ? `${counts.passed} of ${n} configured ${noun} passed; ${counts.red} ran and reported failing tests (the test command ran; check whether they already fail today or need a local build, service, or fix).`
        : `${counts.red} of ${n} configured ${noun} ran and reported failing tests (the test command ran; check whether they already fail today or need a local build, service, or fix).`;
  const proofNote =
    outcome === 'passed'
      ? 'This is not a delivery proof; run "temrax verify run" or "temrax deliver" to prove a delivery.'
      : 'This is not a delivery proof.';
  const note = outcome === 'passed' ? (commands[0]?.hint ?? vitestNotice) : undefined;
  const message = [lead, note, proofNote].filter(Boolean).join(' ');
  host.write(
    JSON.stringify({
      command: 'verify',
      operation: 'check',
      exit,
      outcome,
      provesDelivery: false,
      stack,
      configSource: 'working-tree',
      ...(interrupted ? { interrupted: true } : {}),
      ...(releaseRefused ? { releaseRefused: true } : {}),
      counts,
      message,
      commands,
    }),
  );
  host.terminal?.()?.show([...commands.map(formatLine), message].join('\n'));
  return exit;
}
