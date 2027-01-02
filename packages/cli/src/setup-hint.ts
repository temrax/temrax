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
import { followScriptHop, inspectScriptLink, splitAndChain } from './presets/javascript-scripts.ts';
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

function normalizeRelativeFolder(base: string, raw: string): string | null {
  const joined = posix.normalize(base === '.' ? raw : posix.join(base, raw)).replace(/\/$/u, '');
  if (!joined || joined === '..' || joined.startsWith('../') || posix.isAbsolute(joined))
    return null;
  return joined;
}

function resolveWorkspaceTarget(project: PresetProject, base: string, raw: string): string | null {
  const direct = normalizeRelativeFolder(base, raw);
  if (direct !== null) {
    const manifest = direct === '.' ? 'package.json' : posix.join(direct, 'package.json');
    if (project.paths.includes(manifest)) return direct;
  }
  for (const file of project.paths) {
    if (file === 'package.json' || !file.endsWith('/package.json')) continue;
    const manifest = readManifest(project.read, file);
    if (manifest?.['name'] === raw) return posix.dirname(file);
  }
  return direct;
}

function parsePackageManagerInvocation(
  project: PresetProject,
  { cwd, tool, args = [] }: TestCommandConfig,
): { readonly folder: string; readonly scriptKey: string | null } {
  const base = cwd && cwd !== '.' ? cwd : '.';
  let folder = base;
  let scriptKey: string | null = null;
  let sawRun = false;
  let i = 0;
  if (tool === 'yarn' && args[0] === 'workspace' && args[1]) {
    folder = resolveWorkspaceTarget(project, base, args[1]) ?? base;
    i = 2;
  }
  for (; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') break;
    if (token === 'run' && !sawRun) {
      sawRun = true;
      continue;
    }
    if (!token.startsWith('-')) {
      if (sawRun && scriptKey === null) scriptKey = token;
      continue;
    }
    const eq = token.indexOf('=');
    const flag = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const takesFolder =
      (tool === 'npm' && (flag === '--workspace' || flag === '-w' || flag === '--prefix')) ||
      (tool === 'pnpm' &&
        (flag === '--filter' || flag === '-F' || flag === '--dir' || flag === '-C')) ||
      ((tool === 'yarn' || tool === 'bun') && flag === '--cwd');
    if (takesFolder) {
      const value = inline ?? args[i + 1];
      if (value && !value.startsWith('!') && !value.includes('...')) {
        folder = resolveWorkspaceTarget(project, base, value) ?? folder;
      }
      if (inline === undefined) i += 1;
    }
  }
  return { folder, scriptKey };
}

function scriptRunsVitest(
  scripts: Readonly<Record<string, string>>,
  key: string,
  depth = 0,
): boolean {
  if (depth > 4) return false;
  const script = scripts[key];
  if (!script) return false;
  const links = splitAndChain(script);
  if (!links) return false;
  for (const raw of links) {
    const link = inspectScriptLink(raw);
    if (link.kind === 'runner' && link.runner === 'vitest') return true;
    const hop = followScriptHop(raw, key, scripts);
    if (hop && scriptRunsVitest(scripts, hop.key, depth + 1)) return true;
  }
  return false;
}

/** Whether a configured command runs Vitest (directly via npx/pnpm exec, or via a package.json script). */
function vitestCommandFolder(project: PresetProject, command: TestCommandConfig): string | null {
  const { cwd, tool, args = [] } = command;
  const base = cwd && cwd !== '.' ? cwd : '.';
  const sep = args.indexOf('--');
  const head = sep === -1 ? args : args.slice(0, sep);
  if (
    (tool === 'npx' && head.includes('vitest')) ||
    (tool === 'pnpm' && head.includes('exec') && head.includes('vitest'))
  ) {
    const { folder } = parsePackageManagerInvocation(project, command);
    const rootIndex = args.indexOf('--root');
    if (rootIndex >= 0 && args[rootIndex + 1])
      return normalizeRelativeFolder(base, args[rootIndex + 1]!) ?? folder;
    const dirIndex = args.indexOf('--dir');
    if (dirIndex >= 0 && args[dirIndex + 1])
      return normalizeRelativeFolder(base, args[dirIndex + 1]!) ?? folder;
    return folder;
  }
  if (/^(?:npm|pnpm|yarn|bun)$/u.test(tool)) {
    const { folder, scriptKey } = parsePackageManagerInvocation(project, command);
    if (!scriptKey) return null;
    const manifestPath = folder === '.' ? 'package.json' : posix.join(folder, 'package.json');
    const scripts = scriptsOf(readManifest(project.read, manifestPath));
    if (scriptRunsVitest(scripts, scriptKey)) return folder;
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
