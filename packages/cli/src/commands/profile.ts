// Turns the test commands of the base configuration into tools of the environment profile, after
// every check that needs no run (`docs/design/test-commands.md`, "Refusals before anything runs").
// The profile binds the whole command: a plan approved for one command never runs another.
import { accessSync, constants, lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestCommandConfig } from '@temrax/schema/config';
import {
  changedPaths,
  enforcingCovers,
  resolveCommit,
  treePaths,
  type BaseConfiguration,
  type GitRepository,
  type ToolCommand,
} from '@temrax/verify';
import { cures } from '../cures.ts';
import type { Host } from '../host.ts';
import { CliRefusal } from '../outcome.ts';
import {
  isLinkedWorktree,
  resolveOptionalPythonEnvironment,
  resolvePythonEnvironment,
} from '../python-env.ts';
import { PlanStopped, stepEnvironment, type Profile } from '../verify-plan.ts';
import { commandTool } from './adapter.ts';
import { below, moduleOf, RUN_FOLDER } from './patterns.ts';
import { isWindowsScript, UNSAFE_FOR_SCRIPTS, type RunnableCommand } from './run-command.ts';
import { commandsOf } from './settings.ts';

const WINDOWS_ENDINGS = ['.exe', '.cmd', '.bat'];

/** The names a tool can have on this platform. */
function toolNames(platform: NodeJS.Platform, name: string): readonly string[] {
  if (platform !== 'win32' || WINDOWS_ENDINGS.includes(extname(name).toLowerCase())) return [name];
  return WINDOWS_ENDINGS.map((ending) => name + ending);
}

function isInside(folder: string, path: string): boolean {
  const between = relative(folder, path);
  return between === '' || (!between.startsWith('..') && !isAbsolute(between));
}

/**
 * The first program `name` on `path` that the checkout does not supply, as found and as the real
 * file behind it. A folder of installed packages is left out: a change decides what lies there.
 */
export function programOnPath(
  platform: NodeJS.Platform,
  path: string | undefined,
  name: string,
  checkout: string,
): { readonly found: string; readonly file: string } | null {
  for (const folder of (path ?? '').split(delimiter)) {
    if (!isAbsolute(folder) || folder.split(/[\\/]/u).includes('node_modules')) continue;
    for (const candidate of toolNames(platform, name)) {
      const found = join(folder, candidate);
      try {
        if (!statSync(found).isFile()) continue;
        if (platform !== 'win32') accessSync(found, constants.X_OK);
        const file = realpathSync.native(found);
        const root = realpathSync.native(checkout);
        if (isInside(root, file) || isInside(root, realpathSync.native(folder))) continue;
        return { found, file };
      } catch {
        // Not there or not to be read: the next folder may have it.
      }
    }
  }
  return null;
}

function wrapperScript(
  platform: NodeJS.Platform,
  checkout: string,
  command: TestCommandConfig,
  own: readonly string[],
): string {
  const prefix = command.cwd === undefined || command.cwd === '.' ? '' : `${command.cwd}/`;
  const names = toolNames(platform, command.tool.slice(2));
  const script = names.find((name) => own.includes(name));
  const missing = (hint: string) =>
    new PlanStopped('tool_missing', { command: command.name, tool: command.tool, hint });
  if (script === undefined) throw missing(`Git tracks no "${prefix}${names.join('" or "')}".`);
  if (!command.wrapper!.some((covered) => enforcingCovers(covered, prefix + script)))
    throw missing(`Add "${prefix}${script}" to "wrapper" of this command.`);
  const stats = lstatSync(join(checkout, prefix, script), { throwIfNoEntry: false });
  if (!stats?.isFile()) throw missing(`"${prefix}${script}" is no regular file.`);
  if (platform !== 'win32' && (stats.mode & 0o111) === 0)
    throw new PlanStopped('tool_not_executable', {
      command: command.name,
      tool: command.tool,
      hint: `git update-index --chmod=+x ${prefix}${script}`,
    });
  return `./${script}`;
}

/** A change to a wrapper script comes alone, so every other change runs the base's own command. */
function checkWrappers(commands: readonly TestCommandConfig[], changed: readonly string[]) {
  const covered = commands.flatMap((command) => command.wrapper ?? []);
  const isWrapper = (path: string) => covered.some((prefix) => enforcingCovers(prefix, path));
  const wrapper = changed.filter(isWrapper);
  if (wrapper.length === 0 || wrapper.length === changed.length) return;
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
  const environment = stepEnvironment(host.platform, host.environment, stack.environment);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  const head = await resolveCommit(candidate, 'HEAD');
  if (head === null) throw new PlanStopped('head_unresolved');
  const commands = commandsOf(stack);
  checkWrappers(commands, await changedPaths(candidate, input.base, head));
  const tree = await treePaths(candidate, head);
  const tools = new Map(input.tools);
  const pythonEnvironments = new Set<string>();
  for (const command of commands) {
    const { name, cwd = '.', tool, args = [], reports } = command;
    const own = below(cwd, tree);
    if (own.length === 0) throw new PlanStopped('folder_missing', { command: name, folder: cwd });
    for (const { files } of reports === 'stdout' ? [] : reports) {
      if (files.startsWith(RUN_FOLDER)) continue;
      const tracked = own.find((path) => moduleOf(files, path) !== null);
      if (tracked !== undefined)
        throw new PlanStopped('report_tracked', { command: name, files, path: tracked });
    }
    const pythonTool = isPythonCommandTool(host.platform, tool);
    let start: string;
    let file: string | null;
    let boundFiles: readonly string[] = [];
    if (pythonTool !== null) {
      const checked = resolveOptionalPythonEnvironment(candidate, host.environment, host.platform, {
        allowFlagHint: false,
        allowConda: true,
        cwd,
        head,
        toolName: pythonTool,
      });
      if (checked !== null) {
        start = checked.executable;
        file = realpathSync.native(checked.executable);
        boundFiles = [...new Set([...checked.files, file])];
        if (checked.projectEnvironment !== undefined) {
          pythonEnvironments.add(checked.projectEnvironment);
        }
      } else if (isLinkedWorktree(candidate, host.platform)) {
        // A second worktree without an environment gets a clear missing_python refusal instead of
        // silently falling back to the system Python on PATH.
        resolvePythonEnvironment(candidate, host.environment, host.platform, {
          allowFlagHint: false,
          allowConda: true,
          cwd,
          head,
          toolName: pythonTool,
        });
        throw new Error('unreachable');
      } else {
        const program = programOnPath(
          host.platform,
          environment['PATH'],
          tool,
          candidate.repository,
        );
        if (program === null)
          throw new PlanStopped('tool_missing', {
            command: name,
            tool,
            hint: cures.notOnPath(tool),
          });
        start = program.found;
        file = program.file;
      }
    } else {
      const program = tool.startsWith('./')
        ? null
        : programOnPath(host.platform, environment['PATH'], tool, candidate.repository);
      if (!tool.startsWith('./') && program === null)
        throw new PlanStopped('tool_missing', {
          command: name,
          tool,
          hint: cures.notOnPath(tool),
        });
      start = program?.found ?? wrapperScript(host.platform, candidate.repository, command, own);
      file = program?.file ?? null;
    }
    if (host.platform === 'win32' && isWindowsScript(start)) {
      const folder = input.state.replaceAll('/', sep);
      const unsafe = args.find((arg) =>
        UNSAFE_FOR_SCRIPTS.test(arg.replaceAll('{reports}', () => folder)),
      );
      if (unsafe !== undefined || start.includes('%'))
        throw new PlanStopped('argument_unsafe', { command: name, argument: unsafe ?? start });
    }
    const runnable: RunnableCommand = { name, cwd, start, file, args, reports, git: candidate.git };
    tools.set(commandTool(name), {
      executable: host.node,
      args: [runnerProgram(), JSON.stringify(runnable), ...(file === null ? [] : [file])],
      ...(boundFiles.length > 0 ? { files: boundFiles } : {}),
    });
  }
  return {
    environment,
    tools,
    ...(pythonEnvironments.size > 0 ? { pythonEnvironments: [...pythonEnvironments].sort() } : {}),
  };
}
