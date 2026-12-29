// What `temrax init` says at once when the project cannot be verified as it stands. It is a hint:
// setup writes its files all the same.
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckKind, TestCommandConfig } from '@temrax/schema/config';
import { bindLaunchers } from '@temrax/stack-node';
import { programOnPath } from './commands/profile.ts';
import { COMMAND_STACK } from './commands/settings.ts';
import { cures } from './cures.ts';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { findJsTestFile, readManifest, scriptsOf } from './presets/javascript-project.ts';
import { inspectScriptLink } from './presets/javascript-scripts.ts';
import type { PresetProject } from './presets/types.ts';
import { resolveOptionalPythonEnvironment } from './python-env.ts';
import { gitExecutable } from './settings.ts';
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

function pythonToolKind(platform: NodeJS.Platform, tool: string): 'python' | 'python3' | null {
  if (tool === 'python') return 'python';
  if (tool === 'python3') return 'python3';
  if (platform === 'win32') {
    const lower = tool.toLowerCase();
    if (lower === 'python.exe') return 'python';
    if (lower === 'python3.exe') return 'python3';
  }
  return null;
}

function hasVenvInterpreter(
  root: string,
  relFolder: string,
  platform: NodeJS.Platform,
  toolName: 'python' | 'python3',
): boolean {
  const binDir = join(
    root,
    ...relFolder.split('/').filter(Boolean),
    platform === 'win32' ? 'Scripts' : 'bin',
  );
  const names =
    platform === 'win32'
      ? [...new Set([`${toolName}.exe`, 'python.exe', 'python3.exe'])]
      : [...new Set([toolName, 'python', 'python3'])];
  return names.some((name) => {
    const file = join(binDir, name);
    try {
      if (!statSync(file).isFile()) return false;
      if (platform !== 'win32') accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function hasCommandTool(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  path: string | undefined,
  tool: string,
  cwd: string | undefined,
): boolean {
  const pythonTool = pythonToolKind(host.platform, tool);
  if (pythonTool !== null) {
    try {
      const git = gitExecutable(host, parseOptions([], {}));
      const checked = resolveOptionalPythonEnvironment(
        { repository: root, git },
        host.environment,
        host.platform,
        { allowFlagHint: false, allowConda: true, cwd: cwd ?? '.', toolName: pythonTool },
      );
      if (checked !== null) return true;
    } catch (error) {
      // First `temrax init` often edits .gitignore right before calling setupHint; do not emit a
      // false "python not on PATH" hint when a real in-project venv only awaits committing .gitignore.
      if (error instanceof CliRefusal && error.code === 'python_env_unignored') {
        const match =
          /^The Python virtual environment in "([^"]+)\/" is ignored by "[^"]+", which has uncommitted changes/u.exec(
            error.message,
          );
        if (match && hasVenvInterpreter(root, match[1]!, host.platform, pythonTool)) return true;
      }
      // Other invalid or ambiguous Python environments are reported by pythonInProjectVenvNote.
    }
  }
  return Boolean(programOnPath(host.platform, path, tool, root));
}

/** The sentence with the cure, or `null` when nothing speaks against a first verification. */
export function setupHint(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  stack: string,
  commands: readonly TestCommandConfig[],
  required: readonly CheckKind[],
  project: PresetProject,
): string | null {
  if (stack === COMMAND_STACK) {
    const path = stepEnvironment(host.platform, host.environment)?.['PATH'];
    const missing = commands.find(
      ({ tool, cwd }) => !tool.startsWith('./') && !hasCommandTool(host, root, path, tool, cwd),
    );
    return missing ? cures.notOnPath(missing.tool) : missingScriptTests(project, commands);
  }
  const problem = suiteProblem(stack === 'python' ? 'python' : 'node', root);
  if (problem) return problem.hint;
  if (stack === 'python') return null;
  const unread = checkProblem(root, required);
  if (unread) return unread.hint;
  const tools = uninstalled(root, required);
  return tools.length > 0 ? cures.notInstalled(tools) : null;
}
