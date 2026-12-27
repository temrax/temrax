// Project commands come from the protected base. A command owns only the path list it declares.
// Unscoped commands and `"paths": "repository"` always run but never own a path for narrowing.
import type { StackConfig, TestCommandConfig } from '@temrax/schema/config';
import type { BasePlan } from '@temrax/schema/verify';
import { canonicalJson } from './canonical.ts';
import { changedPaths, trackedEntries, type GitRepository } from './git.ts';
import { enforcingCovers } from './guard.ts';
import { basePlan, type StepDraft } from './plan.ts';
import type { BaseConfiguration } from './provenance.ts';
import { VerifyRefusal } from './refusal.ts';

export interface CommandSelection {
  readonly run: readonly TestCommandConfig[];
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

// Narrowing compares exact Git path spellings so a differently cased folder on Linux (`Web/`)
// never claims ownership under `web/` and skips another command.
function exactCovers(prefix: string, path: string): boolean {
  if (!prefix.endsWith('/')) return path === prefix;
  const folder = prefix.slice(0, -1);
  return path === folder || path.startsWith(prefix);
}

/** A failed diff never narrows the run. Admission and wrapper checks still need exact paths,
 * so recover those independently from both trees. An unreadable tree still blocks verification. */
export async function readCommandChange(
  repository: GitRepository,
  base: string,
  head: string,
  stack: StackConfig,
  list = changedPaths,
) {
  let changed: string[];
  try {
    changed = await list(repository, base, head);
  } catch (error) {
    if (
      !(error instanceof VerifyRefusal) ||
      error.code !== 'git_failed' ||
      stack.adapter !== 'command' ||
      !stack.commands?.some((command) => Array.isArray(command.paths))
    )
      throw error;
    const files = async (commit: string) =>
      new Map(
        (await trackedEntries(repository, commit))
          .filter((entry) => entry.mode !== '040000')
          .map((entry) => [entry.path, entry.mode + entry.object]),
      );
    const before = await files(base);
    const after = await files(head);
    const paths = new Set([...before.keys(), ...after.keys()]);
    changed = [...paths].filter((path) => before.get(path) !== after.get(path)).sort();
    return { changed, commands: selectCommands(stack, null), recovered: true };
  }
  return { changed, commands: selectCommands(stack, changed), recovered: false };
}

export function requiresAllCommands(stack: StackConfig): boolean {
  return (
    stack.adapter === 'command' && !!stack.commands?.some((command) => command.paths !== undefined)
  );
}

export function selectCommands(
  stack: StackConfig,
  changed: readonly string[] | null,
): CommandSelection {
  const commands = stack.adapter === 'command' ? (stack.commands ?? []) : [];
  const all = { run: commands, skipped: [] };
  if (!changed?.length || !commands.some((command) => Array.isArray(command.paths))) return all;
  const wrappers = commands.flatMap((command) => command.wrapper ?? []);
  if (
    changed.some(
      (path) =>
        enforcingCovers('temrax.config.json', path) ||
        wrappers.some((prefix) => enforcingCovers(prefix, path)),
    )
  )
    return all;

  const unowned = new Set(changed);
  const run: TestCommandConfig[] = [];
  const skipped = [];
  for (const command of commands) {
    const paths = command.paths;
    if (paths === undefined || paths === 'repository') {
      run.push(command);
      continue;
    }
    const matches = changed.filter((path) => paths.some((prefix) => exactCovers(prefix, path)));
    for (const path of matches) unowned.delete(path);
    if (matches.length) run.push(command);
    else skipped.push({ name: command.name, reason: 'No changed path matched this command.' });
  }
  return unowned.size || !run.length ? all : { run, skipped };
}

export const commandTool = (name: string) => `command-${name}`;
export const commandMember = (name: string) => `.temrax/commands/${name}`;
export const commandReportFolder = (name: string) => `.temrax/reports/${name}`;
export const commandIndex = (name: string) => `${commandReportFolder(name)}.json`;

/** The adapter and the independent recheck derive the same obligation from a command name. */
export function commandStep(name: string): StepDraft {
  return {
    label: name,
    class: 'test',
    testKind: 'project',
    runner: 'command',
    members: [commandMember(name)],
    command: { tool: commandTool(name), cwd: '.', args: [`--report=${commandIndex(name)}`] },
    inputs: 'repository',
    outputs: [commandIndex(name)],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  };
}

/** The full adapter variant binds tree recovery into the v1 plan digest. It can only add obligations. */
export function expectedCommandPlan(
  revision: string,
  base: BaseConfiguration,
  changed: readonly string[],
  full: boolean,
): BasePlan {
  const { run } = selectCommands(base.settings.stack, full ? null : changed);
  return basePlan({
    base: revision,
    configuration: { digest: base.digest, unknownPolicy: base.settings.verify.unknown },
    adapter: { name: full ? 'command-full' : 'command', version: 1 },
    changed,
    unknown: [],
    groups: run.map(({ name }) => ({ group: name, steps: [commandStep(name)] })),
  });
}

/** Reconstruct the exact obligations from the protected base, including on a later successful diff. */
export function commandPlanMatches(
  plan: BasePlan,
  base: BaseConfiguration,
  changed: readonly string[],
  recovered = false,
): boolean {
  const full = plan.adapter.name === 'command-full';
  if (full && !base.settings.stack.commands?.some((c) => Array.isArray(c.paths))) return false;
  if (!full && recovered && selectCommands(base.settings.stack, changed).skipped.length)
    return false;
  return canonicalJson(expectedCommandPlan(plan.base, base, changed, full)) === canonicalJson(plan);
}
