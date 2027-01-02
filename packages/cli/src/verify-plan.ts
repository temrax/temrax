// What `temrax verify` composes before a run: the candidate's Git facts, the base's configuration,
// the installed stack adapter through the supervisor, the change plan, the step facts the adapter
// gives for the planned groups and the case inventory with the listings run through the
// supervisor. Every rule is `@temrax/verify`'s; this module only wires the trusted parts.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ConfigRefusal, mergeGovernanceSettings } from '@temrax/core/config';
import {
  identifyStep,
  stackAdapter,
  type Qualification,
  type StackAdapter,
  type StackResult,
  type StackTransport,
} from '@temrax/core/evidence';
import type { StepReport } from '@temrax/schema/stack-protocol';
import type { BasePlan, ContractHead } from '@temrax/schema/verify';
import {
  bindLaunchers,
  checkSteps,
  projectWorkspaces,
  type CheckKind,
  type LauncherOutcome,
} from '@temrax/stack-node';
import {
  baseConfiguration,
  blobBytes,
  canonicalJson,
  fileBlob,
  commandTool,
  readCommandChange,
  type CommandSelection,
  versionChange,
  checkContract,
  checkSubmodules,
  hidingIgnoreFiles,
  isWorkingTreeClean,
  recordDigest,
  withBusyRead,
  usesRepositoryHead,
  planChange,
  commitsAt,
  treePaths,
  untrustedConfigurationKeys,
  VerifyRefusal,
  type BaseConfiguration,
  type GitRepository,
  type ImpactSelected,
  type Obligation,
  type ToolCommand,
} from '@temrax/verify';
import { invalidDescription } from './adapter-diagnostic.ts';
import { commandsOf, settingsProblem } from './commands/settings.ts';
import { cures } from './cures.ts';
import { isGitFailure } from './git-version.ts';
import type { Host } from './host.ts';
import { lockedProjectFileAdvice } from './outcome.ts';
import { CliRefusal } from './outcome.ts';
import { isPytestConfig, pytestMarkerFilter } from './presets/python.ts';
import { isInstalledStack, languageRunners, supervisedStackTransport } from './stacks.ts';
import { checkProblem, suiteProblem } from './suite-problem.ts';
import { listingArguments } from './verify-reports.ts';

/** Where verify keeps its state below the CLI's state folder. */
export interface VerifyPlaces {
  readonly root: string;
  readonly evidence: string;
  readonly journal: string;
  readonly results: string;
  /** The parent of the job directories of all verifications. */
  readonly jobRoot: string;
}

/** The places of a verification that owns its checkout (`checkout-owner.ts`): only it has jobs. */
export interface OwnedPlaces extends VerifyPlaces {
  /** The folder of its own job directories. */
  readonly jobs: string;
  /** Where its report folders lie until it ends: each has this name with an ending of its own. */
  readonly reports: string;
}

export function verifyPlaces(state: string): VerifyPlaces {
  const root = join(state, 'verify');
  return {
    root,
    evidence: join(root, 'evidence'),
    journal: join(root, 'journal'),
    results: join(root, 'results'),
    jobRoot: join(root, 'jobs'),
  };
}

/** The step environment, or the refusal of an ambiguous one. Ask before any state exists. */
export function knownEnvironment(host: Pick<Host, 'platform' | 'environment'>) {
  const environment = stepEnvironment(host.platform, host.environment);
  if (environment !== null) return environment;
  throw new CliRefusal(
    'environment_ambiguous',
    'a variable of the step environment is given twice',
  );
}

/** The environment profile: the explicit environment of every step and the tools by name. */
export interface Profile {
  readonly commandChange?: {
    readonly base: string;
    readonly head: string;
    readonly digest: string;
    readonly change: Awaited<ReturnType<typeof readCommandChange>>;
  };
  readonly environment: Readonly<Record<string, string>>;
  readonly tools: ReadonlyMap<string, ToolCommand>;
}

// The variables a step receives, each as the platform spells it; nothing else of the CLI's own
// environment reaches a step. No credential name is among them.
const WINDOWS_NAMES = [
  'APPDATA',
  'ComSpec',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'SystemDrive',
  'SystemRoot',
  'TEMP',
  'TMP',
  'TZ',
  'USERPROFILE',
  'windir',
] as const;
const POSIX_NAMES = ['HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'TMPDIR', 'TZ', 'USER'] as const;

/**
 * The explicit environment: each name of the platform's list once, under its listed spelling, and
 * the `added` names of the base's configuration. Windows names compare without case; two spellings
 * with different values are ambiguous (`null`).
 */
export function stepEnvironment(
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>>,
  added: readonly string[] = [],
): Record<string, string> | null {
  const fixed: readonly string[] = platform === 'win32' ? WINDOWS_NAMES : POSIX_NAMES;
  const listed = new Set(fixed.map((name) => name.toLowerCase()));
  const names = [
    ...fixed,
    ...added.filter((name) =>
      platform === 'win32' ? !listed.has(name.toLowerCase()) : !fixed.includes(name),
    ),
  ];
  const chosen: Record<string, string> = {};
  for (const name of names) {
    const values = new Set<string>();
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) continue;
      if (platform === 'win32' ? key.toLowerCase() === name.toLowerCase() : key === name)
        values.add(value);
    }
    if (values.size > 1) return null;
    const [value] = values;
    if (value !== undefined) chosen[name] = value;
  }
  return chosen;
}

/** Why planning stopped before a plan could be counted. */
export type PlanStop =
  | 'unsafe_git_configuration'
  | 'unsupported_submodule'
  | 'head_unresolved'
  | 'no_change'
  | 'base_unresolved'
  | 'configuration_refused'
  | 'store_unsupported'
  | 'adapter_unknown'
  | 'checks_unsupported'
  | 'commands_unsupported'
  | 'format_unknown'
  | 'tool_missing'
  | 'tool_not_executable'
  | 'argument_unsafe'
  | 'folder_missing'
  | 'report_tracked'
  | 'wrapper_changed'
  | 'contract_unauthorized'
  | 'contract_superseded'
  | 'adapter_refused'
  | 'steps_conflicting'
  | 'selection_unknown'
  | 'uncovered'
  | 'steps_incomplete';

export class PlanStopped extends Error {
  readonly stop: PlanStop;
  readonly issue?: ConfigRefusal['issue'];
  readonly detail: Readonly<Record<string, unknown>>;
  readonly skippedCommands: CommandSelection['skipped'];
  constructor(
    stop: PlanStop,
    detail: Readonly<Record<string, unknown>> = {},
    skippedCommands: CommandSelection['skipped'] = [],
    issue?: ConfigRefusal['issue'],
  ) {
    super(stop);
    this.name = 'PlanStopped';
    this.stop = stop;
    this.issue = issue;
    this.detail = issue ? { ...detail, ...issue } : detail;
    this.skippedCommands = skippedCommands;
  }
}

/** What the adapter's `steps` answer (and `describe`, for fixed steps) said of one planned step. */
export interface StepFacts {
  readonly qualification: Qualification;
  readonly report: StepReport | null;
  readonly listing: StackStepEntry['listing'];
}
type StackStepEntry = Extract<
  StackResult<'steps'>,
  { outcome: 'answered' }
>['output']['steps'][number];

export interface PlannedChange {
  readonly pytestMarker?: string;
  readonly commands: CommandSelection;
  readonly submodules?: Awaited<ReturnType<typeof checkSubmodules>>['pins'];
  readonly reportRoot?: string;
  readonly candidate: GitRepository;
  readonly head: string;
  readonly tree: string;
  readonly base: string;
  readonly configuration: BaseConfiguration;
  readonly adapter: StackAdapter;
  readonly basePlan: BasePlan;
  readonly selection: ImpactSelected;
  readonly facts: ReadonlyMap<string, StepFacts>;
  readonly checks: readonly CheckKind[];
}

export interface PlanInput {
  readonly teamCommit?: string;
  readonly queueRepository?: string;
  /** Absent for planning without inventory or execution. */
  readonly reportRoot?: string;
  readonly host: Host;
  readonly candidate: GitRepository;
  readonly base: string;
  readonly contract: ContractHead;
  readonly profile: Profile;
  readonly profileDigest: string;
  readonly places: OwnedPlaces;
  /** The answer of `checkedBase` for `base`, when the caller already has it. */
  readonly configuration?: BaseConfiguration;
  /**
   * The commit to plan; the checkout's `HEAD` when absent. The queue run's P plans the group commit
   * in the records repository, whose `HEAD` is something else.
   */
  readonly head?: string;
  /**
   * The folder the stack adapter reads, when it is not the candidate's work tree: P's read-only work
   * tree of the group commit (`writeReadOnlyTree`), which is no Git work tree. Git facts are still
   * read from `candidate`.
   */
  readonly checkout?: string;
  /** Command name for lock advice when a submodule file is held on Windows. */
  readonly command?: string;
}

const refusals = [VerifyRefusal, ConfigRefusal];
const isRefusal = (error: unknown) => refusals.some((kind) => error instanceof kind);

/**
 * The installed stack adapter the base's configuration names, with the base's check kinds, run out
 * of process through the supervisor in the checkout with the profile's environment, bound to
 * `tree`. The caller has checked that the adapter is installed and its check kinds are supported.
 */
export function installedAdapter(
  host: Host,
  candidate: GitRepository,
  configuration: BaseConfiguration,
  tree: string,
  input: InstalledOptions,
): StackAdapter {
  return stackAdapter(installedTransport(host, candidate, configuration, input), tree);
}

interface InstalledOptions {
  readonly profile: Pick<Profile, 'environment'>;
  readonly pytestMarker?: string;
  readonly commands?: CommandSelection;
  readonly places: OwnedPlaces;
  readonly reportRoot?: string;
}

function installedTransport(
  host: Host,
  candidate: GitRepository,
  configuration: BaseConfiguration,
  input: InstalledOptions,
): StackTransport {
  const adapter = configuration.settings.stack.adapter;
  if (!isInstalledStack(adapter)) throw new PlanStopped('adapter_unknown');
  return supervisedStackTransport({
    execution: host.execution(join(input.places.jobs, 'adapter')),
    node: host.node,
    adapter,
    pytestMarker: input.pytestMarker !== undefined,
    checks: [...(configuration.settings.stack.checks ?? [])],
    commands: input.commands?.run ?? commandsOf(configuration.settings.stack),
    cwd: candidate.repository,
    environment: input.profile.environment,
    reportRoot: input.reportRoot,
  });
}

/** Keep the cause local to this description. Other calls keep the normal stack protocol. */
function planAdapter(
  transport: StackTransport,
  tree: string,
  root: string,
  configuration: BaseConfiguration,
): StackAdapter {
  return {
    ...stackAdapter(transport, tree),
    async describe() {
      let failure: unknown;
      const description = await stackAdapter(
        {
          async exchange(request) {
            try {
              return await transport.exchange(request);
            } catch (error) {
              failure = error;
              throw error;
            }
          },
        },
        tree,
      ).describe();
      if (description.outcome === 'answered') return description;
      if (description.outcome === 'invalid')
        throw new PlanStopped('adapter_refused', invalidDescription(description.reason, failure));
      throw new PlanStopped('adapter_refused', {
        cause: description.reason,
        hint: 'The adapter refused to describe this project. Check the configured tests and tools on the base commit.',
        ...checkCause(root, configuration),
        ...suiteCause(root, configuration),
      });
    },
  };
}

/**
 * The base's configuration at `base`, read from Git after the repository's own Git configuration
 * was checked and the base resolved exactly. Throws `PlanStopped` otherwise.
 */
export async function readBase(candidate: GitRepository, base: string): Promise<BaseConfiguration> {
  // The repository's own Git configuration is read before any other Git call can act on it.
  const keys = await untrustedConfigurationKeys(candidate);
  if (keys.length > 0) throw new PlanStopped('unsafe_git_configuration', { keys });
  try {
    return await baseConfiguration(candidate, base);
  } catch (error) {
    if (error instanceof ConfigRefusal && error.code === 'unsupported_source')
      throw new PlanStopped('base_unresolved');
    // A failed call of Git says nothing about the configuration.
    if (!isRefusal(error) || isGitFailure(error)) throw error;
    throw new PlanStopped(
      'configuration_refused',
      { code: (error as ConfigRefusal | VerifyRefusal).code },
      [],
      error instanceof ConfigRefusal ? error.issue : undefined,
    );
  }
}

/**
 * The base's configuration at `base` with the checks every verify operation makes before an
 * adapter runs: the repository's own Git configuration first, the base resolved exactly, a local
 * store, an installed adapter and check kinds it supports. Throws `PlanStopped` otherwise.
 */
export async function checkedBase(
  candidate: GitRepository,
  base: string,
): Promise<BaseConfiguration> {
  const configuration = await readBase(candidate, base);
  const settings = configuration.settings;
  if (settings.store.destination !== 'local') throw new PlanStopped('store_unsupported');
  if (!isInstalledStack(settings.stack.adapter)) throw new PlanStopped('adapter_unknown');
  // Only the `node` adapter has build and static parts: a base that requires check kinds of another
  // adapter is refused, never planned without them.
  const checks = [...(settings.stack.checks ?? [])];
  if (settings.stack.adapter !== 'node' && checks.length > 0)
    throw new PlanStopped('checks_unsupported', { checks });
  const problem = settingsProblem(settings.stack);
  if (problem !== null) throw new PlanStopped(problem.stop, problem.detail);
  return configuration;
}

/**
 * Stops the plan unless the contract head may be a delivery's input: a version-2 head must be its
 * package's latest authorized revision in the contract store the base's configuration names, judged
 * with the base's approvers; a version-1 head reads as before.
 */
async function checkBoundContract(
  candidate: GitRepository,
  configuration: BaseConfiguration,
  contract: ContractHead,
): Promise<void> {
  if (usesRepositoryHead(configuration.config, recordDigest(contract))) return;
  const ref = configuration.settings.git.contractRef;
  const store = ref === undefined ? null : { ...candidate, ref };
  const { approvers } = mergeGovernanceSettings(configuration.config);
  const check = await checkContract(store, contract, approvers);
  if (check.outcome === 'refused') throw new PlanStopped(check.reason);
}

// Both queue planning and execution use the installed runner's real group, case inventory
// and commands. A missing or ambiguous release check cannot yield an empty green plan.
function releaseAdapter(adapter: StackAdapter): StackAdapter {
  const file = 'scripts/test/release-version.test.ts';
  return {
    ...adapter,
    async describe() {
      const result = await adapter.describe();
      return result.outcome !== 'answered'
        ? result
        : {
            ...result,
            output: { ...result.output, fixed: [] },
          };
    },
    async affected(paths) {
      const result = await adapter.affected(paths);
      if (result.outcome !== 'answered') return result;
      const tests = result.output.tests.filter((test) => test.path === file);
      const groups = result.output.groups.filter((group) => group.members.includes(file));
      if (tests.length !== 1 || groups.length !== 1) throw new PlanStopped('uncovered');
      return {
        ...result,
        output: { tests, groups: [{ group: groups[0]!.group, members: [file] }], unknown: [] },
      };
    },
  };
}

// Only this plan sees these answers. Its installed adapter already binds the checkout,
// tree, environment, checks and selected commands. Keep later execution on the original.
function planningAdapter(
  adapter: StackAdapter,
  name: string,
  root: string,
  required: readonly CheckKind[],
): StackAdapter {
  if (name !== 'node' && name !== 'command') return adapter;
  type Groups = Parameters<StackAdapter['steps']>[0];
  let description: StackResult<'describe'> | undefined;
  let last: { groups: Groups; answer: StackResult<'steps'> } | undefined;

  // Live reads may invalidate a supervised result, never supply its replacement.
  // Command steps depend only on the bound names and the ordered request. Only
  // the built-in Node runner derives all obligations from its members alone.
  function sameSuite(groups: Groups): boolean {
    if (name === 'command') return true;
    const group = groups[0];
    if (groups.length !== 1 || group?.group !== 'node') return false;
    try {
      return languageRunners('node', root).every((runner) => {
        const tests = runner.tests();
        return (
          tests.outcome === 'found' &&
          (runner.runner === 'node'
            ? canonicalJson([...tests.files].sort()) === canonicalJson(group.members)
            : tests.files.length === 0)
        );
      });
    } catch {
      return false;
    }
  }

  function sameChecks(answer: StackResult<'describe'>): boolean {
    if (name === 'command') return true;
    if (!last || !sameSuite(last.groups)) return false;
    try {
      const current = checkSteps({ root, required, workspaces: projectWorkspaces(root) });
      return (
        current.outcome === 'found' &&
        answer.outcome === 'answered' &&
        canonicalJson(current.steps) === canonicalJson(answer.output.fixed)
      );
    } catch {
      return false;
    }
  }

  return {
    ...adapter,
    async describe() {
      if (description && sameChecks(description)) return structuredClone(description);
      const result = await adapter.describe();
      description = result.outcome === 'answered' ? structuredClone(result) : undefined;
      return result;
    },
    async steps(groups) {
      if (last && canonicalJson(last.groups) === canonicalJson(groups) && sameSuite(groups))
        return structuredClone(last.answer);
      const answer = await adapter.steps(groups);
      last = answer.outcome === 'answered' ? structuredClone({ groups, answer }) : undefined;
      return answer;
    },
  };
}

/** A candidate cannot enable deselection by adding or replacing its pytest settings. */
async function knownPytestMarker(
  repository: GitRepository,
  base: string,
  changed: readonly string[],
): Promise<string | undefined> {
  // Some filesystems ignore Unicode format characters or trailing dots and spaces.
  // Only opt into deselection for ordinary root filenames and changed basenames.
  const ordinary = (path: string) =>
    /^[\x20-\x7e]+$/u.test(posix.basename(path)) && !/[. ]$/u.test(path);
  const configPath = (path: string) => isPytestConfig(path.toLowerCase());
  if (
    changed.some(
      (path) =>
        !ordinary(path) || configPath(path) || /^conftest\.py$/iu.test(posix.basename(path)),
    )
  )
    return undefined;
  const paths = await treePaths(repository, base);
  if (paths.some((path) => !path.includes('/') && !ordinary(path))) return undefined;
  const configs = paths.filter(configPath);
  const [file] = configs;
  if (!file || configs.length !== 1 || !isPytestConfig(file)) return undefined;
  const blob = await fileBlob(repository, base, file);
  if (!blob) return undefined;
  const text = (await blobBytes(repository, blob)).toString('utf8');
  return pytestMarkerFilter(file, text, paths);
}

/**
 * The base's configuration and the change plan of the checkout's `HEAD` against `base`, with the
 * step facts of every planned step. Throws `PlanStopped` when there is nothing to count.
 */
export async function planCandidate(input: PlanInput): Promise<PlannedChange> {
  const { candidate, base, host } = input;
  const configuration = input.configuration ?? (await checkedBase(candidate, base));
  await checkBoundContract(candidate, configuration, input.contract);
  const [found] = await commitsAt(candidate, [input.head ?? 'HEAD']);
  if (!found || (input.head !== undefined && found.commit !== input.head))
    throw new PlanStopped('head_unresolved');
  const { commit: head, tree } = found;
  const {
    value: { pins, issue },
    busy,
  } = await withBusyRead(() => checkSubmodules(candidate, head, base, { copy: input.checkout }));
  if (issue) {
    const locked = busy.submodule ?? busy.tree;
    throw new PlanStopped(
      'unsupported_submodule',
      locked === undefined
        ? issue
        : { ...issue, hint: lockedProjectFileAdvice(locked, input.command ?? 'verify run') },
    );
  }
  const prepared = input.profile.commandChange;
  if (
    prepared &&
    (prepared.base !== base || prepared.head !== head || prepared.digest !== configuration.digest)
  )
    throw new PlanStopped('head_unresolved');
  const { changed, commands, recovered } =
    prepared?.change ??
    (await readCommandChange(candidate, base, head, configuration.settings.stack));
  // A caller without the commands of the base, such as a merge queue, cannot run them.
  const absent = commands.run.find(({ name }) => !input.profile.tools.has(commandTool(name)));
  if (absent)
    throw new PlanStopped(
      'tool_missing',
      {
        command: absent.name,
        hint: 'This operation does not run project test commands yet.',
      },
      commands.skipped,
    );
  const settings = configuration.settings;
  const checks = [...(settings.stack.checks ?? [])];
  const reader =
    input.checkout === undefined ? candidate : { ...candidate, repository: input.checkout };
  // Only a manual trial or proposed rules can run against the exact event commit itself.
  if (changed.length === 0 && !(head === base && input.teamCommit === head))
    throw new PlanStopped('no_change', { hint: cures.noChange });
  const release =
    input.queueRepository === 'temrax/temrax' &&
    settings.stack.adapter === 'node' &&
    usesRepositoryHead(configuration.config, recordDigest(input.contract)) &&
    changed.includes('packages/cli/package.json') &&
    (await versionChange(candidate, base, head));
  const pytestMarker =
    settings.stack.adapter === 'python'
      ? await knownPytestMarker(candidate, base, changed)
      : undefined;
  const marker = pytestMarker === undefined ? {} : { pytestMarker };
  const transport = installedTransport(host, reader, configuration, {
    ...input,
    commands,
    ...marker,
  });
  const installed = planAdapter(transport, tree, reader.repository, configuration);
  const adapter = release ? releaseAdapter(installed) : installed;
  const planning = release
    ? adapter
    : planningAdapter(adapter, settings.stack.adapter, reader.repository, checks);
  const planned = await planChange({
    adapter: planning,
    base,
    tree,
    treePaths: await treePaths(candidate, head),
    changed,
    configuration: { digest: configuration.digest, unknownPolicy: settings.verify.unknown },
    profile: input.profileDigest,
    contract: input.contract,
    // Tier 1: no graph source is installed, so nothing is narrowed and the whole suite is planned.
    graphs: { sources: [], cache: null },
  });
  if (planned.outcome !== 'planned') {
    const stop: PlanStop =
      planned.reason === 'adapter_refused'
        ? 'adapter_refused'
        : planned.reason === 'uncovered'
          ? 'uncovered'
          : 'selection_unknown';
    throw new PlanStopped(stop, {
      unknown: planned.unknown,
      tests: planned.tests,
      ...(stop === 'adapter_refused'
        ? {
            ...checkCause(reader.repository, configuration),
            ...suiteCause(reader.repository, configuration),
          }
        : {}),
    });
  }
  const basePlan = recovered
    ? { ...planned.basePlan, adapter: { ...planned.basePlan.adapter, name: 'command-full' } }
    : planned.basePlan;
  const facts = await stepFacts(planning, basePlan, planned.selection);
  return {
    ...marker,
    commands,
    ...(pins.length ? { submodules: pins } : {}),
    candidate,
    head,
    tree,
    base,
    configuration,
    adapter,
    reportRoot: input.reportRoot,
    basePlan,
    selection: planned.selection,
    facts,
    checks: release ? [] : checks,
  };
}

/**
 * Why the `node` adapter cannot plan its fixed steps, for the operator (the protocol answers only
 * `unavailable`): its `checkSteps` reason and target, read from the files as the adapter reads them.
 * Nothing for another adapter or when the fixed steps plan (the refusal lies elsewhere).
 */
function checkCause(root: string, configuration: BaseConfiguration) {
  const { adapter, checks } = configuration.settings.stack;
  return (adapter === 'node' && checkProblem(root, checks ?? [])) || {};
}

/** Why the adapter of a language found no tests, with the cure; nothing when it found some. */
function suiteCause(root: string, configuration: BaseConfiguration) {
  const { adapter } = configuration.settings.stack;
  const problem = adapter === 'node' || adapter === 'python' ? suiteProblem(adapter, root) : null;
  return problem ?? {};
}

/**
 * The adapter's facts of every step of the base plan: its `steps` answer for the selected groups
 * and, for the fixed steps of `describe`, no listing and no report. A step of the plan the adapter
 * says nothing of stops the plan; facts are never invented.
 */
export async function stepFacts(
  adapter: StackAdapter,
  basePlan: BasePlan,
  selection: ImpactSelected,
): Promise<ReadonlyMap<string, StepFacts>> {
  const facts = new Map<string, StepFacts>();
  const answer = await adapter.steps(selection.groups);
  if (answer.outcome !== 'answered') throw new PlanStopped('adapter_refused');
  const described = await adapter.describe();
  if (described.outcome !== 'answered') throw new PlanStopped('adapter_refused');
  for (const entry of answer.output.steps) {
    const id = identifyStep(entry.step).id;
    const fact = {
      qualification: entry.qualification,
      report: entry.report,
      listing: entry.listing,
    };
    const known = facts.get(id);
    // One step named in several groups is one obligation: its facts must agree, else neither
    // answer is taken (a blocked qualification is never overwritten by a qualified one).
    if (known !== undefined && canonicalJson(known) !== canonicalJson(fact))
      throw new PlanStopped('steps_conflicting', { step: id });
    facts.set(id, fact);
  }
  for (const draft of described.output.fixed) {
    const id = identifyStep(draft).id;
    if (!facts.has(id))
      facts.set(id, {
        qualification: { outcome: 'qualified', reason: null },
        report: null,
        listing: null,
      });
  }
  const missing = basePlan.steps.filter((step) => !facts.has(step.id)).map((step) => step.id);
  if (missing.length > 0) throw new PlanStopped('steps_incomplete', { steps: missing });
  return facts;
}

/** The obligations of every step of the base plan, with the adapter's facts. */
export function obligationsOf(planned: PlannedChange): Obligation[] {
  return planned.basePlan.steps.map((step) => {
    const facts = planned.facts.get(step.id)!;
    return { step, qualification: facts.qualification, report: facts.report };
  });
}

/**
 * Whether `relative` (a repository-relative POSIX path) may be written inside `checkout`: every
 * existing entry on its way is a real folder, no link, at the path its name gives (no case alias),
 * and the last entry, when it exists, is a regular file. A path that leaves the checkout is never
 * safe.
 */
export function writablePath(checkout: string, relative: string, folder = false): boolean {
  const segments = relative.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
    return false;
  const real = realpathSync.native(checkout);
  let current = checkout;
  let expected = real;
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    expected = join(expected, segment);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      return false;
    }
    if (stats.isSymbolicLink()) return false;
    const file = index === segments.length - 1 && !folder;
    if (file ? !stats.isFile() : !stats.isDirectory()) return false;
    // The entry must be at the spelling its name gives: a file or folder whose name differs only in
    // case (or by a short-name alias) is another entry and is never removed or written.
    let resolved;
    try {
      resolved = realpathSync.native(current);
    } catch {
      return false;
    }
    if (resolved !== expected) return false;
  }
  return true;
}

/**
 * The answer with every step in `unlisted` marked `failed`: a step whose listing did not run to a
 * successful end has no inventory, whatever the adapter says of a missing report (an adapter may
 * answer `not_listable` for it, which would count no listed case and pass).
 */
export function withFailedListings(
  answer: StackResult<'inventory'>,
  unlisted: ReadonlySet<string>,
): StackResult<'inventory'> {
  if (answer.outcome !== 'answered' || unlisted.size === 0) return answer;
  return {
    outcome: 'answered',
    output: {
      steps: answer.output.steps.map((entry) =>
        unlisted.has(entry.step)
          ? { step: entry.step, outcome: 'failed' as const, files: null }
          : entry,
      ),
    },
  };
}

/** The project tools a run bound, and how each one bound (row M7.6n). */
export interface BoundLaunchers {
  readonly launchers: ReadonlyMap<string, ToolCommand>;
  readonly report: readonly {
    readonly tool: string;
    readonly package: string | null;
    readonly version: string | null;
    readonly outcome: LauncherOutcome;
  }[];
}

/**
 * Binds the plan's project tools (`pkg-` tools, named by identity) to the launchers installed in
 * the checkout at `root`: a bound tool runs as the profile's `node` with its launcher; the others
 * stay unbound and the report names why.
 */
export function boundLaunchers(
  root: string,
  basePlan: BasePlan,
  tools: ReadonlyMap<string, ToolCommand>,
): BoundLaunchers {
  const named = basePlan.steps
    .map((step) => step.command.tool)
    .filter((tool) => tool.startsWith('pkg-'));
  if (named.length === 0) return { launchers: new Map(), report: [] };
  const node = tools.get('node');
  const bindings = bindLaunchers(root, named);
  const launchers = new Map<string, ToolCommand>();
  for (const binding of bindings)
    if (binding.outcome === 'bound' && node !== undefined)
      launchers.set(binding.tool, {
        executable: node.executable,
        args: [...node.args, binding.launcher!],
      });
  return {
    launchers,
    report: bindings.map((binding) => ({
      tool: binding.tool,
      package: binding.identity?.package ?? null,
      version: binding.identity?.version ?? null,
      outcome: binding.outcome,
    })),
  };
}

/**
 * The stack adapter's inventory of the base plan's test steps. A step whose listing exists runs it
 * first through the supervisor with the profile. A listing that cannot run safely, whose tool the
 * profile does not have, whose end is not confirmed or whose exit code is not 0 is `failed`, so the
 * plan cannot be counted and a run blocks `inventory_missing`; only a step without a listing is
 * left to the adapter's `listed` or `not_listable`.
 */
export async function countInventory(
  host: Host,
  planned: PlannedChange,
  profile: Profile,
  places: OwnedPlaces,
  options?: { readonly requireConfirmedEnd?: boolean; readonly exact?: boolean },
): Promise<StackResult<'inventory'>> {
  const checkout = planned.candidate.repository;
  const tests = planned.basePlan.steps.filter((step) => step.class === 'test');
  const reports: { step: string; report: string }[] = [];
  const unlisted = new Set<string>();
  const execution = host.execution(join(places.jobs, 'listing'));
  const { launchers } = boundLaunchers(checkout, planned.basePlan, profile.tools);
  const listed = tests.filter((step) => (planned.facts.get(step.id)?.listing ?? null) !== null);
  const hiding = () => hidingIgnoreFiles(planned.candidate, planned.head);
  const before = listed.length === 0 ? null : await hiding();
  for (const step of tests) {
    const listing = planned.facts.get(step.id)?.listing ?? null;
    if (listing === null) continue;
    // Every way out of this loop body but the last line leaves the step without an inventory.
    unlisted.add(step.id);
    const tool =
      profile.tools.get(listing.tool) ??
      (listing.tool === step.command.tool ? launchers.get(listing.tool) : undefined);
    if (tool === undefined) continue;
    const cwd = listing.cwd === '.' ? '' : listing.cwd;
    if (cwd !== '' && !writablePath(checkout, cwd, true)) continue;
    const root = planned.reportRoot;
    if (
      !root ||
      !listing.stdout ||
      realpathSync.native(root) !== root ||
      !writablePath(root, listing.report)
    )
      continue;
    const reportFile = join(root, ...listing.report.split('/'));
    mkdirSync(join(reportFile, '..'), { recursive: true });
    if (!writablePath(root, listing.report)) continue;
    const result = await execution({
      executable: tool.executable,
      cwd: cwd === '' ? checkout : join(checkout, ...cwd.split('/')),
      args: [...tool.args, ...listingArguments(root, step, listing)],
      env: { ...profile.environment },
      input: '',
    });
    // A shared aggregate holder must survive an uncertain listing, even if the
    // adapter could otherwise return a usable inventory.
    if (options?.requireConfirmedEnd && result.started && !result.confirmedEnd)
      throw new Error('Unconfirmed listing end');
    if (
      !result.started ||
      !result.confirmedEnd ||
      result.aborted ||
      result.expired ||
      result.code !== 0
    )
      continue;
    // A listing may run project code. Never follow a replacement or overwrite a file it planted.
    try {
      if (realpathSync.native(root) !== root || !writablePath(root, listing.report)) continue;
      writeFileSync(reportFile, result.stdout, { flag: 'wx' });
    } catch {
      continue;
    }
    reports.push({ step: step.id, report: listing.report });
    unlisted.delete(step.id);
  }
  // A listing loads the test files. When one of them touched an ignore file that no commit holds, it can
  // have hidden what else it wrote, so the listings say nothing. What everybody sees is `dirty_tree`.
  if (
    before !== null &&
    (await hiding()) !== before &&
    (await isWorkingTreeClean(planned.candidate, planned.head))
  )
    for (const step of listed) unlisted.add(step.id);
  return withFailedListings(
    await planned.adapter.inventory(tests, reports, options?.exact),
    unlisted,
  );
}
