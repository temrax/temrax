// `temrax agents apply`: writes one of three setups into `temrax.config.json` in the working folder.
// It changes nothing in Git, writes only what the reader of Temrax accepts, and only when every named writer
// has a reviewer of another family.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ConfigRefusal, fromVersion8, resolveConfig, reviewSettings } from '@temrax/core/config';
import type { EffectiveConfig, RequiredReview } from '@temrax/core/config';
import { deriveRequired } from '@temrax/gate';
import type { TestCommandConfig } from '@temrax/schema/config';
import { bundledCatalog, priceEntry } from '@temrax/pricing';
import { enforcingCovers, isAncestor, resolveCommit } from '@temrax/verify';
import { temraxCommand } from '../cli-name.ts';
import type { Host } from '../host.ts';
import { configuredKeyNames } from '../keys.ts';
import { choice as oneOf, parseOptions, requiredValue } from '../options.ts';
import type { ParsedOptions } from '../options.ts';
import { diagnoseMissingOrigin, missingOriginNextStep } from '../origin-default.ts';
import { CliRefusal, EXIT } from '../outcome.ts';
import type { ExitCode } from '../outcome.ts';
import { projectFiles } from '../commands/setup.ts';
import { CLAUDE_SETTINGS, foreignChangesIn, setupFilesIn } from '../init.ts';
import { gitExecutable } from '../settings.ts';
import { shellWord } from '../shell-word.ts';
import { authorLabel, labelOf, providerOf, PROVIDERS, readComputer } from './computer.ts';
import { changesOf, editJson } from './json-edit.ts';
import { canRunQaProvider, IMAGE_ROLE } from './hints.ts';
import { describeAgents, effortsOf } from './matrix.ts';
import type { AgentEntry, AgentMatrix, Author } from './matrix.ts';
import {
  baseKnowsCriteria,
  checkout,
  currentBranch,
  fingerprintOf,
  freeBranch,
  hasOriginRemote,
  headInBase,
  isCommitted,
  isNonGithubOrigin,
  isUnpushedOrigin,
  readFile,
  readMain,
} from './read.ts';
import type { FileRead } from './read.ts';
import {
  configChangedRefusal,
  readOwnConfigWithRetry,
  replaceOwnConfig,
} from './replace-config.ts';
import {
  applyTemplate,
  exceedsSetups,
  IMAGE_CHECKER,
  OWN_FILE,
  qaRoleOf,
  reviewRoleOf,
  routeAfter,
  sameUnit,
  secondRolesOf,
  SETUPS,
  writersIn,
} from './template.ts';
import type { Choice, ConfigFile, Unit } from './template.ts';
import { appliedText, deliveryLines, deliverySteps } from './text.ts';
import type { AgentWriteOutcome, AgentWritePolicy, Applied, DeliveryStep, Notice } from './text.ts';

/** The options of a command that writes the file. */
export const WRITE_OPTIONS = {
  '--expect': 'value',
  '--repository': 'value',
  '--git': 'value',
} as const;

const APPLY_OPTIONS = {
  '--setup': 'value',
  '--writers': 'value',
  '--reviewers': 'value',
  '--qa': 'value',
  '--image': 'value',
  '--scope': 'value',
  '--pay': 'value',
  ...WRITE_OPTIONS,
} as const;

/**
 * What `temrax init` left here: what Git takes, and what it ignores. File by file, because a folder
 * can hold what somebody else put there.
 */
export async function setupFilesFor(
  root: string,
  git: string,
  host: Host,
  files: Awaited<ReturnType<typeof projectFiles>>,
  commands: readonly TestCommandConfig[],
  own: Parameters<typeof foreignChangesIn>[5],
) {
  const present = setupFilesIn(host, root, files.paths, commands);
  // Git stops at a path that it ignores and adds nothing then.
  const { stdout } = spawnSync(git, ['check-ignore', '-z', '--stdin'], {
    ...{ cwd: root, windowsHide: true, encoding: 'utf8' },
    input: present.join('\0'),
  });
  const named = new Set((stdout ?? '').split('\0'));
  const ignored = present.filter((path) => named.has(path));
  const kept = present.filter((path) => !named.has(path));
  // No command holds a name that a shell or Git would read in another way.
  const unsafe = kept.filter((path) => shellWord(path) === null);
  // What somebody else has changed since the setup is theirs to commit.
  const safe = kept.filter((path) => !unsafe.includes(path));
  // Settings that setup cannot read are no file of it, unless somebody broke them since.
  const settings = existsSync(join(root, CLAUDE_SETTINGS)) && !present.includes(CLAUDE_SETTINGS);
  const looked = settings ? [...safe, CLAUDE_SETTINGS] : safe;
  const foreign = await foreignChangesIn(host, root, files, looked, commands, own);
  // The commands are there for the configuration, so it goes along with a word about the change.
  const taken = safe.filter((path) => path === OWN_FILE || !foreign.includes(path));
  return { taken, ignored, unsafe, foreign };
}

/**
 * Single rule for whether this repository is still in first-time setup (going directly to the
 * default branch) rather than an already-configured project (going through `temrax deliver`).
 * Shared by `deliveryPlanFor` and `workingDeliverySteps`.
 */
function isFirstSetup(input: {
  readonly head: string | null;
  readonly headHasConfig: boolean;
  readonly mainState: FileRead['state'];
  readonly unpushedWithCommits: boolean;
  readonly assignmentsCount: number;
}): boolean {
  if (input.head !== null && input.headHasConfig) return false;
  return (
    input.unpushedWithCommits ||
    input.mainState === 'missing' ||
    (input.mainState === 'read' && input.assignmentsCount === 0)
  );
}

/**
 * Decides the next Git step (`setup`, `wait`, or `pr`) and setup/foreign/ignored notices shared
 * across `agents apply`, `agents review`, and `agents set`.
 */
export async function deliveryPlanFor(
  root: string,
  git: string,
  host: Host,
  commands: readonly TestCommandConfig[],
  own: Parameters<typeof foreignChangesIn>[5],
): Promise<{
  readonly main: Awaited<ReturnType<typeof readMain>>;
  readonly next: Applied['next'];
  readonly notices: readonly Notice[];
}> {
  // Git is asked before the write, so a question it cannot answer leaves the file as it was.
  const main = await readMain(root, git);
  const head = await resolveCommit({ repository: root, git }, 'HEAD');
  const headHasConfig = head !== null && (await isCommitted(root, head, git));
  // The rules on the base also cover a local setup that has not been committed yet.
  const base = main.file;
  const canDeliver = base.state === 'read';
  const assignments = canDeliver
    ? deriveRequired({ config: base.config, changed: [OWN_FILE], contract: null }).assignments
    : [];
  const files = await projectFiles(host, root);
  const branch = main.file.state === 'unknown' ? currentBranch(root, git) : null;
  const safeBranch = branch !== null && shellWord(branch) !== null ? branch : null;
  const hasOrigin = main.file.state === 'unknown' ? hasOriginRemote(root, git) : true;
  const unpushedOrigin =
    head !== null &&
    main.file.state === 'unknown' &&
    safeBranch !== null &&
    isUnpushedOrigin(root, git);
  const localOnlyWithCommits =
    head !== null && main.file.state === 'unknown' && safeBranch !== null && !hasOrigin;
  const unpushedWithCommits = unpushedOrigin || localOnlyWithCommits;
  const firstPush =
    main.file.state === 'unknown' && safeBranch !== null && head !== null
      ? localOnlyWithCommits
        ? { branch: safeBranch, pushBeforeSetup: false, hasOrigin }
        : unpushedOrigin
          ? { branch: safeBranch, pushBeforeSetup: true, hasOrigin: true }
          : undefined
      : undefined;
  const setup = isFirstSetup({
    head,
    headHasConfig,
    mainState: main.file.state,
    unpushedWithCommits,
    assignmentsCount: assignments.length,
  })
    ? await setupFilesFor(root, git, host, files, commands, own)
    : null;
  const { ignored: left = [], unsafe = [] } = setup ?? {};
  // Only claim `Criterion none: only Temrax settings` when HEAD carries no commit outside the base.
  const settingsOnlyCriteria =
    (await headInBase(root, head, main.commit, git)) &&
    (await baseKnowsCriteria(root, main.commit, git));
  let next: Applied['next'];
  if (setup)
    next = {
      kind: 'setup',
      files: setup.taken,
      knowsCriteria: settingsOnlyCriteria,
      ...(firstPush ? { firstPush } : {}),
    };
  else if (unpushedWithCommits && safeBranch !== null) {
    // Setup is already committed locally on `HEAD`, but `origin` still holds no pushed branch (or no remote).
    const headConfig = await readFile(
      { kind: 'base', repository: root, commit: head!, gitExecutable: git },
      '',
      '',
    );
    const matchesHead =
      headConfig.state === 'read' && headConfig.fingerprint === fingerprintOf(own.edited);
    const headRequiresPr =
      headConfig.state === 'read' &&
      deriveRequired({ config: headConfig.config, changed: [OWN_FILE], contract: null }).assignments
        .length > 0;
    next = {
      kind: 'setup',
      files: matchesHead || headRequiresPr ? [] : [OWN_FILE],
      knowsCriteria: settingsOnlyCriteria,
      firstPush: {
        branch: safeBranch,
        pushBeforeSetup: hasOrigin,
        hasOrigin,
        committedSetup: headRequiresPr ? 'needs-pr' : 'direct',
      },
    };
  } else if (main.file.state !== 'read') {
    next = waitNextFor(root, git, main.file);
  } else {
    next = {
      kind: 'pr',
      branch: await freeBranch(root, git),
      isReviewed: assignments.some(({ qa }) => qa !== 'only'),
      needsQa: assignments.some(({ qa }) => qa !== undefined),
      knowsCriteria: settingsOnlyCriteria,
      github: !(await isNonGithubOrigin(root, git, host.home)),
    };
  }
  const commitsOwnFile =
    canDeliver || (next.kind === 'setup' && setup === null && next.files.includes(OWN_FILE));
  const changed =
    setup?.foreign ??
    (commitsOwnFile ? await foreignChangesIn(host, root, files, [OWN_FILE], commands, own) : []);
  const foreign = changed.filter((path) => path !== OWN_FILE);
  const notices: Notice[] = [
    ...(left.length > 0
      ? [
          {
            check: false,
            text: `Git ignores ${left.join(', ')}, so the commands below leave that out.`,
          },
        ]
      : []),
    ...(foreign.length < changed.length
      ? [
          {
            check: false,
            text: `${OWN_FILE} already held changes that are not committed and that temrax init does not write by itself, or another version of it is staged. The commands below commit the whole file as it is in the folder, so look at it first.`,
          },
        ]
      : []),
    ...(foreign.length > 0
      ? [
          {
            check: true,
            text: `A change that is not from temrax init is in ${foreign.join(', ')}, so the commands below leave that out. Look at it and commit it as well: the setup needs these files.`,
          },
        ]
      : []),
    ...(unsafe.length > 0
      ? [
          {
            check: true,
            text: `A shell or Git could read a name in another way, so the commands below leave this out: ${unsafe.join(', ')}. Add it yourself.`,
          },
        ]
      : []),
  ];
  return { main, next, notices };
}

/** Builds the wait step for an unreadable main branch, using X's no-origin/no-commits hint when applicable. */
function waitNextFor(
  root: string,
  git: string,
  file: Exclude<FileRead, { readonly state: 'read' }>,
): Extract<Applied['next'], { readonly kind: 'wait' }> {
  const missing = file.state === 'unknown' ? diagnoseMissingOrigin(root, git) : null;
  if (missing !== null && (missing.kind === 'no_commits' || missing.kind === 'no_origin')) {
    const advice = missingOriginNextStep(missing, temraxCommand('init'));
    return { kind: 'wait', reason: file.state, cause: advice.cause, next: advice.next };
  }
  return { kind: 'wait', reason: file.state };
}

/**
 * Computes the remaining Git delivery steps for a working-tree `temrax.config.json` that differs
 * from the default branch, omitting steps already completed (commit, push) so the live UI stays
 * accurate across commit -> push -> landed refreshes.
 */
export async function workingDeliverySteps(
  root: string,
  git: string,
  host: Host,
  main: {
    readonly branch: string | null;
    readonly commit: string | null;
    readonly file: FileRead;
  },
  workingFingerprint: string,
  workingConfig: EffectiveConfig,
): Promise<readonly DeliveryStep[] | null> {
  const head = await resolveCommit({ repository: root, git }, 'HEAD');
  const headConfig =
    head === null
      ? null
      : await readFile(
          { kind: 'base', repository: root, commit: head, gitExecutable: git },
          '',
          '',
        );
  const committed = headConfig?.state === 'read' && headConfig.fingerprint === workingFingerprint;
  const branch = currentBranch(root, git);
  const safeBranch = branch !== null && shellWord(branch) !== null ? branch : null;
  const defaultShort = main.branch?.replace(/^(?:refs\/remotes\/)?origin\//u, '') ?? null;
  const onFeatureBranch = Boolean(safeBranch && defaultShort && safeBranch !== defaultShort);

  let pushed = false;
  if (committed && head !== null && safeBranch !== null) {
    const remoteCommit =
      (await resolveCommit({ repository: root, git }, `refs/remotes/origin/${safeBranch}`)) ??
      (await resolveCommit({ repository: root, git }, '@{u}'));
    if (remoteCommit === head) {
      pushed = true;
    } else if (
      remoteCommit !== null &&
      (await isAncestor({ repository: root, git }, head, remoteCommit))
    ) {
      const remoteConfig = await readFile(
        { kind: 'base', repository: root, commit: remoteCommit, gitExecutable: git },
        '',
        '',
      );
      pushed = remoteConfig.state === 'read' && remoteConfig.fingerprint === workingFingerprint;
    }
  }

  let next: Applied['next'];
  if (!committed) {
    let edited: string;
    try {
      edited = await readOwnConfigWithRetry(join(root, OWN_FILE), host.platform);
    } catch {
      return null;
    }
    const commands =
      'evidence' in workingConfig && workingConfig.evidence.stack.adapter === 'command'
        ? (workingConfig.evidence.stack.commands ?? [])
        : [];
    const planned = await deliveryPlanFor(root, git, host, commands, {
      edited,
      edit: () => null,
    });
    next =
      planned.next.kind === 'pr' && onFeatureBranch && safeBranch
        ? { ...planned.next, branch: safeBranch, onBranch: true }
        : planned.next;
  } else if (main.file.state === 'unknown' && safeBranch !== null && isUnpushedOrigin(root, git)) {
    next = {
      kind: 'setup',
      files: [],
      committed: true,
      pushed,
      firstPush: {
        branch: safeBranch,
        pushBeforeSetup: true,
        hasOrigin: true,
        committedSetup: 'direct',
      },
    };
  } else if (main.file.state !== 'read') {
    next = waitNextFor(root, git, main.file);
  } else {
    const headHasConfig = head !== null && (await isCommitted(root, head, git));
    const assignments = deriveRequired({
      config: main.file.config,
      changed: [OWN_FILE],
      contract: null,
    }).assignments;
    if (
      isFirstSetup({
        head,
        headHasConfig,
        mainState: main.file.state,
        unpushedWithCommits: false,
        assignmentsCount: assignments.length,
      })
    ) {
      next = {
        kind: 'setup',
        files: [OWN_FILE],
        committed: true,
        pushed,
      };
    } else {
      const targetBranch = onFeatureBranch && safeBranch ? safeBranch : await freeBranch(root, git);
      next = {
        kind: 'pr',
        branch: targetBranch,
        isReviewed: assignments.some(({ qa }) => qa !== 'only'),
        needsQa: assignments.some(({ qa }) => qa !== undefined),
        knowsCriteria:
          (await headInBase(root, head, main.commit, git)) &&
          (await baseKnowsCriteria(root, main.commit, git)),
        github: !(await isNonGithubOrigin(root, git, host.home)),
        committed: true,
        pushed: onFeatureBranch && pushed,
        onBranch: onFeatureBranch,
      };
    }
  }

  return deliverySteps({
    changes: [],
    notices: [],
    matrix: {
      schemaVersion: workingConfig.schemaVersion,
      gate: 'required',
      setup: 'verify',
      matrix: [],
      agents: [],
      pairings: [],
      shares: [],
      limits: { maxBudgetUsd: 0, budgetPolicy: 'stop', timeoutMs: 0 },
      hints: [],
    },
    fingerprint: workingFingerprint,
    main: main.branch,
    inEffect: false,
    next,
  });
}

export const invalid = (name: string, takes: string) =>
  new CliRefusal('invalid_option', `option ${name} takes ${takes}`);

/** The items between the commas, each named once. */
export function itemsOf(value: string, name: string, takes: string): string[] {
  const items = value.split(',').map((item) => item.trim());
  if (items.includes('') || new Set(items).size < items.length) throw invalid(name, takes);
  return items;
}

/**
 * Tokens separated by commas and/or whitespace for list options whose members never contain spaces.
 * Accepts both comma-separated lists and whitespace-separated lists (as forwarded by PowerShell's
 * npm shim), while refusing empty comma segments or whitespace-only values.
 */
export function splitTokens(value: string, name: string, takes: string): string[] {
  const segments = value.split(',').map((item) => item.trim());
  if (segments.includes('')) throw invalid(name, takes);
  return segments.flatMap((segment) => segment.split(/\s+/u));
}

/** Unique tokens separated by commas and/or whitespace, each named once. */
export function tokenItemsOf(value: string, name: string, takes: string): string[] {
  const items = splitTokens(value, name, takes);
  if (new Set(items).size < items.length) throw invalid(name, takes);
  return items;
}

function listOf(options: ParsedOptions, name: string, takes: string): string[] | undefined {
  const value = options.value(name);
  return value === undefined ? undefined : itemsOf(value, name, takes);
}

function tokenListOf(options: ParsedOptions, name: string, takes: string): string[] | undefined {
  const value = options.value(name);
  return value === undefined ? undefined : tokenItemsOf(value, name, takes);
}

function writersOf(options: ParsedOptions, file: ConfigFile): string[] {
  const providers = Object.values(PROVIDERS);
  const takes = `one or more of ${providers.map(({ writer }) => writer).join(', ')}, separated by commas`;
  const given = tokenListOf(options, '--writers', takes)?.map((name) => {
    const found = providers.find(({ writer }) => writer === name);
    if (!found) throw invalid('--writers', takes);
    return found.family;
  });
  const writers = given ?? writersIn(file);
  if (writers.length === 0)
    throw new CliRefusal('missing_option', `Name who writes here: --writers takes ${takes}.`);
  return [...new Set(writers)];
}

/** A model and its effort. The provider follows from the file, the price catalog or the name. */
export function unitOf(
  name: string,
  text: string,
  config: EffectiveConfig,
  payment: 'subscription' | 'api',
): Unit {
  if (/\s/u.test(text)) throw invalid(name, '<model>:<effort>, for example gpt-6.1-sol:xhigh');
  const [, model, effort] = /^([^\s]+):([a-z][a-z0-9_-]*)$/u.exec(text) ?? [];
  if (!model || !effort) throw invalid(name, '<model>:<effort>, for example gpt-6.1-sol:xhigh');
  const known = config.models.find((profile) => profile.model === model);
  const provider =
    known?.provider ??
    priceEntry(bundledCatalog, model)?.provider ??
    Object.entries(PROVIDERS).find(([, { family }]) => model.startsWith(`${family}-`))?.[0];
  const family = known?.family ?? (provider && providerOf(provider)?.family);
  if (!provider || !family)
    throw invalid(
      name,
      'models of OpenAI, Anthropic and Google, or one that is already in the file',
    );
  const efforts = effortsOf(provider, model, payment);
  if (efforts && !efforts.includes(effort))
    throw invalid(name, `one of the efforts ${efforts.join(', ')} for that model`);
  return { provider, family, model, effort };
}

/** `on` for the suggestion, `off` for none, or a model of OpenAI: only those check pictures. */
function imageOf(
  text: string | undefined,
  config: EffectiveConfig,
  payment: 'subscription' | 'api',
): Unit | null | undefined {
  if (text === undefined) return undefined;
  if (text === 'off') return null;
  const unit = text === 'on' ? IMAGE_CHECKER : unitOf('--image', text, config, payment);
  if (unit.provider !== IMAGE_CHECKER.provider)
    throw invalid('--image', 'on, off or a model of OpenAI, because only those check pictures');
  return unit;
}

/** Paths as the gate compares them: from the project folder, a folder with a slash at its end. */
function scopeOf(options: ParsedOptions, root: string): RequiredReview['paths'] | undefined {
  const takes = 'repository, or paths in the project separated by commas and without wildcards';
  const items = listOf(options, '--scope', takes);
  if (items?.length === 1 && items[0] === 'repository') return 'repository';
  // The whole project and a part of it. A folder of that name is `./repository`.
  if (items?.includes('repository')) throw invalid('--scope', takes);
  return items?.map((item) => {
    const path = item.replaceAll('\\', '/').replace(/^\.\//u, '');
    const segments = path.replace(/\/$/u, '').split('/');
    if (
      isAbsolute(item) ||
      /[*?:"<>|]/u.test(path) ||
      segments.some((segment) => ['', '.', '..'].includes(segment))
    )
      throw invalid('--scope', takes);
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    // What is not there yet can become a folder. With the slash the path covers a file of the name, too.
    return (stat === undefined || stat.isDirectory()) && !path.endsWith('/') ? `${path}/` : path;
  });
}

function choiceOf(
  options: ParsedOptions,
  file: ConfigFile,
  config: EffectiveConfig,
  root: string,
): Choice {
  requiredValue(options, '--setup');
  const setup = oneOf(options, '--setup', SETUPS, 'verify');
  const image = options.value('--image');
  const checksPictures = image !== undefined && image !== 'off';
  const foreign = {
    verify: [
      ...['--writers', '--reviewers', '--qa', '--scope'],
      // Without a review only an image check is paid for.
      ...(checksPictures ? [] : ['--pay']),
    ],
    review: ['--qa'],
    'review-and-qa': [],
  }[setup].find((name) => options.value(name) !== undefined);
  if (foreign) throw new CliRefusal('invalid_option', `--setup ${setup} takes no ${foreign}`);
  const isOn = reviewSettings(config).required.length > 0;
  const isOneFamily = reviewSettings(config).familyMode === 'single-family';
  if (setup === 'verify' && isOn && isOneFamily)
    throw new CliRefusal(
      'agents_unsupported',
      'This project reviews within one family (review.familyMode). No setup covers that, so turn the review off by hand. Nothing was written.',
    );
  if (setup !== 'verify' && isOneFamily && !options.value('--reviewers'))
    throw new CliRefusal(
      'agents_unsupported',
      'This project reviews within one family (review.familyMode). A setup would end that, so name reviewers of another family with --reviewers, or change the file by hand. Nothing was written.',
    );
  const pay =
    options.value('--pay') === undefined
      ? undefined
      : oneOf(options, '--pay', ['subscription', 'api'], 'subscription');
  const { payment } = routeAfter(file, { setup, pay });
  const checker = imageOf(image, config, payment);
  if (
    payment === 'api' &&
    file.router?.maxBudgetUsd === 0 &&
    (setup !== 'verify' || checksPictures)
  )
    throw new CliRefusal(
      'budget_exceeded',
      'The budget of a job is 0 USD. Set router.maxBudgetUsd to what one job over an API key may cost, for example 10. Nothing was written.',
    );
  if (setup === 'verify') return { setup, writers: [], pay, image: checker };
  const given = options.value('--qa');
  const plan = given === undefined ? undefined : unitOf('--qa', given, config, payment);
  if (plan && !canRunQaProvider(plan.provider))
    throw invalid('--qa', 'a model of Anthropic, because only those write a QA plan');
  if (
    setup === 'review-and-qa' &&
    checker &&
    qaRoleOf(file) === IMAGE_ROLE &&
    !canRunQaProvider(checker.provider)
  )
    throw invalid(
      '--image',
      `a model of Anthropic first for ${IMAGE_ROLE}, because only Anthropic models write a QA plan`,
    );
  return {
    setup,
    writers: writersOf(options, file),
    reviewers: tokenListOf(options, '--reviewers', 'each <model>:<effort> once')?.map((item) =>
      unitOf('--reviewers', item, config, payment),
    ),
    qa: plan,
    scope: scopeOf(options, root),
    pay,
    image: checker,
  };
}

function accepted(text: string, otherwise: string): EffectiveConfig {
  try {
    return resolveConfig({ project: text });
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    throw new CliRefusal(
      'config_refused',
      `${otherwise} (${error.code}) Nothing was written.`,
      error.issue,
    );
  }
}

/** What a command makes of the file, before it is checked. */
export interface Plan {
  readonly next: ConfigFile;
  /** Whose work this agent must be able to review afterwards. */
  readonly isAuthor: (author: Author, agent: string) => boolean;
  /** The option that names a reviewer. */
  readonly option: string;
  /** The models that the call names for the list in which this one stands. */
  readonly named: (entry: AgentEntry) => readonly Unit[];
  /** The chosen paths of the review. */
  readonly scope?: RequiredReview['paths'] | undefined;
  /** What to say about it beside the notices of every change. */
  readonly notices?: (after: AgentMatrix) => readonly Notice[];
}

/** Every author has a reviewer of another family that can start, and nothing else stops the setup. */
function checkSetup(
  { agents, pairings, hints }: AgentMatrix,
  { next, isAuthor, option, named }: Plan,
  before: AgentMatrix,
) {
  // Without a review nothing has to start. What an agent by hand lacks was so before.
  if ((next.review?.required?.length ?? 0) === 0) return;
  const role = reviewRoleOf(next);
  const unserved = pairings.find(
    ({ agent, author, reviewer, code }) =>
      isAuthor(author, agent) &&
      // Only a second review may use the family of the work, and it can wait for the first one.
      code !== 'first_review_missing' &&
      (!reviewer || code !== null || (agent === role && reviewer.family === author.family)),
  );
  const fault = unserved?.reviewer && hints.find(({ code }) => code === unserved.code);
  if (unserved)
    throw new CliRefusal(
      unserved.code ?? 'no_eligible_profile',
      fault
        ? `${fault.cause} ${fault.next} Nothing was written.`
        : `No reviewer of another family for work written by ${authorLabel(unserved.author)}. ${unserved.chosenBy !== null && option !== '--by' ? 'Its reviewers stand in review.writtenBy: change them with temrax agents review.' : `Add one with ${unserved.agent === role ? option : '--second'}.`} Nothing was written.`,
    );
  // One further back in a list never starts either, and its vendor would get project data for nothing. So neither
  // this call puts such a one into a list, nor does it make one of a list useless. What was so before stays.
  const active = [
    role,
    ...secondRolesOf(next),
    ...(next.qa?.required.length ? [qaRoleOf(next)] : []),
  ];
  const placeOf = ({ agent, writtenBy, id, refusal }: AgentEntry) =>
    JSON.stringify([agent, writtenBy, id, refusal]);
  const known = new Set(before.agents.map(placeOf));
  const refused = agents.find(
    (entry) =>
      entry.refusal !== null &&
      ((active.includes(entry.agent) && !known.has(placeOf(entry))) ||
        named(entry).some((unit) => sameUnit(unit, entry))),
  );
  // A single hint can stand for several authors. Check the requested author even
  // when the explanation for the whole role has not changed.
  const newlyWaiting = pairings.some(
    ({ agent, author, code }) =>
      agent === role &&
      isAuthor(author, agent) &&
      code === 'first_review_missing' &&
      !before.pairings.some(
        (old) =>
          old.agent === agent &&
          old.code === code &&
          old.author.family === author.family &&
          old.author.model === author.model,
      ),
  );
  const priorHints = option === '--by' ? before.hints : [];
  // The first grant changes how an unrelated missing permission is classified.
  // Only the code may differ. The vendor, operation and advice must still match.
  const alreadyBlocked = (hint: AgentMatrix['hints'][number]) =>
    priorHints.some((old) =>
      old.code === 'provider_data_missing' && hint.code === 'provider_data_unreleased'
        ? isDeepStrictEqual({ ...old, code: hint.code }, hint)
        : isDeepStrictEqual(old, hint),
    );
  const stop =
    hints.find(
      (hint) =>
        hint.level === 'blocking' &&
        ((newlyWaiting && hint.code === 'first_review_missing') || !alreadyBlocked(hint)),
    ) ??
    (refused && hints.find(({ code }) => code === refused.refusal));
  if (stop)
    throw new CliRefusal(
      stop.code ?? 'config_refused',
      `${stop.cause} ${stop.next} Nothing was written.`,
    );
}

interface State {
  readonly config: EffectiveConfig;
  readonly matrix: AgentMatrix;
}

/** What a smaller scope no longer covers. */
function lostScope(old: Scope, now: Scope): string | null {
  if (old === null || now === null || now === 'repository') return null;
  if (old === 'repository') return `every change outside ${now.join(', ')}`;
  const covers = (path: string) => now.some((prefix) => enforcingCovers(prefix, path));
  return old.filter((path) => !covers(path)).join(', ') || null;
}
type Scope = RequiredReview['paths'] | null;

// As the file asks for it, also while no agent is there for it.
function scopeIn(config: EffectiveConfig, wanted: 'review' | 'qa'): Scope {
  const required =
    wanted === 'review'
      ? reviewSettings(config).required
      : fromVersion8(config)
        ? (config.qa?.required ?? [])
        : [];
  if (required.length === 0) return null;
  // A file or a folder can have this name, too, and then it stands in a list.
  return required.some(({ paths }) => paths === 'repository')
    ? 'repository'
    : required.flatMap(({ paths }) => paths);
}

function scopeNotices(before: State, after: State, unknown: readonly string[]): Notice[] {
  const parts = [
    ['review', 'Review turns off'],
    ['qa', 'The QA plan turns off'],
  ] as const;
  return [
    ...parts.flatMap(([part, off]) => {
      const lost = lostScope(scopeIn(before.config, part), scopeIn(after.config, part));
      return lost === null ? [] : [{ check: true, text: `${off} for ${lost}.` }];
    }),
    ...(unknown.length > 0
      ? [{ check: true, text: `The project has no ${unknown.join(', ')} yet.` }]
      : []),
  ];
}

/**
 * What the change means, in plain words. A protection that ends and a new release are marked.
 * `unknown` are the chosen paths the project does not have.
 */
function noticesOf(before: State, after: State, unknown: readonly string[]): Notice[] {
  const has = ({ matrix }: State, part: 'review' | 'qa') => matrix.setup.includes(part);
  const turned = (part: 'review' | 'qa', off: string, on: string): Notice[] =>
    has(before, part) === has(after, part)
      ? []
      : [has(after, part) ? { check: false, text: on } : { check: true, text: off }];
  const checksPictures = ({ matrix }: State) =>
    matrix.agents.some(({ agent }) => agent === IMAGE_ROLE);
  const shareOf = ({ matrix }: State, provider: string) =>
    matrix.shares.find((share) => share.provider === provider);
  const providers = new Set(
    [before, after].flatMap(({ matrix }) => matrix.shares.map(({ provider }) => provider)),
  );
  const withheldNow = new Set(after.matrix.shares.flatMap(({ withheld }) => withheld));
  const shares = [...providers].flatMap((provider): Notice[] => {
    const [old, now] = [shareOf(before, provider), shareOf(after, provider)];
    if (!now) {
      const lost = old!.withheld.filter((pattern) => !withheldNow.has(pattern));
      const ends = `${labelOf(provider)} no longer receives project data.`;
      return lost.length === 0
        ? [{ check: false, text: ends }]
        : [
            {
              check: true,
              text: `${ends} What was withheld from it leaves the file too: ${lost.join(', ')}. Put that into security.exclude if no provider may receive it later.`,
            },
          ];
    }
    const more =
      now.operations.some((name) => !old?.operations.includes(name)) ||
      now.sides.some((side) => !old?.sides.includes(side));
    const without = now.withheld.length > 0 ? `, without ${now.withheld.join(', ')}` : '';
    const what = `${now.operations.join(', ')}, ${now.sides.join(' and ')}${without}`;
    const pictures =
      now.attachments === (old?.attachments ?? false)
        ? []
        : [
            now.attachments
              ? {
                  check: true,
                  text: `The pictures you check go to ${labelOf(provider)}. Temrax cannot hide anything in a picture. The release counts for every attachment to ${labelOf(provider)}, not for this agent alone.`,
                }
              : { check: false, text: `${labelOf(provider)} no longer receives pictures.` },
          ];
    return [
      ...(more
        ? [{ check: true, text: `${labelOf(provider)} may receive project data: ${what}.` }]
        : []),
      ...pictures,
    ];
  });
  const [oldLimit, limit] = [before, after].map(({ matrix }) => matrix.limits.timeoutMs / 60_000);
  const [oldRounds, rounds] = [before, after].map(({ config }) => reviewSettings(config).rounds);
  const [oldBudget, budget] = [before, after].map(({ matrix }) => matrix.limits.maxBudgetUsd);
  const [paid, pays] = [before, after].map(({ matrix }) =>
    matrix.agents.some(({ access }) => access.payments[0] === 'api'),
  );
  const review = scopeIn(after.config, 'review');
  const qa = scopeIn(after.config, 'qa');
  return [
    ...turned(
      'review',
      'Review turns off. Changes then merge on tests and the merge gate alone.',
      `Review turns on. A change${Array.isArray(review) ? ` to ${review.join(', ')}` : ''} merges only after a model of another family has reviewed it.`,
    ),
    ...turned(
      'qa',
      'The QA plan turns off.',
      `The QA plan turns on. Run temrax qa on ${Array.isArray(qa) ? `pull requests that change ${qa.join(', ')}` : 'each pull request'} before the work starts.`,
    ),
    ...(checksPictures(before) === checksPictures(after)
      ? []
      : [
          checksPictures(after)
            ? {
                check: false,
                text: 'The image checker turns on. It looks at pictures only when you run temrax image check.',
              }
            : { check: false, text: 'The image checker turns off.' },
        ]),
    ...scopeNotices(before, after, unknown),
    ...shares,
    ...(oldRounds === rounds || !has(after, 'review')
      ? []
      : [
          {
            check: false,
            text: `A change may be reviewed ${rounds} times, corrections included. Set review.rounds for another number.`,
          },
        ]),
    ...(oldBudget === budget && (paid || !pays)
      ? []
      : [
          {
            check: true,
            text: `${after.matrix.limits.budgetPolicy === 'warn' ? `A job over an API key that costs more than ${budget} USD is reported and goes on.` : `Each job over an API key may cost up to ${budget} USD.`} Set router.maxBudgetUsd for another limit.`,
          },
        ]),
    ...(oldLimit === limit
      ? []
      : [
          {
            check: false,
            text: `A job may take ${limit} minutes instead of ${oldLimit}. The chosen effort often needs more than ${oldLimit}.`,
          },
        ]),
  ];
}

/** A copied command or live Save may be repeated to get the next Git steps. An old
 * fingerprint permits only an exact no-op and must never start a lookup. If the file
 * changed into an invalid or unreadable configuration, it cannot match any requested
 * valid edit and refuses with `config_changed`. */
export function expectedEdit(text: string, expected: string | undefined) {
  const stale = expected !== undefined && expected !== fingerprintOf(text);
  return {
    stale,
    parse<T>(read: () => T): T {
      try {
        return read();
      } catch (error) {
        if (stale && error instanceof CliRefusal && error.code === 'config_refused')
          throw configChangedRefusal();
        throw error;
      }
    },
    changes(file: ConfigFile, next: ConfigFile) {
      const changes = changesOf(file, next);
      if (stale && changes.length > 0) throw configChangedRefusal();
      return changes;
    },
  };
}
/**
 * Changes the file in the working folder as planned. It is written once and only when the reader of
 * Temrax accepts it, every author has a reviewer and nobody else changed it. When `policy.confirmed`
 * is `false`, any warning notice stops before writing so the caller can ask for explicit confirmation.
 */
export async function executeChangeAgents(
  options: ParsedOptions,
  host: Host,
  planFor: (file: ConfigFile, config: EffectiveConfig, root: string) => Plan,
  policy: AgentWritePolicy = {},
): Promise<AgentWriteOutcome> {
  const expected = options.value('--expect');
  if (expected !== undefined && !/^[0-9a-f]{12}$/u.test(expected))
    throw invalid('--expect', 'the fingerprint that temrax agents shows');
  const root = checkout(host, options);
  // Asked for before the first write: a missing program must not stop the command halfway.
  const git = gitExecutable(host, options);
  const text = await readOwnConfigWithRetry(join(root, OWN_FILE), host.platform);
  const request = expectedEdit(text, expected);

  const { config, file } = request.parse(() => {
    const config = accepted(
      text,
      `Temrax does not accept the present ${OWN_FILE}. Correct it first.`,
    );
    const file = JSON.parse(text) as ConfigFile;
    if (file.schemaVersion < 7)
      throw new CliRefusal('config_refused', `${OWN_FILE} needs schemaVersion 7 or newer first.`);
    return { config, file };
  });
  const plan = planFor(file, config, root);
  const routed = (plan.next.router?.assignments ?? []).map(({ role }) => role);
  const twice = file.agents?.find(({ agent }) => routed.includes(agent));
  if (twice)
    throw new CliRefusal(
      'agent_routed',
      `Temrax would start the agent ${twice.agent} itself, and the section agents names it for ${twice.client} already. Give it another name there or take it out. Nothing was written.`,
    );
  const changes = request.changes(file, plan.next);
  const edited = changes.length === 0 ? text : editJson(text, { ...plan.next });
  const nextConfig = accepted(edited, 'Temrax would not accept the new file.');
  const computer = await readComputer(host, configuredKeyNames(nextConfig));
  const before = { config, matrix: describeAgents(config, computer) };
  const after = { config: nextConfig, matrix: describeAgents(nextConfig, computer) };
  checkSetup(after.matrix, plan, before.matrix);
  const { scope } = plan;
  const unknown =
    scope === undefined || scope === 'repository'
      ? []
      : scope.filter((path) => !existsSync(join(root, path)));
  const commands = plan.next.evidence?.stack?.commands ?? [];
  /** What this command makes of another version of the file, or `null` when it refuses that one. */
  const edit = (version: string) => {
    try {
      const other = JSON.parse(version) as ConfigFile;
      const { next } = planFor(other, accepted(version, ''), root);
      return changesOf(other, next).length === 0 ? version : editJson(version, { ...next });
    } catch (error) {
      if (error instanceof CliRefusal || error instanceof SyntaxError) return null;
      throw error;
    }
  };
  const {
    main,
    next,
    notices: deliveryNotices,
  } = await deliveryPlanFor(root, git, host, commands, { edited, edit });

  const notices: Notice[] = [
    ...(plan.notices?.(after.matrix) ?? []),
    ...noticesOf(before, after, unknown),
    ...deliveryNotices,
  ];
  const warnings = notices.filter(({ check }) => check).map(({ text: line }) => line);
  if (policy.confirmed === false && changes.length > 0 && warnings.length > 0)
    return { status: 'confirmation_required', warnings };

  if (changes.length > 0)
    await replaceOwnConfig(host, root, text, edited, { requireLock: policy.requireLock });
  const fingerprint = fingerprintOf(edited);
  const inEffect = main.file.state === 'read' && main.file.fingerprint === fingerprint;
  const applied: Applied = {
    changes,
    notices,
    matrix: after.matrix,
    fingerprint,
    main: main.branch,
    inEffect,
    next,
  };
  return {
    status: 'saved',
    changed: changes.length > 0,
    fingerprint,
    changes,
    notices,
    inEffect,
    delivery: deliveryLines(applied),
    deliverySteps: deliverySteps(applied),
    output: appliedText(applied),
  };
}

export async function changeAgents(
  options: ParsedOptions,
  host: Host,
  planFor: (file: ConfigFile, config: EffectiveConfig, root: string) => Plan,
): Promise<ExitCode> {
  const outcome = await executeChangeAgents(options, host, planFor, { confirmed: true });
  if (outcome.status === 'saved') host.write(outcome.output);
  return EXIT.passed;
}

export async function executeApplyAgents(
  argv: readonly string[],
  host: Host,
  policy: AgentWritePolicy = {},
): Promise<AgentWriteOutcome> {
  const options = parseOptions(argv, APPLY_OPTIONS);
  return executeChangeAgents(
    options,
    host,
    (file, config, root) => {
      if (exceedsSetups(file))
        throw new CliRefusal(
          'agents_unsupported',
          'This file asks for more than one review or QA agent. No setup covers that, so change it by hand.',
        );
      const choice = choiceOf(options, file, config, root);
      const plans = choice.setup === 'review-and-qa' || (file.qa?.required.length ?? 0) > 0;
      if (choice.setup !== 'verify' && plans && reviewRoleOf(file) === qaRoleOf(file))
        throw new CliRefusal(
          'agents_unsupported',
          `The agent ${reviewRoleOf(file)} would review and write the QA plans. Give one of the two another name by hand. Nothing was written.`,
        );
      return {
        next: applyTemplate(file, choice),
        isAuthor: ({ family }, agent) =>
          agent === reviewRoleOf(file) && choice.writers.includes(family),
        option: '--reviewers',
        named: ({ agent, writtenBy }) =>
          writtenBy !== null
            ? []
            : agent === reviewRoleOf(file)
              ? (choice.reviewers ?? [])
              : agent === qaRoleOf(file) && choice.qa
                ? [choice.qa]
                : [],
        scope: choice.scope,
      };
    },
    policy,
  );
}

export async function applyAgents(argv: readonly string[], host: Host): Promise<ExitCode> {
  const outcome = await executeApplyAgents(argv, host, { confirmed: true });
  if (outcome.status === 'saved') host.write(outcome.output);
  return EXIT.passed;
}
