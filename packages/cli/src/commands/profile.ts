// Turns the test commands of the base configuration into tools of the environment profile, after
// every check that needs no run (`docs/design/test-commands.md`, "Refusals before anything runs").
// The profile binds the whole command: a plan approved for one command never runs another.
import { lstatSync, realpathSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { programOnPath as findProgram } from '@temrax/core/project-files';
import type { PlanBinding } from '@temrax/schema/verify';
import type { TestCommandConfig } from '@temrax/schema/config';
import {
  commandTool,
  expectedCommandPlan,
  recordDigest,
  selectCommands,
  treeOf,
  readCommandChange,
  enforcingCovers,
  resolveCommit,
  treePaths,
  type BaseConfiguration,
  type CommandSelection,
  type GitRepository,
  type ToolCommand,
} from '@temrax/verify';
import { nonExecutableWrapperNotes } from '../wrapper-mode-note.ts';
import { cures } from '../cures.ts';
import type { Host } from '../host.ts';
import { CliRefusal } from '../outcome.ts';
import { checkPythonCheckout } from '../python-checkout.ts';
import {
  checkedPathPython,
  isLinkedWorktree,
  resolveOptionalPythonEnvironment,
  resolvePythonEnvironment,
  runsPytest,
} from '../python-env.ts';
import { PlanStopped, stepEnvironment, type Profile } from '../verify-plan.ts';
import { below, moduleOf, RUN_FOLDER } from './patterns.ts';
import { isWindowsScript, UNSAFE_FOR_SCRIPTS, type RunnableCommand } from './run-command.ts';
import { commandsOf } from './settings.ts';

const WINDOWS_ENDINGS = ['.exe', '.cmd', '.bat'];

/** The names a tool can have on this platform. */
function toolNames(platform: NodeJS.Platform, name: string): readonly string[] {
  if (platform !== 'win32' || WINDOWS_ENDINGS.includes(extname(name).toLowerCase())) return [name];
  return WINDOWS_ENDINGS.map((ending) => name + ending);
}

/** Use the same platform endings and checkout exclusions for setup and verification. */
export function programOnPath(
  platform: NodeJS.Platform,
  path: string | undefined,
  name: string,
  checkout: string,
): { readonly found: string; readonly file: string } | null {
  return findProgram([checkout], toolNames(platform, name), path);
}

function wrapperScript(
  host: Pick<Host, 'platform' | 'environment'>,
  checkout: string,
  command: TestCommandConfig,
  own: readonly string[],
  skipped: CommandSelection['skipped'],
): string {
  const { platform } = host;
  const prefix = command.cwd === undefined || command.cwd === '.' ? '' : `${command.cwd}/`;
  const names = toolNames(platform, command.tool.slice(2));
  const script = names.find((name) => own.includes(name));
  const missing = (hint: string) =>
    new PlanStopped('tool_missing', { command: command.name, tool: command.tool, hint }, skipped);
  if (script === undefined) throw missing(`Git tracks no "${prefix}${names.join('" or "')}".`);
  if (!command.wrapper!.some((covered) => enforcingCovers(covered, prefix + script)))
    throw missing(`Add "${prefix}${script}" to "wrapper" of this command.`);
  const stats = lstatSync(join(checkout, prefix, script), { throwIfNoEntry: false });
  if (!stats?.isFile()) throw missing(`"${prefix}${script}" is no regular file.`);
  if (platform !== 'win32' && (stats.mode & 0o111) === 0)
    throw new PlanStopped('tool_not_executable', {
      command: command.name,
      tool: command.tool,
      hint:
        nonExecutableWrapperNotes(host, checkout, [command], true)[0] ??
        'Make the wrapper executable in the working tree.',
    });
  return `./${script}`;
}

/** Only the base can define which files count as a standalone wrapper change. */
export function checkWrappers(
  commands: readonly TestCommandConfig[],
  changed: readonly string[],
  source: 'base' | 'proposed',
) {
  const covered = commands.flatMap((command) => command.wrapper ?? []);
  const isWrapper = (path: string) => covered.some((prefix) => enforcingCovers(prefix, path));
  const wrapper = changed.filter(isWrapper);
  if (wrapper.length === 0 || (source === 'base' && wrapper.length === changed.length)) return;
  throw new PlanStopped('wrapper_changed', {
    wrapper,
    hint: 'Deliver the other changes first. Then deliver the wrapper files alone in their own pull request.',
  });
}

const runnerProgram = () =>
  fileURLToPath(
    new URL(`./run-command${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
  );

export interface CommandProfileInput {
  readonly confirmed?: PlanBinding;
  /** Proposed rules can only request extra names already authorized by the base. */
  readonly allowedEnvironment?: readonly string[];
  readonly host: Pick<Host, 'platform' | 'environment' | 'node'>;
  readonly candidate: GitRepository;
  readonly configuration: BaseConfiguration;
  readonly base: string;
  readonly tools: ReadonlyMap<string, ToolCommand>;
  /** The folder the private report folder of the run will lie in. */
  readonly state: string;
}

export interface CommandProfileResult extends Profile {
  readonly pythonEnvironments?: readonly string[];
}

function isPythonCommandTool(platform: NodeJS.Platform, tool: string): 'python' | 'python3' | null {
  if (tool === 'python') return 'python';
  if (tool === 'python3') return 'python3';
  if (platform === 'win32') {
    const lower = tool.toLowerCase();
    if (lower === 'python.exe') return 'python';
    if (lower === 'python3.exe') return 'python3';
  }
  return null;
}

/** The profile of a project with test commands. Throws `PlanStopped` when one cannot run. */
export async function commandProfile(input: CommandProfileInput): Promise<CommandProfileResult> {
  const { host, candidate } = input;
  const { stack } = input.configuration.settings;
  const allowed = input.allowedEnvironment;
  const added =
    allowed === undefined
      ? stack.environment
      : stack.environment?.filter((name) =>
          allowed.some((key) =>
            host.platform === 'win32' ? key.toLowerCase() === name.toLowerCase() : key === name,
          ),
        );
  const environment = stepEnvironment(host.platform, host.environment, added);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  const head = await resolveCommit(candidate, 'HEAD');
  if (head === null) throw new PlanStopped('head_unresolved');
  let change = await readCommandChange(candidate, input.base, head, stack);
  // A successful retry must resolve every tool of the exact full plan approved earlier.
  // The approval itself, environment and coverage are still checked by admission and the gate.
  const { confirmed } = input;
  if (
    confirmed &&
    !change.recovered &&
    confirmed.base === input.base &&
    confirmed.head === head &&
    stack.commands?.some((command) => Array.isArray(command.paths)) &&
    confirmed.basePlan ===
      recordDigest(expectedCommandPlan(input.base, input.configuration, change.changed, true)) &&
    confirmed.tree === (await treeOf(candidate, head))
  )
    change = { changed: change.changed, commands: selectCommands(stack, null), recovered: true };
  const { changed, commands } = change;
  checkWrappers(commandsOf(stack), changed, 'base');
  const tree = await treePaths(candidate, head);
  // Tracked reports invalidate the configuration even when this change skips the producer.
  for (const { name, cwd = '.', reports } of commandsOf(stack)) {
    const own = below(cwd, tree);
    for (const { files } of reports === 'stdout' ? [] : reports) {
      if (files.startsWith(RUN_FOLDER)) continue;
      const tracked = own.find((path) => moduleOf(files, path) !== null);
      if (tracked !== undefined)
        throw new PlanStopped('report_tracked', { command: name, files, path: tracked });
    }
  }
  const tools = new Map(input.tools);
  const pythonEnvironments = new Set<string>();
  for (const command of commands.run)
    resolveConfiguredCommand({
      host,
      candidate,
      command,
      head,
      tree,
      environment,
      state: input.state,
      skipped: commands.skipped,
      tools,
      pythonEnvironments,
    });
  return {
    environment,
    tools,
    ...(pythonEnvironments.size > 0 ? { pythonEnvironments: [...pythonEnvironments].sort() } : {}),
    commandChange: { change, base: input.base, head, digest: input.configuration.digest },
  };
}

/** Resolves one configured test command into the exact runner invocation used by `verify run`. */
export function resolveConfiguredCommand(input: {
  readonly host: Pick<Host, 'platform' | 'environment' | 'node'>;
  readonly candidate: GitRepository;
  readonly command: TestCommandConfig;
  readonly head: string;
  readonly tree: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly state: string;
  readonly skipped?: CommandSelection['skipped'];
  readonly tools?: Map<string, ToolCommand>;
  readonly pythonEnvironments?: Set<string>;
  readonly allowWorkingTreeIgnore?: boolean;
  readonly protectIndex?: boolean;
}): ToolCommand {
  const {
    host,
    candidate,
    command,
    head,
    tree,
    environment,
    state,
    skipped = [],
    tools,
    pythonEnvironments,
    allowWorkingTreeIgnore = false,
    protectIndex = false,
  } = input;
  const { name, cwd = '.', tool, args = [], reports } = command;
  const own = below(cwd, tree);
  if (own.length === 0) throw new PlanStopped('folder_missing', { command: name, folder: cwd });
  const pythonTool = isPythonCommandTool(host.platform, tool);
  let start: string;
  let file: string | null;
  let boundFiles: readonly string[] = [];
  let pythonConfigFiles: readonly string[] = [];
  if (pythonTool !== null) {
    const options = {
      allowFlagHint: false,
      requiresPytest: runsPytest(args),
      cwd,
      head,
      toolName: pythonTool,
      allowWorkingTreeIgnore,
    };
    const checked = resolveOptionalPythonEnvironment(
      candidate,
      host.environment,
      host.platform,
      options,
    );
    if (checked !== null) {
      start = checked.executable;
      file = realpathSync.native(checked.executable);
      pythonConfigFiles = checked.files;
      boundFiles = [...new Set([...checked.files, file])];
      if (checked.projectEnvironment !== undefined) {
        pythonEnvironments?.add(checked.projectEnvironment);
      }
    } else if (isLinkedWorktree(candidate, host.platform)) {
      // A second worktree without an environment gets a clear missing_python refusal instead of
      // silently falling back to the system Python on PATH.
      resolvePythonEnvironment(candidate, host.environment, host.platform, options);
      throw new Error('unreachable');
    } else {
      const program = programOnPath(host.platform, environment['PATH'], tool, candidate.repository);
      if (program === null)
        throw new PlanStopped(
          'tool_missing',
          { command: name, tool, hint: cures.notOnPath(tool) },
          skipped,
        );
      const validated = checkedPathPython(candidate.repository, program.found, host.platform);
      start = validated.executable;
      file = program.file;
      pythonConfigFiles = validated.files;
      boundFiles = validated.files.length > 0 ? [...new Set([...validated.files, file])] : [];
    }
  } else {
    const program = tool.startsWith('./')
      ? null
      : programOnPath(host.platform, environment['PATH'], tool, candidate.repository);
    if (!tool.startsWith('./') && program === null)
      throw new PlanStopped(
        'tool_missing',
        { command: name, tool, hint: cures.notOnPath(tool) },
        skipped,
      );
    start = program?.found ?? wrapperScript(host, candidate.repository, command, own, skipped);
    file = program?.file ?? null;
  }
  if (pythonTool || tool === 'uv' || tool === 'poetry' || tool === 'hatch') {
    checkPythonCheckout(
      join(candidate.repository, cwd),
      start,
      pythonTool ? { ...host.environment, PYTHONPATH: environment['PYTHONPATH'] } : environment,
      () => own,
      args,
      pythonTool ? 'python' : tool,
    );
  }
  if (host.platform === 'win32' && isWindowsScript(start)) {
    const folder = state.replaceAll('/', sep);
    const unsafe = args.find((arg) =>
      UNSAFE_FOR_SCRIPTS.test(arg.replaceAll('{reports}', () => folder)),
    );
    if (unsafe !== undefined || start.includes('%'))
      throw new PlanStopped('argument_unsafe', { command: name, argument: unsafe ?? start });
  }
  const runnable: RunnableCommand = {
    name,
    cwd,
    start,
    file,
    args,
    format: command.format,
    reports,
    git: candidate.git,
    ...(protectIndex ? { protectIndex: true } : {}),
  };
  const resolved: ToolCommand = {
    executable: host.node,
    args: [runnerProgram(), JSON.stringify(runnable), ...(file === null ? [] : [file])],
    ...(boundFiles.length > 0 ? { files: boundFiles } : {}),
  };
  tools?.set(commandTool(name), resolved);
  if (pythonTool !== null) {
    // Bind the selected Python launcher itself (including symlink target and resolved path) so
    // retargeting the launcher before or during any dispatch invalidates the profile digest.
    tools?.set(`python:${name}`, {
      executable: start,
      args: [],
      ...(pythonConfigFiles.length > 0 ? { files: pythonConfigFiles } : {}),
    });
  }
  return resolved;
}
