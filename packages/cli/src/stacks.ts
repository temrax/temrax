// The installed stack adapters (record 0004 decision 10, REQ-STACK-005): the entry layer composes
// each adapter with its runner plugins, because adapters and runners never depend on each other
// (dependency table row 3). The adapter runs out of process from this installation, never from
// configuration text or a candidate: a fixed argument vector naming the program beside this file,
// the adapter and, when the trusted configuration requires check kinds (`evidence.stack.checks` of
// the base, claim 11), one argument naming them; one request on stdin, one response on stdout,
// through the supervisor. The adapter `command` gets the names and report formats of the base's
// test commands the same way, never a command line.
import { lstatSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StackTransport } from '@temrax/core/evidence';
import { nodeRunner } from '@temrax/runner-node';
import { playwrightRunner } from '@temrax/runner-playwright';
import { pytestRunner } from '@temrax/runner-pytest';
import { vitestRunner } from '@temrax/runner-vitest';
import {
  checkKinds,
  launcherIdentity,
  projectLockfile,
  projectTools,
  nodeStack,
  serveStackRequest,
  type CheckKind,
  type NodeStack,
} from '@temrax/stack-node';
import { pythonStack, servePythonRequest, type PythonStack } from '@temrax/stack-python';
import type { Execution } from '@temrax/supervisor/execution';
import { commandStack, type AdapterCommand } from './commands/adapter.ts';
import { reportReader } from './commands/formats/index.ts';

export const installedStacks = ['node', 'python', 'command'] as const;
export type InstalledStack = (typeof installedStacks)[number];
/** The adapters that read a project of one language and bring their own runners. */
export type LanguageStack = Exclude<InstalledStack, 'command'>;

export function isInstalledStack(name: unknown): name is InstalledStack {
  return typeof name === 'string' && (installedStacks as readonly string[]).includes(name);
}

function runnerTools(root: string) {
  // Without a lockfile keep the installed-project path. An unreadable lock never falls back.
  if (
    !['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json'].some((file) =>
      lstatSync(join(root, file), { throwIfNoEntry: false }),
    )
  )
    return {};
  let read: ReturnType<typeof projectLockfile> | undefined;
  const tool = (runner: 'vitest' | 'playwright', importer = '.') => {
    read ??= projectLockfile(root);
    if (read.outcome !== 'read') return null;
    const found = launcherIdentity(read.lockfile, importer, projectTools[runner]);
    return found.outcome === 'found' ? found.tool : null;
  };
  return {
    vitest: (folder?: string) => tool('vitest', folder),
    playwright: () => tool('playwright'),
  };
}

function nodeRunners(root: string) {
  const tools = runnerTools(root);
  return [
    nodeRunner({ root }),
    vitestRunner({ root, tool: tools.vitest }),
    playwrightRunner({ root, tool: tools.playwright }),
  ];
}

/** A runner as far as a look at the project needs it. */
export interface LanguageRunner {
  readonly runner: string;
  tests():
    | { readonly outcome: 'found'; readonly files: readonly string[] }
    | { readonly outcome: 'unknown'; readonly reason?: string };
}

/** The runners the adapter `name` asks, for a look at the project that decides nothing. */
export const languageRunners = (name: LanguageStack, root: string): readonly LanguageRunner[] =>
  name === 'node' ? nodeRunners(root) : [pytestRunner({ root })];

/**
 * The adapter `name` with its runners, answering for the checkout at `root`; `checks` are the
 * kinds the trusted configuration requires (only the `node` adapter has build and static parts).
 */
export function composeStack(
  name: 'node',
  root: string,
  checks?: readonly CheckKind[],
  reportRoot?: string,
): NodeStack;
export function composeStack(
  name: 'python',
  root: string,
  checks?: readonly CheckKind[],
  reportRoot?: string,
  pytestMarker?: boolean,
): PythonStack;
export function composeStack(
  name: LanguageStack,
  root: string,
  checks: readonly CheckKind[] = [],
  reportRoot?: string,
  pytestMarker = false,
): NodeStack | PythonStack {
  switch (name) {
    case 'node':
      return nodeStack({ root, reportRoot, runners: nodeRunners(root), checks });
    case 'python':
      return pythonStack({
        root,
        reportRoot,
        runners: [pytestRunner({ root, marker: pytestMarker })],
      });
  }
}

/** Answers one request text with the installed adapter `name` for the checkout at `root`. */
export function serveStack(
  name: InstalledStack,
  root: string,
  text: string,
  checks: readonly CheckKind[] = [],
  reportRoot?: string,
  commands: readonly AdapterCommand[] = [],
  pytestMarker = false,
): string {
  switch (name) {
    case 'node':
      return serveStackRequest(text, composeStack(name, root, checks, reportRoot));
    case 'python':
      return servePythonRequest(text, composeStack(name, root, checks, reportRoot, pytestMarker));
    case 'command':
      // The same exchange as for Python; only the answers differ.
      return servePythonRequest(text, commandStack(commands, reportRoot));
  }
}

const checksPrefix = '--checks=';
const markerArgument = '--pytest-marker';

/**
 * The argument that names required check kinds: the kinds sorted, each once, joined by commas;
 * `null` when none are required, so the argument vector stays `<program> <adapter>`.
 */
export function checksArgument(checks: readonly CheckKind[]): string | null {
  if (checks.length === 0) return null;
  if (!checks.every((kind) => checkKinds.includes(kind)) || new Set(checks).size !== checks.length)
    throw new Error('invalid check kinds');
  return checksPrefix + [...checks].sort().join(',');
}

const commandsPrefix = '--commands=';
const commandEntry = /^([a-z0-9]+(?:-[a-z0-9]+)*):([a-z][a-z0-9_-]{0,63})$/u;

/** The argument that names the test commands of the base with their report formats. */
export function commandsArgument(commands: readonly AdapterCommand[]): string {
  const argument =
    commandsPrefix + commands.map(({ name, format }) => `${name}:${format}`).join(',');
  if (readCommands(argument) === null) throw new Error('invalid test commands');
  return argument;
}

function readCommands(argument: string | undefined): readonly AdapterCommand[] | null {
  if (!argument?.startsWith(commandsPrefix)) return null;
  const commands: AdapterCommand[] = [];
  for (const entry of argument.slice(commandsPrefix.length).split(',')) {
    const [, name, format] = commandEntry.exec(entry) ?? [];
    if (name === undefined || format === undefined || reportReader(format) === null) return null;
    if (commands.some((command) => command.name === name)) return null;
    commands.push({ name, format });
  }
  return commands;
}

/**
 * The adapter and the required check kinds an adapter program was started with, or `null` for any
 * argument vector outside the fixed form: `<adapter>`, `node` and one `--checks=` argument exactly
 * as `checksArgument` writes it, Python with the fixed marker switch, or `command` with `--commands=`.
 */
export function readAdapterArguments(args: readonly string[]): {
  readonly adapter: InstalledStack;
  readonly checks: readonly CheckKind[];
  readonly commands?: readonly AdapterCommand[];
  readonly pytestMarker?: boolean;
} | null {
  const [name, extra, ...rest] = args;
  if (!isInstalledStack(name) || rest.length > 0) return null;
  if (name === 'command') {
    const commands = readCommands(extra);
    return commands === null ? null : { adapter: name, checks: [], commands };
  }
  if (extra === undefined) return { adapter: name, checks: [] };
  if (name === 'python' && extra === markerArgument)
    return { adapter: name, checks: [], pytestMarker: true };
  if (name !== 'node' || !extra.startsWith(checksPrefix)) return null;
  const checks = extra.slice(checksPrefix.length).split(',');
  if (
    !checks.every((kind) => checkKinds.includes(kind as CheckKind)) ||
    new Set(checks).size !== checks.length
  )
    return null;
  const typed = checks as CheckKind[];
  // Exactly the form `checksArgument` writes: sorted, so one set of kinds has one argument.
  return checksArgument(typed) === extra ? { adapter: name, checks: typed } : null;
}

/** The absolute path of the adapter program of this installation (source or built). */
export function stackAdapterProgram(): string {
  const own = fileURLToPath(import.meta.url);
  return fileURLToPath(new URL(`./stack-adapter${extname(own)}`, import.meta.url));
}

export interface StackTransportOptions {
  /** The supervised execution the adapter process runs in. */
  readonly execution: Execution;
  /** The Node executable of this installation; the adapter is Temrax code, not a project tool. */
  readonly node: string;
  readonly adapter: InstalledStack;
  /**
   * The check kinds the trusted configuration requires (`evidence.stack.checks` of the base's
   * configuration, claim 11); none by default. Never a value from the candidate or a request.
   */
  readonly checks?: readonly CheckKind[];
  /** Only for a marker filter known to setup and unchanged from the base. */
  readonly pytestMarker?: boolean;
  /** The test commands of the base's configuration; only for the adapter `command`. */
  readonly commands?: readonly AdapterCommand[];
  /** Absolute path of the bound tree's checkout, the adapter's working folder. */
  readonly cwd: string;
  readonly reportRoot?: string;
  /** The explicit environment of the adapter process. */
  readonly environment: Readonly<Record<string, string>>;
  readonly deadline?: number;
}

/**
 * A transport that runs the installed adapter once per request through the supervisor and gives
 * its standard output only after a confirmed end with exit code 0; anything else throws.
 */
export function supervisedStackTransport(options: StackTransportOptions): StackTransport {
  const required =
    options.adapter === 'command'
      ? commandsArgument(options.commands ?? [])
      : options.adapter === 'python' && options.pytestMarker && !options.checks?.length
        ? markerArgument
        : checksArgument(options.checks ?? []);
  const args = [stackAdapterProgram(), options.adapter, ...(required === null ? [] : [required])];
  return {
    async exchange(request: string): Promise<string> {
      const result = await options.execution({
        executable: options.node,
        cwd: options.cwd,
        args,
        env: options.reportRoot
          ? { ...options.environment, TEMRAX_ADAPTER_REPORTS: options.reportRoot }
          : options.environment,
        input: request,
        deadline: options.deadline,
      });
      if (
        !result.started ||
        !result.confirmedEnd ||
        result.aborted ||
        result.expired ||
        result.code !== 0
      )
        throw new Error('stack adapter gave no answer');
      return result.stdout;
    },
  };
}
