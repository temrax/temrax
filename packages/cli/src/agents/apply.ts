// `temrax agents apply`: writes one of three setups into `temrax.config.json` in the working folder.
// It uses no Git, writes only what the reader of Temrax accepts, and only when every named writer
// has a reviewer of another family.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { ConfigRefusal, resolveConfig, reviewSettings } from '@temrax/core/config';
import type { EffectiveConfig, RequiredReview } from '@temrax/core/config';
import { bundledCatalog, priceEntry } from '@temrax/pricing';
import { enforcingCovers, resolveCommit } from '@temrax/verify';
import type { Host } from '../host.ts';
import { configuredKeyNames } from '../keys.ts';
import { choice as oneOf, parseOptions, requiredValue } from '../options.ts';
import type { ParsedOptions } from '../options.ts';
import { CliRefusal, EXIT } from '../outcome.ts';
import type { ExitCode } from '../outcome.ts';
import { resolveClaudeSkillsFolder } from '../init.ts';
import { gitExecutable } from '../settings.ts';
import { authorLabel, labelOf, providerOf, PROVIDERS, readComputer } from './computer.ts';
import { changesOf, editJson } from './json-edit.ts';
import { IMAGE_ROLE } from './hints.ts';
import { authorsOf, describeAgents, effortsOf } from './matrix.ts';
import type { AgentMatrix, Author } from './matrix.ts';
import { checkout, fingerprintOf, freeBranch, isCommitted, readMain } from './read.ts';
import {
  applyTemplate,
  exceedsSetups,
  IMAGE_CHECKER,
  OWN_FILE,
  reviewRoleOf,
  SETUPS,
} from './template.ts';
import type { Choice, ConfigFile, Unit } from './template.ts';
import { appliedText } from './text.ts';
import type { Notice } from './text.ts';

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

/** What `temrax init` writes, beside the skills. */
const INIT_FILES = [OWN_FILE, 'AGENTS.md', 'CLAUDE.md', '.claude/settings.json'];

/** What `temrax init` left here: what Git takes, and what it ignores. */
function setupFilesIn(root: string, git: string, host: Host) {
  const claude = resolveClaudeSkillsFolder(host, root);
  const skills = [
    ...(claude.kind === 'default' ? ['.claude/skills'] : []),
    ...(claude.kind === 'follow' ? [claude.folder] : []),
    '.agents/skills',
  ];
  // Git reads the `*` itself, and skills of the project stay out.
  const all = [...INIT_FILES, ...skills.map((folder) => `${folder}/temrax-*`)];
  const present = all
    .map((name) => ({ name, path: name.replace('*', 'ship') }))
    .filter(({ path }) => existsSync(join(root, path)));
  // Git stops at a path that it ignores and adds nothing then.
  const isIgnored = (path: string) => {
    const { status } = spawnSync(git, ['check-ignore', '--quiet', '--', path], {
      cwd: root,
      windowsHide: true,
    });
    return status === 0;
  };
  const [taken, ignored] = [false, true].map((wanted) =>
    present.filter(({ path }) => isIgnored(path) === wanted).map(({ name }) => name),
  );
  return { taken: taken!, ignored: ignored! };
}

export const invalid = (name: string, takes: string) =>
  new CliRefusal('invalid_option', `option ${name} takes ${takes}`);

/** The items between the commas, each named once. */
export function itemsOf(value: string, name: string, takes: string): string[] {
  const items = value.split(',').map((item) => item.trim());
  if (items.includes('') || new Set(items).size < items.length) throw invalid(name, takes);
  return items;
}

function listOf(options: ParsedOptions, name: string, takes: string): string[] | undefined {
  const value = options.value(name);
  return value === undefined ? undefined : itemsOf(value, name, takes);
}

function writersOf(options: ParsedOptions, config: EffectiveConfig): string[] {
  const providers = Object.values(PROVIDERS);
  const takes = `one or more of ${providers.map(({ writer }) => writer).join(', ')}, separated by commas`;
  const given = listOf(options, '--writers', takes)?.map((name) => {
    const found = providers.find(({ writer }) => writer === name);
    if (!found) throw invalid('--writers', takes);
    return found.family;
  });
  const writers =
    given ??
    authorsOf(config)
      .filter(({ named }) => named)
      .map(({ family }) => family);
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
  const [, model, effort] = /^(.+):([a-z][a-z0-9_-]*)$/u.exec(text) ?? [];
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
  return items?.map((item) => {
    const path = item.replaceAll('\\', '/').replace(/^\.\//u, '');
    const segments = path.replace(/\/$/u, '').split('/');
    if (
      isAbsolute(item) ||
      /[*?:"<>|]/u.test(path) ||
      segments.some((segment) => ['', '.', '..'].includes(segment))
    )
      throw invalid('--scope', takes);
    const isFolder = lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory();
    return isFolder && !path.endsWith('/') ? `${path}/` : path;
  });
}

function choiceOf(options: ParsedOptions, config: EffectiveConfig, root: string): Choice {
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
  if (
    setup !== 'verify' &&
    reviewSettings(config).familyMode === 'single-family' &&
    !options.value('--reviewers')
  )
    throw new CliRefusal(
      'agents_unsupported',
      'This project reviews within one family (review.familyMode). A setup would end that, so name reviewers of another family with --reviewers, or change the file by hand. Nothing was written.',
    );
  const pay =
    options.value('--pay') === undefined
      ? undefined
      : oneOf(options, '--pay', ['subscription', 'api'], 'subscription');
  const isOn = reviewSettings(config).required.length > 0;
  const payment = pay ?? (isOn && config.router.route === 'api-first' ? 'api' : 'subscription');
  const checker = imageOf(image, config, payment);
  if (setup === 'verify') return { setup, writers: [], pay, image: checker };
  const given = options.value('--qa');
  const plan = given === undefined ? undefined : unitOf('--qa', given, config, payment);
  if (plan && plan.provider !== 'anthropic')
    throw invalid('--qa', 'a model of Anthropic, because only those write a QA plan');
  return {
    setup,
    writers: writersOf(options, config),
    reviewers: listOf(options, '--reviewers', 'each <model>:<effort> once')?.map((item) =>
      unitOf('--reviewers', item, config, payment),
    ),
    qa: plan,
    scope: scopeOf(options, root),
    pay,
    image: checker,
  };
}

function readOwnFile(file: string): string {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat)
    throw new CliRefusal('config_refused', `There is no ${OWN_FILE}. Run temrax init first.`);
  // A link would lead the new file somewhere else.
  if (!stat.isFile() || stat.nlink !== 1)
    throw new CliRefusal('config_refused', `${OWN_FILE} is a link or no file.`);
  return readFileSync(file, 'utf8');
}

function accepted(text: string, otherwise: string): EffectiveConfig {
  try {
    return resolveConfig({ project: text });
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    throw new CliRefusal('config_refused', `${otherwise} (${error.code}) Nothing was written.`);
  }
}

/** What a command makes of the file, before it is checked. */
export interface Plan {
  readonly next: ConfigFile;
  /** Who needs a reviewer of another family. */
  readonly isAuthor: (author: Author) => boolean;
  /** The option that names a reviewer. */
  readonly option: string;
  /** The chosen paths of the review. */
  readonly scope?: RequiredReview['paths'] | undefined;
  /** What to say about it beside the notices of every change. */
  readonly notices?: (after: AgentMatrix) => readonly Notice[];
}

/** Every author has a reviewer of another family, and nothing else stops the setup. */
function checkSetup({ pairings, hints }: AgentMatrix, { next, isAuthor, option }: Plan) {
  const role = reviewRoleOf(next);
  const unserved = pairings.find(
    ({ agent, author, reviewer }) =>
      // Only a second review may use the family of the work.
      agent === role && isAuthor(author) && (!reviewer || reviewer.family === author.family),
  );
  if (unserved)
    throw new CliRefusal(
      unserved.code ?? 'no_eligible_profile',
      `No reviewer of another family for work written by ${authorLabel(unserved.author)}. ${unserved.chosenBy !== null && option !== '--by' ? 'Its reviewers stand in review.writtenBy: change them with temrax agents review.' : `Add one with ${option}.`} Nothing was written.`,
    );
  const stop = hints.find(({ level }) => level === 'blocking');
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

function scopeNotices(before: State, after: State, unknown: readonly string[]): Notice[] {
  const pathsOf = ({ config }: State) => reviewSettings(config).required[0]?.paths ?? null;
  const [old, now] = [pathsOf(before), pathsOf(after)];
  if (now === null || now === 'repository') return [];
  const covers = (path: string) => now.some((prefix) => enforcingCovers(prefix, path));
  const lost = old === 'repository' ? null : (old ?? []).filter((path) => !covers(path));
  return [
    ...(old === 'repository'
      ? [{ check: true, text: `Review turns off for every change outside ${now.join(', ')}.` }]
      : []),
    ...(lost && lost.length > 0
      ? [{ check: true, text: `Review turns off for ${lost.join(', ')}.` }]
      : []),
    ...(unknown.length > 0
      ? [{ check: true, text: `The project has no ${unknown.join(', ')} yet.` }]
      : []),
  ];
}

const wholeRelease = (provider: string) =>
  `The release counts for every attachment to ${labelOf(provider)}, not for this agent alone.`;

/**
 * Said before the file is written: a project may have released attachments for a reason of its own,
 * and they end with the pictures.
 */
function endingAttachments(before: State, after: State): string[] {
  const receives = ({ matrix }: State) =>
    matrix.shares.filter(({ attachments }) => attachments).map(({ provider }) => provider);
  const kept = receives(after);
  return receives(before)
    .filter((provider) => !kept.includes(provider))
    .map(
      (provider) =>
        `Check: ${labelOf(provider)} will receive no pictures any more. ${wholeRelease(provider)} All of them end.`,
    );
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
      now.attachments && !old?.attachments
        ? [
            {
              check: true,
              text: `The pictures you check go to ${labelOf(provider)}. Temrax cannot hide anything in a picture. ${wholeRelease(provider)}`,
            },
          ]
        : [];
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
  return [
    ...turned(
      'review',
      'Review turns off. Changes then merge on tests and the merge gate alone.',
      'Review turns on. A change merges only after a model of another family has reviewed it.',
    ),
    ...turned(
      'qa',
      'The QA plan turns off.',
      'The QA plan turns on. Run temrax qa on each pull request before the work starts.',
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
    ...(oldBudget === budget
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

/** In one step: a reader sees the old file or the new one, never a part. */
function replaceFile(root: string, previous: string, text: string) {
  const file = join(root, OWN_FILE);
  const temporary = join(root, `.${OWN_FILE}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const { mode } = lstatSync(file);
    writeFileSync(temporary, text, { flag: 'wx', mode, flush: true });
    if (readOwnFile(file) !== previous) throw changedMeanwhile();
    renameSync(temporary, file);
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    throw new CliRefusal('config_unwritable', `${OWN_FILE} could not be written. It is unchanged.`);
  } finally {
    rmSync(temporary, { force: true });
  }
}
const changedMeanwhile = () =>
  new CliRefusal(
    'config_changed',
    `${OWN_FILE} is not the file this command was made for. Nothing was written. Run temrax agents and choose again.`,
  );

/**
 * Changes the file in the working folder as planned. It is written once and only when the reader of
 * Temrax accepts it, every author has a reviewer and nobody else changed it.
 */
export async function changeAgents(
  options: ParsedOptions,
  host: Host,
  planFor: (file: ConfigFile, config: EffectiveConfig, root: string) => Plan,
): Promise<ExitCode> {
  const expected = options.value('--expect');
  if (expected !== undefined && !/^[0-9a-f]{12}$/u.test(expected))
    throw invalid('--expect', 'the fingerprint that temrax agents shows');
  const root = checkout(host, options);
  // Asked for before the first write: a missing program must not stop the command halfway.
  const git = gitExecutable(host, options);
  const text = readOwnFile(join(root, OWN_FILE));
  if (expected !== undefined && expected !== fingerprintOf(text)) throw changedMeanwhile();

  const config = accepted(
    text,
    `Temrax does not accept the present ${OWN_FILE}. Correct it first.`,
  );
  const file = JSON.parse(text) as ConfigFile;
  if (file.schemaVersion < 7)
    throw new CliRefusal('config_refused', `${OWN_FILE} needs schemaVersion 7 or newer first.`);
  const plan = planFor(file, config, root);
  const routed = (plan.next.router?.assignments ?? []).map(({ role }) => role);
  const twice = file.agents?.find(({ agent }) => routed.includes(agent));
  if (twice)
    throw new CliRefusal(
      'agent_routed',
      `Temrax would start the agent ${twice.agent} itself, and the section agents names it for ${twice.client} already. Give it another name there or take it out. Nothing was written.`,
    );
  const changes = changesOf(file, plan.next);
  const edited = changes.length === 0 ? text : editJson(text, { ...plan.next });
  const nextConfig = accepted(edited, 'Temrax would not accept the new file.');
  const computer = readComputer(host, configuredKeyNames(nextConfig));
  const before = { config, matrix: describeAgents(config, computer) };
  const after = { config: nextConfig, matrix: describeAgents(nextConfig, computer) };
  checkSetup(after.matrix, plan);

  for (const line of endingAttachments(before, after)) host.write(line);
  if (changes.length > 0) replaceFile(root, text, edited);
  const { scope } = plan;
  const unknown =
    scope === undefined || scope === 'repository'
      ? []
      : scope.filter((path) => !existsSync(join(root, path)));
  const main = await readMain(root, git);
  const head = await resolveCommit({ repository: root, git }, 'HEAD');
  const isFirst = head === null || !(await isCommitted(root, head, git));
  const setup = isFirst ? setupFilesIn(root, git, host) : null;
  const left = setup?.ignored ?? [];
  host.write(
    appliedText({
      changes,
      notices: [
        ...(plan.notices?.(after.matrix) ?? []),
        ...noticesOf(before, after, unknown),
        ...(left.length > 0
          ? [
              {
                check: false,
                text: `Git ignores ${left.join(', ')}, so the commands below leave that out.`,
              },
            ]
          : []),
      ],
      matrix: after.matrix,
      fingerprint: fingerprintOf(edited),
      main: main.branch,
      inEffect: main.file.state === 'read' && main.file.fingerprint === fingerprintOf(edited),
      branch: await freeBranch(root, git),
      setupFiles: setup?.taken ?? null,
    }),
  );
  return EXIT.passed;
}

export async function applyAgents(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, APPLY_OPTIONS);
  return changeAgents(options, host, (file, config, root) => {
    if (exceedsSetups(file))
      throw new CliRefusal(
        'agents_unsupported',
        'This file asks for more than one review or QA agent. No setup covers that, so change it by hand.',
      );
    const choice = choiceOf(options, config, root);
    return {
      next: applyTemplate(file, choice),
      isAuthor: ({ family }) => choice.writers.includes(family),
      option: '--reviewers',
      scope: choice.scope,
    };
  });
}
