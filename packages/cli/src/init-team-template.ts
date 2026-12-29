// Fixed GitHub Actions workflow template and small per-technology setup example table for
// `temrax init --team` (concept 3.3 and `NAMES.md`). No setup generator: services, credentials
// and exact versions remain the team's.
import { lstatSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { join, posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { readXml, type XmlElement } from './commands/formats/xml.ts';
import { shellWord } from './shell-word.ts';

export const TEAM_WORKFLOW_PATH = '.github/workflows/temrax.yml';
export const TEAM_WORKFLOW_NAME = 'temrax';

const NODE_ACTION = 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0';
const JAVA_ACTION = 'actions/setup-java@d1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0';
const DOTNET_ACTION = 'actions/setup-dotnet@0f4a354dd5547a28c70b7853dbd95d5b67886e73 # v6.1.0';
const PYTHON_ACTION = 'actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0';
const GO_ACTION = 'actions/setup-go@d8cbb8045d7f43706b9177cceb36c1f91a6644d5 # v7.1.0';

const DOTNET_FRAMEWORK_TARGETS = new Set([
  'net462',
  'net47',
  'net471',
  'net472',
  'net48',
  'net481',
]);
const DOTNET_WINDOWS_TARGET = /^net(?:[5-9]|[1-9]\d+)\.\d+-windows(?:[0-9.]+)?$/iu;

export type TeamExampleKind = 'java' | 'dotnet' | 'javascript' | 'python' | 'go' | 'other';

/** Version of the running `temrax` CLI package, used to pin the workflow installation line. */
export function runningTemraxVersion(): string {
  const manifest = findPackageJSON(import.meta.url);
  if (!manifest) throw new Error('CLI package manifest missing');
  const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown };
  if (typeof version !== 'string' || version.trim() === '')
    throw new Error('CLI package version missing');
  return version;
}

function toolBase(tool: string): string {
  const base = posix.basename(tool.replaceAll('\\', '/')).toLowerCase();
  return base.replace(/\.(?:cmd|bat|exe)$/u, '');
}

/** Recognizes the primary technology from the configured stack and commands for the small example table. */
export function teamExampleKind(
  stack: string,
  commands: readonly TestCommandConfig[],
): TeamExampleKind {
  const tools = commands.map((command) => toolBase(command.tool));
  if (tools.some((tool) => ['mvn', 'mvnw', 'gradle', 'gradlew'].includes(tool))) return 'java';
  if (tools.includes('dotnet')) return 'dotnet';
  if (
    stack === 'node' ||
    tools.some((tool) => ['npm', 'pnpm', 'yarn', 'bun', 'node'].includes(tool))
  )
    return 'javascript';
  if (
    stack === 'python' ||
    tools.some((tool) => ['python', 'python3', 'pytest', 'uv', 'poetry', 'tox'].includes(tool))
  )
    return 'python';
  if (tools.includes('go')) return 'go';
  return 'other';
}

function dotnetSolutions(paths: readonly string[]): readonly string[] {
  return paths
    .filter((path) => /\.slnx?$/iu.test(path) && !/(?:^|\/)(?:bin|obj|node_modules)\//iu.test(path))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

function dotnetSelectedProjects(commands: readonly TestCommandConfig[]): readonly string[] {
  const found = new Set<string>();
  for (const command of commands) {
    if (toolBase(command.tool) !== 'dotnet') continue;
    const cwd = command.cwd && command.cwd !== '.' ? command.cwd.replaceAll('\\', '/') : null;
    for (const arg of command.args ?? []) {
      if (!/\.(?:cs|fs|vb)proj$/iu.test(arg)) continue;
      const normalized = arg.replaceAll('\\', '/');
      if (cwd === null) {
        found.add(normalized);
      } else {
        const joined = posix.join(cwd, normalized);
        found.add(joined.startsWith('./') ? joined : `./${joined}`);
      }
    }
  }
  return [...found].sort();
}

const SOLUTION_FOLDER_GUID = '2150e333-8fdc-42a3-9474-1a3956d46de8';

function solutionMembers(root: string, solutionPath: string): ReadonlySet<string> | null {
  const file = join(root, ...solutionPath.split('/'));
  let text: string;
  try {
    if (!lstatSync(file).isFile()) return null;
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const dir = posix.dirname(solutionPath);
  const normalize = (raw: string): string | null => {
    const clean = raw.trim().replaceAll('\\', '/');
    if (!clean) return null;
    const joined = dir === '.' ? posix.normalize(clean) : posix.normalize(posix.join(dir, clean));
    return joined.startsWith('../') ? null : joined.toLowerCase();
  };
  const found = new Set<string>();
  if (solutionPath.toLowerCase().endsWith('.slnx')) {
    try {
      const doc = readXml(Buffer.from(text));
      const walk = (element: XmlElement) => {
        if (element.name.toLowerCase() === 'project') {
          const path = element.attributes.get('Path') ?? element.attributes.get('path');
          const resolved = path ? normalize(path) : null;
          if (resolved) found.add(resolved);
        }
        for (const child of element.children) walk(child);
      };
      walk(doc);
    } catch {
      return null;
    }
    return found.size > 0 ? found : null;
  }
  const projectLine = /^[ \t]*Project\s*\(\s*"\{([^}"]+)\}"\s*\)\s*=\s*"[^"]*"\s*,\s*"([^"]+)"/gmu;
  for (const match of text.matchAll(projectLine)) {
    if (match[1]!.toLowerCase() === SOLUTION_FOLDER_GUID) continue;
    const resolved = normalize(match[2]!);
    if (resolved) found.add(resolved);
  }
  return found.size > 0 ? found : null;
}

function dotnetRestoreLines(
  commands: readonly TestCommandConfig[],
  paths: readonly string[],
  root?: string,
): readonly string[] {
  const solutions = dotnetSolutions(paths);
  const projects = dotnetSelectedProjects(commands);
  if (solutions.length === 1) {
    const sln = solutions[0]!;
    const slnWord = shellWord(sln);
    if (slnWord !== null) {
      if (projects.length === 0) return [`dotnet restore ${slnWord}`];
      const members = root === undefined ? null : solutionMembers(root, sln);
      if (
        members !== null &&
        projects.every((project) => members.has(posix.normalize(project).toLowerCase()))
      )
        return [`dotnet restore ${slnWord}`];
    }
  }
  if (projects.length > 0) {
    const words = projects.map((project) => shellWord(project));
    if (words.every((word): word is string => word !== null))
      return words.map((word) => `dotnet restore ${word}`);
  }
  return ['dotnet restore'];
}

function dotnetTargets(commands: readonly TestCommandConfig[]): readonly string[] {
  const found = new Set<string>();
  for (const command of commands) {
    if (toolBase(command.tool) !== 'dotnet') continue;
    const args = command.args ?? [];
    for (let i = 0; i < args.length - 1; i += 1) {
      if (args[i] === '-f' && args[i + 1]) found.add(args[i + 1]!);
    }
  }
  return [...found].sort();
}

function needsWindowsRunner(targets: readonly string[]): boolean {
  return targets.some(
    (target) =>
      DOTNET_FRAMEWORK_TARGETS.has(target.toLowerCase()) || DOTNET_WINDOWS_TARGET.test(target),
  );
}

/**
 * Preset hints that the fixed template cannot fill in automatically: every .NET target framework,
 * solution paths, and the Windows runner / service-container limit for .NET Framework targets.
 */
export function teamPresetHints(
  commands: readonly TestCommandConfig[],
  paths: readonly string[],
): readonly string[] {
  const hints: string[] = [];
  const hasDotnet = commands.some((command) => toolBase(command.tool) === 'dotnet');
  if (!hasDotnet) return hints;
  const targets = dotnetTargets(commands);
  const solutions = dotnetSolutions(paths);
  if (targets.length > 0) {
    hints.push(
      `.NET target frameworks configured: ${targets.join(', ')}. Install every matching SDK version in actions/setup-dotnet.`,
    );
  }
  if (solutions.length > 0) {
    hints.push(
      solutions.length === 1
        ? `.NET solution path: ${solutions[0]}.`
        : `.NET solution paths: ${solutions.join(', ')}.`,
    );
  }
  if (needsWindowsRunner(targets)) {
    hints.push(
      'A .NET Framework or -windows target requires a Windows runner (runs-on: windows-latest), where GitHub Actions service containers (services:) cannot run.',
    );
  }
  return hints;
}

function javascriptPackageManager(
  commands: readonly TestCommandConfig[],
  paths: readonly string[],
): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  const tools = commands.map((command) => toolBase(command.tool));
  if (tools.includes('pnpm')) return 'pnpm';
  if (tools.includes('yarn')) return 'yarn';
  if (tools.includes('bun')) return 'bun';
  if (tools.includes('npm') || tools.includes('node')) return 'npm';
  if (paths.includes('pnpm-lock.yaml')) return 'pnpm';
  if (paths.includes('yarn.lock')) return 'yarn';
  if (paths.includes('bun.lock') || paths.includes('bun.lockb')) return 'bun';
  return 'npm';
}

function dotnetSdkVersions(commands: readonly TestCommandConfig[]): readonly string[] {
  const versions = new Set<string>();
  for (const target of dotnetTargets(commands)) {
    const match = /^net(\d+)\.(\d+)(?:-.*)?$/iu.exec(target);
    if (match) versions.add(`${match[1]}.${match[2]}.x`);
  }
  if (versions.size === 0) return ['10.0.x'];
  return [...versions].sort((a, b) => {
    const [aMaj, aMin] = a.split('.').map(Number);
    const [bMaj, bMin] = b.split('.').map(Number);
    return aMaj! - bMaj! || aMin! - bMin!;
  });
}

function pythonInstallerKind(commands: readonly TestCommandConfig[]): 'uv' | 'poetry' | 'pip' {
  const tools = commands.map((command) => toolBase(command.tool));
  if (tools.includes('uv')) return 'uv';
  if (tools.includes('poetry')) return 'poetry';
  return 'pip';
}

function pythonPipInstallArgs(paths: readonly string[]): string {
  if (paths.includes('requirements.txt')) return '-r requirements.txt';
  if (paths.includes('pyproject.toml')) return '.';
  return '-r requirements.txt';
}

function teamBlockLines(
  kind: TeamExampleKind,
  stack: string,
  commands: readonly TestCommandConfig[],
  paths: readonly string[],
  root?: string,
): readonly string[] {
  switch (kind) {
    case 'java':
      return [
        `      - uses: ${JAVA_ACTION}`,
        '        with:',
        '          distribution: temurin',
        "          java-version: '21'",
      ];
    case 'dotnet': {
      const restoreLines = dotnetRestoreLines(commands, paths, root);
      const sdkVersions = dotnetSdkVersions(commands);
      const versionLines =
        sdkVersions.length === 1
          ? [`          dotnet-version: '${sdkVersions[0]}'`]
          : ['          dotnet-version: |', ...sdkVersions.map((v) => `            ${v}`)];
      return [
        `      - uses: ${DOTNET_ACTION}`,
        '        with:',
        ...versionLines,
        '      - run: |',
        ...restoreLines.map((line) => `          ${line}`),
      ];
    }
    case 'javascript': {
      const pm = javascriptPackageManager(commands, paths);
      if (pm === 'pnpm') {
        return [
          '      - run: |',
          '          corepack enable',
          '          pnpm install --frozen-lockfile --ignore-scripts',
        ];
      }
      if (pm === 'yarn') {
        return [
          '      - run: |',
          '          corepack enable',
          '          yarn install --immutable',
        ];
      }
      if (pm === 'bun') {
        return ['      # Install runtimes, tools, services and dependencies your tests need here.'];
      }
      return ['      - run: npm ci --ignore-scripts'];
    }
    case 'python': {
      const installer = pythonInstallerKind(commands);
      if (installer === 'uv') {
        const syncCmd = paths.includes('uv.lock') ? 'uv sync --frozen' : 'uv sync';
        return [
          `      - uses: ${PYTHON_ACTION}`,
          '        with:',
          "          python-version: '3.12'",
          '      - run: |',
          '          python -m pip install uv',
          '          echo "UV_PROJECT_ENVIRONMENT=$RUNNER_TEMP/uv-venv" >> "$GITHUB_ENV"',
          '          echo "UV_PYTHON_INSTALL_DIR=$RUNNER_TEMP/uv-python" >> "$GITHUB_ENV"',
          `          UV_PROJECT_ENVIRONMENT="$RUNNER_TEMP/uv-venv" UV_PYTHON_INSTALL_DIR="$RUNNER_TEMP/uv-python" ${syncCmd}`,
        ];
      }
      if (installer === 'poetry') {
        return ['      # Install runtimes, tools, services and dependencies your tests need here.'];
      }
      const pipArgs = pythonPipInstallArgs(paths);
      const usesPlainPython =
        stack === 'python' ||
        commands.some(({ tool }) => toolBase(tool) === 'python' || toolBase(tool) === 'python3');
      if (usesPlainPython) {
        return [
          `      - uses: ${PYTHON_ACTION}`,
          '        with:',
          "          python-version: '3.12'",
          '      - run: |',
          '          python -m venv --copies "$RUNNER_TEMP/venv"',
          `          "$RUNNER_TEMP/venv/bin/python" -m pip install ${pipArgs} pytest`,
          '          echo "VIRTUAL_ENV=$RUNNER_TEMP/venv" >> "$GITHUB_ENV"',
        ];
      }
      return [
        `      - uses: ${PYTHON_ACTION}`,
        '        with:',
        "          python-version: '3.12'",
        `      - run: python -m pip install ${pipArgs}`,
      ];
    }
    case 'go':
      return [`      - uses: ${GO_ACTION}`, '        with:', "          go-version: '1.24'"];
    case 'other':
      return ['      # Install runtimes, tools, services and dependencies your tests need here.'];
  }
}

export interface WorkflowTemplateInput {
  readonly version: string;
  readonly stack: string;
  readonly commands: readonly TestCommandConfig[];
  readonly paths: readonly string[];
  readonly root?: string;
}

/** Renders `.github/workflows/temrax.yml` from the fixed concept 3.3 template. */
export function renderTeamWorkflow({
  version,
  stack,
  commands,
  paths,
  root,
}: WorkflowTemplateInput): string {
  const kind = teamExampleKind(stack, commands);
  const block = teamBlockLines(kind, stack, commands, paths, root);
  return [
    '# Written by temrax init --team',
    `name: ${TEAM_WORKFLOW_NAME}`,
    'on:',
    '  pull_request:',
    '    branches: [main]',
    '  merge_group:',
    '  workflow_dispatch:',
    'permissions:',
    '  contents: read',
    'jobs:',
    `  ${TEAM_WORKFLOW_NAME}:`,
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 30',
    '    steps:',
    '      # Temrax: change only the version line',
    `      - uses: ${NODE_ACTION}`,
    '        with:',
    "          node-version: '24'",
    `      - run: npm install --prefix "$RUNNER_TEMP/temrax" --ignore-scripts temrax@${version}`,
    '        shell: bash',
    `      - run: '"$RUNNER_TEMP/temrax/node_modules/.bin/temrax" team checkout'`,
    '        shell: bash',
    '        env:',
    '          GITHUB_TOKEN: ${{ github.token }}',
    '',
    '      # Project setup: this block is yours',
    ...block,
    '',
    '      # Temrax: do not change',
    `      - run: '"$RUNNER_TEMP/temrax/node_modules/.bin/temrax" team check'`,
    '        shell: bash',
    '',
  ].join('\n');
}
