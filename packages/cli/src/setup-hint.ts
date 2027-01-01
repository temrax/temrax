// What `temrax init` says at once when the project cannot be verified as it stands. It is a hint:
// setup writes its files all the same.
import { lstatSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import type { CheckKind, TestCommandConfig } from '@temrax/schema/config';
import { bindLaunchers } from '@temrax/stack-node';
import { programOnPath } from './commands/profile.ts';
import { COMMAND_STACK } from './commands/settings.ts';
import { cures } from './cures.ts';
import type { Host } from './host.ts';
import { CliRefusal } from './outcome.ts';
import { runsPytest, usesConda } from './python-env.ts';
import { findJsTestFile, readManifest, scriptsOf } from './presets/javascript-project.ts';
import { inspectScriptLink } from './presets/javascript-scripts.ts';
import type { PresetProject } from './presets/types.ts';
import {
  createInitPythonLookup,
  hasProjectVenvInterpreter,
  pythonToolKind,
  type InitPythonLookup,
} from './python-init-note.ts';
import { composeStack } from './stacks.ts';
import { checkProblem, suiteProblem } from './suite-problem.ts';
import { stepEnvironment } from './verify-plan.ts';

/** The packages of the planned test tools that are not installed in the checkout at `root`. */
function uninstalled(root: string, required: readonly CheckKind[]): string[] {
  const stack = composeStack('node', root, required);
  const request = { protocol: 'temrax-stack', version: 1, tree: '0'.repeat(40) } as const;
  const described = stack.answer({ ...request, operation: 'describe', input: {} });
  const checks = described.outcome === 'answered' ? described.output.fixed : [];
  const affected = stack.answer({ ...request, operation: 'affected', input: { changed: [] } });
  if (affected.outcome !== 'answered') return [];
  const { groups } = affected.output;
  const steps = stack.answer({ ...request, operation: 'steps', input: { groups } });
  if (steps.outcome !== 'answered') return [];
  const tools = [...checks, ...steps.output.steps.map(({ step }) => step)]
    .map(({ command }) => command.tool)
    .filter((tool) => tool.startsWith('pkg-'));
  return bindLaunchers(root, tools).flatMap(({ outcome, identity }) =>
    outcome === 'bound' || identity === null ? [] : [identity.package],
  );
}

// Command presets do not use the Node adapter's test inventory. Check the root
// package's actual test script, without inferring a runner from a dependency.
function missingScriptTests(
  project: PresetProject,
  commands: readonly TestCommandConfig[],
): string | null {
  if (
    !commands.some(
      ({ cwd, tool, args = [] }) =>
        (!cwd || cwd === '.') &&
        /^(?:npm|pnpm|yarn|bun)$/u.test(tool) &&
        args.some((arg, i) => arg === 'run' && args[i + 1] === 'test'),
    )
  )
    return null;
  if (!project.paths.includes('package.json') || findJsTestFile(project.paths)) return null;
  const manifest = readManifest(project.read, 'package.json');
  // The root script of a workspace may delegate discovery to other packages.
  if (project.paths.includes('pnpm-workspace.yaml') || manifest?.['workspaces']) return null;
  const script = scriptsOf(manifest)['test'];
  if (!script) return null;
  const link = inspectScriptLink(script);
  if (link.kind !== 'runner' || (link.runner !== 'jest' && link.runner !== 'vitest')) return null;
  const runner = link.runner === 'jest' ? 'Jest' : 'Vitest';
  return `Temrax found no conventional test file for ${runner}. Add a file such as src/cart.test.js or check the test patterns in your ${runner} configuration.`;
}

function hasCommandTool(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  path: string | undefined,
  { tool, cwd, args }: TestCommandConfig,
  pythonLookup: InitPythonLookup,
): boolean {
  const pythonTool = pythonToolKind(host.platform, tool);
  if (pythonTool !== null) {
    const resolvedCwd = cwd ?? '.';
    const checked = pythonLookup.resolve(pythonTool, resolvedCwd, runsPytest(args));
    if (checked.outcome === 'resolved') {
      if (checked.environment !== null) return true;
    } else if (usesConda(host.environment)) {
      // pythonInProjectVenvNote reports the Conda refusal. PATH cannot override it.
      return true;
    } else if (
      checked.error instanceof CliRefusal &&
      checked.error.code === 'python_env_unignored' &&
      hasProjectVenvInterpreter(host, root, resolvedCwd, pythonTool)
    ) {
      // First `temrax init` often edits .gitignore right before setupHint; do not emit a false
      // "python not on PATH" hint when the in-project venv holds a usable interpreter.
      return true;
    }
  }
  return Boolean(programOnPath(host.platform, path, tool, root));
}

/** Whether a configured command runs Vitest (directly via npx/pnpm exec, or via a package.json script). */
function vitestCommandFolder(
  project: PresetProject,
  { cwd, tool, args = [] }: TestCommandConfig,
): string | null {
  const folder = cwd && cwd !== '.' ? cwd : '.';
  if (
    (tool === 'npx' && args.includes('vitest')) ||
    (tool === 'pnpm' && args.includes('exec') && args.includes('vitest'))
  ) {
    const rootIndex = args.indexOf('--root');
    if (rootIndex >= 0 && args[rootIndex + 1]) return args[rootIndex + 1]!;
    const dirIndex = args.indexOf('--dir');
    if (dirIndex >= 0 && args[dirIndex + 1]) return args[dirIndex + 1]!;
    return folder;
  }
  if (/^(?:npm|pnpm|yarn|bun)$/u.test(tool)) {
    const runIndex = args.indexOf('run');
    const scriptKey = runIndex >= 0 ? args[runIndex + 1] : undefined;
    if (!scriptKey || scriptKey.startsWith('-')) return null;
    const manifestPath = folder === '.' ? 'package.json' : posix.join(folder, 'package.json');
    const script = scriptsOf(readManifest(project.read, manifestPath))[scriptKey];
    if (!script) return null;
    const link = inspectScriptLink(script);
    if (link.kind === 'runner' && link.runner === 'vitest') return folder;
  }
  return null;
}

function isVitestInstalled(platform: NodeJS.Platform, root: string, folder: string): boolean {
  const stop = resolve(root);
  let current = resolve(root, folder === '.' ? '' : folder);
  for (;;) {
    const pkg = lstatSync(join(current, 'node_modules', 'vitest', 'package.json'), {
      throwIfNoEntry: false,
    });
    if (pkg?.isFile()) return true;
    const bin = lstatSync(
      join(current, 'node_modules', '.bin', platform === 'win32' ? 'vitest.cmd' : 'vitest'),
      { throwIfNoEntry: false },
    );
    if (bin !== undefined) return true;
    if (current === stop) return false;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function missingVitest(
  platform: NodeJS.Platform,
  root: string,
  project: PresetProject,
  commands: readonly TestCommandConfig[],
): string | null {
  for (const command of commands) {
    const folder = vitestCommandFolder(project, command);
    if (folder === null) continue;
    if (isVitestInstalled(platform, root, folder)) continue;
    const lockfiles =
      folder === '.'
        ? ['package-lock.json', 'pnpm-lock.yaml']
        : [
            posix.join(folder, 'package-lock.json'),
            posix.join(folder, 'pnpm-lock.yaml'),
            'package-lock.json',
            'pnpm-lock.yaml',
          ];
    const hasLockfile = lockfiles.some((file) => project.paths.includes(file));
    return hasLockfile ? cures.notInstalled(['vitest']) : cures.notFound(['vitest']);
  }
  return null;
}

/** The sentence with the cure, or `null` when nothing speaks against a first verification. */
export function setupHint(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  stack: string,
  commands: readonly TestCommandConfig[],
  required: readonly CheckKind[],
  project: PresetProject,
  pythonLookup: InitPythonLookup = createInitPythonLookup(host, root),
): string | null {
  if (stack === COMMAND_STACK) {
    const path = stepEnvironment(host.platform, host.environment)?.['PATH'];
    const missing = commands.find(
      (command) =>
        !command.tool.startsWith('./') && !hasCommandTool(host, root, path, command, pythonLookup),
    );
    return missing
      ? cures.notOnPath(missing.tool)
      : (missingScriptTests(project, commands) ??
          missingVitest(host.platform, root, project, commands));
  }
  const problem = suiteProblem(stack === 'python' ? 'python' : 'node', root);
  if (problem) return problem.hint;
  if (stack === 'python') return null;
  const unread = checkProblem(root, required);
  if (unread) return unread.hint;
  const tools = uninstalled(root, required);
  return tools.length > 0 ? cures.notInstalled(tools) : null;
}
