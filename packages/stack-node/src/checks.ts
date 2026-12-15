// The build and static parts of `stack-node` (REQ-STACK-001, -004, -007, record 0004 decision 11):
// the type check, the build, the format check and the lint as fixed steps the core runs through the
// supervisor. Which checkers run and with which arguments is this adapter's code and the trusted
// selection it is composed with (claim 11, REQ-PROD-013, REQ-STACK-005): the candidate's files only
// decide the targets (which TypeScript configurations exist, in which workspaces) and are input the
// tools read. No script text and no tool configuration ever names a command. Each tool is named
// by its identity in the lockfile (row M7.6n), read as data: planning resolves no module and needs
// no installed `node_modules`.
import { lstatSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { StepDraft } from '@temrax/core/evidence';
import type { CheckKind } from '@temrax/schema/config';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import { readBuildConfiguration, type BuildConfigurationGap } from './build-configuration.ts';
import { launcherIdentity, projectLockfile, projectTools } from './launchers.ts';
import type { Lockfile, LockfileGap } from './lockfile.ts';

/** The check kinds a trusted configuration may require (`evidence.stack.checks`), sorted. */
export const checkKinds: readonly CheckKind[] = Object.freeze([
  'build',
  'format',
  'lint',
  'typecheck',
]);
export type { CheckKind };

export function isCheckKind(value: unknown): value is CheckKind {
  return typeof value === 'string' && (checkKinds as readonly string[]).includes(value);
}

/**
 * The project's workspace folders as the workspace declaration reader found them: repository-
 * relative and sorted, none for a project without a declaration; `unknown` when the declaration
 * was not read completely.
 */
export type WorkspaceFolders =
  | { readonly outcome: 'found'; readonly folders: readonly string[] }
  | { readonly outcome: 'unknown'; readonly reason?: string };

/** Why the adapter cannot name its build and static steps; `describe` then refuses. */
export type CheckRefusalReason =
  | 'workspaces_unknown'
  | 'configuration_unreadable'
  | 'compiler_unavailable'
  | 'typecheck_missing'
  | 'typecheck_incomplete'
  | 'build_configuration_unread'
  | 'build_output_missing'
  | 'build_output_unsafe'
  | 'build_output_shared'
  | 'build_missing'
  | 'format_tool_unavailable'
  | 'lint_tool_unavailable'
  /** A tool's identity cannot be read exactly from a single supported lockfile. */
  | 'launcher_unknown'
  | 'target_not_carried';

export type CheckSteps =
  | { readonly outcome: 'found'; readonly steps: readonly StepDraft[] }
  | {
      readonly outcome: 'refused';
      readonly reason: CheckRefusalReason;
      /** The target folder or configuration file the reason is about, `null` for the project. */
      readonly target: string | null;
      /** Detail for a build configuration or an npm lockfile refusal. */
      readonly gap: BuildConfigurationGap | LockfileGap | null;
    };

export interface CheckInput {
  /** Absolute path of the checkout. */
  readonly root: string;
  /** The kinds the trusted configuration requires (claim 11); each must be planned completely. */
  readonly required: readonly CheckKind[];
  readonly workspaces: WorkspaceFolders;
}

/**
 * Flags that keep the compiler's build information out of the run, for the check and the build. The
 * build adds `--noEmitOnError`: a compiler that reports an error (an input outside `rootDir`, an
 * output that would overwrite an input) writes nothing, where it would otherwise still emit, and
 * possibly outside the output folders.
 */
const noBuildInformation = ['--incremental', 'false', '--composite', 'false', '--pretty', 'false'];
/** Folder names a build output may never be or lie in: Git's, the installation's, Temrax's own. */
const reservedSegments = new Set(['.git', 'node_modules', '.temrax']);
/** A repository-relative folder as the step schema's `path` carries it. */
const pathPattern =
  /^(?=.{1,1000}$)(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:*?"<>|]+(?:\/(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:*?"<>|]+)*$/u;

class Refused extends Error {
  readonly reason: CheckRefusalReason;
  readonly target: string | null;
  readonly gap: BuildConfigurationGap | LockfileGap | null;

  constructor(
    reason: CheckRefusalReason,
    target: string | null,
    gap: BuildConfigurationGap | LockfileGap | null = null,
  ) {
    super(reason);
    this.reason = reason;
    this.target = target;
    this.gap = gap;
  }
}

/** A configuration file of the checkout: `true` for a regular file, `false` when absent. */
function hasFile(root: string, path: string): boolean {
  try {
    const entry = lstatSync(join(root, ...path.split('/')));
    if (entry.isFile()) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
  }
  // A link, a folder or an entry that cannot be read is no configuration the adapter can name.
  throw new Refused('configuration_unreadable', path);
}

const inFolder = (folder: string, name: string) => (folder === '.' ? name : `${folder}/${name}`);

/** The label of a target's step: the kind alone for the root, else with the folder's name. */
function labelFor(kind: string, folder: string, taken: Set<string>): string {
  const slug = folder
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const base = folder === '.' ? kind : `${kind}-${slug}`.slice(0, 58).replace(/-+$/u, '');
  let label = base;
  for (let suffix = 2; taken.has(label); suffix += 1) label = `${base}-${suffix}`;
  taken.add(label);
  return label;
}

function staticStep(
  label: string,
  stepClass: 'build' | 'static',
  tool: string,
  args: readonly string[],
  outputs: readonly string[],
  target: string,
): StepDraft {
  const draft: StepDraft = {
    label,
    class: stepClass,
    testKind: null,
    runner: null,
    members: [],
    command: { tool, args: [...args], cwd: '.' },
    inputs: 'repository',
    outputs: [...outputs].sort(),
    resources: [],
    needs: { window: false, capture: false },
    fixed: true,
    risks: [],
    criteria: [],
  };
  // Every argument must be one the step grammar carries; a target it cannot carry has no step.
  if (!stepDraftIsCanonical(draft)) throw new Refused('target_not_carried', target);
  return draft;
}

// Paths compared as a case-insensitive file system would: names that differ only in case or
// Unicode form name one folder there.
const folded = (path: string) => path.normalize('NFC').toLowerCase();
/** Whether `folder` is `path` or holds it. */
const holds = (folder: string, path: string) =>
  folded(path) === folded(folder) || folded(path).startsWith(folded(folder) + '/');
/** Whether one folder is the other or holds it. */
const nested = (one: string, other: string) => holds(one, other) || holds(other, one);

/**
 * The output folder `folder` of the build configuration `file`, or a refusal: inside the
 * checkout, below the root, carried by the path grammar, outside Git's, the installation's and
 * Temrax's folders (names compared as a case-insensitive file system that drops trailing dots and
 * spaces would), and holding none of the `kept` paths: the configuration files it was read from
 * and every target folder, so never a workspace.
 */
function outputFolder(folder: string, file: string, kept: readonly string[]): string {
  const unsafe =
    folder === '.' ||
    folder === '..' ||
    folder.startsWith('../') ||
    !pathPattern.test(folder) ||
    folder
      .split('/')
      .some((segment) => reservedSegments.has(segment.toLowerCase().replace(/[. ]+$/u, ''))) ||
    kept.some((path) => holds(folder, path));
  if (unsafe) throw new Refused('build_output_unsafe', file);
  return folder + '/';
}

/** The lockfile, read once when a step first needs a tool; `launcher_unknown` when it is not read. */
type Tools = () => Lockfile;

function toolsOf(root: string, folders: readonly string[]): Tools {
  let read: Lockfile | null = null;
  return () => {
    if (read === null) {
      const found = projectLockfile(root, folders);
      if (found.outcome !== 'read') {
        if (found.file === undefined) throw new Refused('launcher_unknown', 'pnpm-lock.yaml');
        throw new Refused('launcher_unknown', found.file, found.gap);
      }
      // The original three checks share a plan. An unrelated test runner cannot block it.
      for (const tool of [projectTools.compiler, projectTools.format, projectTools.lint]) {
        const gap = found.lockfile.npmGaps?.get(tool.package);
        if (gap) throw new Refused('launcher_unknown', 'package-lock.json', gap);
      }
      read = found.lockfile;
    }
    return read;
  };
}

/** The step tool of `tool` as `importer` declares it; `null` when the importer does not declare it. */
function declaredTool(
  tools: Tools,
  importer: string,
  tool: { readonly package: string; readonly bin: string },
  target: string | null,
): string | null {
  const read = launcherIdentity(tools(), importer, tool);
  if (read.outcome === 'unknown') throw new Refused('launcher_unknown', target);
  return read.outcome === 'found' ? read.tool : null;
}

/**
 * The compiler of a target (REQ-STACK-007): the root's for the root; for a workspace its own where
 * its importer declares `typescript`, else the root's where the root importer declares it (a hoisted
 * compiler); anything else is no compiler of the workspace.
 */
function compilerFor(tools: Tools, folder: string): string {
  if (folder !== '.') {
    const own = declaredTool(tools, folder, projectTools.compiler, folder);
    if (own !== null) return own;
  }
  const root = declaredTool(tools, '.', projectTools.compiler, folder === '.' ? null : folder);
  if (root === null) throw new Refused('compiler_unavailable', folder === '.' ? null : folder);
  return root;
}

function typecheckSteps(
  root: string,
  tools: Tools,
  targets: readonly string[],
  taken: Set<string>,
): StepDraft[] {
  const configured = targets.filter((folder) => hasFile(root, inFolder(folder, 'tsconfig.json')));
  return configured.map((folder) =>
    staticStep(
      labelFor('typecheck', folder, taken),
      'static',
      compilerFor(tools, folder),
      ['--noEmit', ...noBuildInformation, '-p', inFolder(folder, 'tsconfig.json')],
      [],
      folder,
    ),
  );
}

/**
 * One build step per target whose build configuration (`tsconfig.build.json`, else
 * `tsconfig.json`) emits, with the configuration's output folders as its outputs.
 */
function buildSteps(
  root: string,
  tools: Tools,
  targets: readonly string[],
  taken: Set<string>,
): StepDraft[] {
  const steps: StepDraft[] = [];
  const outputs: string[] = [];
  for (const folder of targets) {
    const file = [inFolder(folder, 'tsconfig.build.json'), inFolder(folder, 'tsconfig.json')].find(
      (candidate) => hasFile(root, candidate),
    );
    if (file === undefined) continue;
    const read = readBuildConfiguration(root, file);
    if (read.outcome !== 'read')
      throw new Refused('build_configuration_unread', read.file, read.gap);
    if (!read.emits) continue;
    if (read.outDir === null) throw new Refused('build_output_missing', file);
    const own = [
      ...new Set(
        [read.outDir, read.declarationDir]
          .filter((value) => value !== null)
          .map((value) => outputFolder(value, file, [...read.files, ...targets])),
      ),
    ];
    // The core removes a step's outputs before it runs: no two steps may share or nest a folder.
    if (own.some((output) => outputs.some((other) => nested(other, output.slice(0, -1)))))
      throw new Refused('build_output_shared', file);
    outputs.push(...own.map((output) => output.slice(0, -1)));
    steps.push(
      staticStep(
        labelFor('build', folder, taken),
        'build',
        compilerFor(tools, folder),
        [...noBuildInformation, '--noEmitOnError', '-p', file],
        own,
        folder,
      ),
    );
  }
  return steps;
}

/** At most this many entries are looked at in one workspace for a TypeScript file. */
const maximumEntries = 200_000;
/** A TypeScript source or declaration file, as the compiler reads them. */
const typeScriptFile = /\.(?:[cm]?ts|tsx)$/iu;

/**
 * Whether the workspace `folder` holds a TypeScript file outside `node_modules` and hidden folders.
 * A link on the way, an entry that cannot be read or a folder too large to walk is unknown: the
 * required check refuses rather than treat the workspace as holding none.
 */
function holdsTypeScript(root: string, folder: string): boolean {
  let seen = 0;
  const walk = (path: string): boolean => {
    let entries;
    try {
      entries = readdirSync(join(root, ...path.split('/')), { withFileTypes: true });
    } catch {
      throw new Refused('typecheck_incomplete', path);
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > maximumEntries) throw new Refused('typecheck_incomplete', folder);
      const name = `${path}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Refused('typecheck_incomplete', name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        if (walk(name)) return true;
      } else if (typeScriptFile.test(entry.name)) return true;
    }
    return false;
  };
  return walk(folder);
}

/** The format check or the lint with the project's own tool, run once over the whole checkout. */
function toolStep(tools: Tools, kind: 'format' | 'lint', taken: Set<string>): StepDraft {
  const [tool, args] =
    kind === 'format'
      ? ([projectTools.format, ['--check', '.']] as const)
      : ([projectTools.lint, ['--max-warnings', '0', '.']] as const);
  const named = declaredTool(tools, '.', tool, null);
  if (named === null)
    throw new Refused(
      kind === 'format' ? 'format_tool_unavailable' : 'lint_tool_unavailable',
      null,
    );
  return staticStep(labelFor(kind, '.', taken), 'static', named, [...args], [], '.');
}

/**
 * The fixed build and static steps of the project in `root`. The type check runs for every
 * TypeScript configuration of the root and of each workspace, as it did for the root alone; the
 * build, the format check and the lint run only when the trusted configuration requires them. A
 * required kind the adapter cannot plan completely refuses, as does a workspace declaration that
 * was not read completely: never a plan that lacks a check it presents as covered.
 */
export function checkSteps(input: CheckInput): CheckSteps {
  const { root } = input;
  const required = new Set(input.required);
  try {
    if (input.workspaces.outcome !== 'found') throw new Refused('workspaces_unknown', null);
    const folders = input.workspaces.folders;
    const taken = new Set<string>();
    const tools = toolsOf(root, folders);
    const typecheck = typecheckSteps(root, tools, ['.', ...folders], taken);
    if (required.has('typecheck')) {
      if (typecheck.length === 0) throw new Refused('typecheck_missing', null);
      // Without a root configuration, each workspace with TypeScript files needs its own: one left
      // out would drop its check unseen. A root configuration is taken to cover the others.
      if (!hasFile(root, 'tsconfig.json'))
        for (const folder of folders)
          if (!hasFile(root, inFolder(folder, 'tsconfig.json')) && holdsTypeScript(root, folder))
            throw new Refused('typecheck_incomplete', folder);
    }
    const steps = [...typecheck];
    if (required.has('build')) {
      // A project with workspaces builds them; the root of such a project is their shared base.
      const build = buildSteps(root, tools, folders.length > 0 ? folders : ['.'], taken);
      if (build.length === 0) throw new Refused('build_missing', null);
      steps.push(...build);
    }
    if (required.has('format')) steps.push(toolStep(tools, 'format', taken));
    if (required.has('lint')) steps.push(toolStep(tools, 'lint', taken));
    return { outcome: 'found', steps };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { outcome: 'refused', reason: error.reason, target: error.target, gap: error.gap };
  }
}
