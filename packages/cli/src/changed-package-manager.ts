import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { temraxCommand } from './cli-name.ts';
import type { Host } from './host.ts';
import { readManifest } from './presets/javascript-project.ts';

const locks = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock' } as const;
type PackageManager = keyof typeof locks;
const manifestLimit = 1024 * 1024;

// This is advice only. Neither an old lockfile alone nor a declaration alone means a switch.
function declaredManager(root: string, cwd: string): PackageManager | undefined {
  try {
    let folder = root;
    for (const part of cwd.split('/')) {
      if (part === '.') continue;
      if (!part || part === '..' || /[\\:]/u.test(part)) return;
      folder = join(folder, part);
      if (!lstatSync(folder).isDirectory()) return;
    }
    const file = join(folder, 'package.json');
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > manifestLimit) return;
    const declared = readManifest(() => readFileSync(file, 'utf8'), 'package.json')?.[
      'packageManager'
    ];
    if (typeof declared !== 'string') return;
    const tool = /^([^@]+)@[^@\s]+$/u.exec(declared)?.[1];
    if (tool !== 'npm' && tool !== 'pnpm' && tool !== 'yarn') return;
    if (lstatSync(join(folder, locks[tool])).isFile()) return tool;
  } catch {
    // An absent or unreadable file tells us nothing about the package manager.
    return;
  }
}

function managerChanges(repository: string, commands: readonly TestCommandConfig[]) {
  const changed = new Map<string, { previous: string; current: PackageManager }>();
  const packages = commands.filter(({ tool }) => Object.hasOwn(locks, tool));
  for (const [cwd, local] of Map.groupBy(packages, (command) => command.cwd ?? '.')) {
    const current = declaredManager(repository, cwd);
    if (!current) continue;
    const previous = local.find(({ tool }) => tool !== current)?.tool;
    if (previous) changed.set(cwd, { previous, current });
  }
  return changed;
}

export function reportPackageManagerChange(
  host: Pick<Host, 'output'>,
  repository: string,
  commands: readonly TestCommandConfig[],
): void {
  const change = managerChanges(repository, commands).values().next().value;
  if (!change) return;
  const advice =
    `The package manager has changed. The plan calls ${change.previous} and the project now uses ${change.current}. ` +
    `Run "${temraxCommand('init --json')}" on the default branch with the new package files. ` +
    'Compare commands with detectedCommands when available. Review evidence.stack.commands in temrax.config.json and keep all tests and reports.';
  host.output('stderr', Buffer.from(advice + '\n'));
}

export function detectedCommands(
  root: string,
  saved: readonly TestCommandConfig[],
  missing: readonly TestCommandConfig[],
) {
  if (!missing.length) return [];
  const changed = managerChanges(root, saved);
  return missing.filter(({ tool, cwd = '.' }) => tool === changed.get(cwd)?.current);
}
