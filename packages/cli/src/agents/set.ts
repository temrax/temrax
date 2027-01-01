// `temrax agents set`: edits one or more cells of the agent matrix and/or Smart API Router,
// delivery, and observation settings in `temrax.config.json` in the working folder. Writes
// atomically through the product's schema reader, preserves unrelated sections byte for byte
// via `json-edit.ts`, and writes nothing on mismatch or refusal.
import { join } from 'node:path';
import {
  ConfigRefusal,
  fromVersion5,
  fromVersion8,
  resolveConfig,
  reviewSettings,
} from '@temrax/core/config';
import type { ClientAgent, EffectiveConfig, FamilyPolicyEntry } from '@temrax/core/config';
import { bundledCatalog, priceEntry } from '@temrax/pricing';
import type { Host } from '../host.ts';
import { configuredKeyNames, usualKeyName } from '../keys.ts';
import { CliRefusal, EXIT } from '../outcome.ts';
import type { ExitCode } from '../outcome.ts';
import { gitExecutable } from '../settings.ts';
import { deliveryPlanFor, expectedEdit, splitTokens, tokenItemsOf } from './apply.ts';
import { labelOf, providerOf, PROVIDERS, readComputer } from './computer.ts';
import { canRunQaProvider, IMAGE_ROLE } from './hints.ts';
import { changesOf, editJson } from './json-edit.ts';
import { describeAgents, effortsOf } from './matrix.ts';
import type { AgentMatrix } from './matrix.ts';
import { checkout, fingerprintOf } from './read.ts';
import {
  configChangedRefusal,
  readOwnConfigWithRetry,
  replaceOwnConfig,
} from './replace-config.ts';
import { BUDGET_USD, IMAGE_CHECKER, OWN_FILE, remainingSides } from './template.ts';
import type { ConfigFile, Unit } from './template.ts';
import { skippedClientHint, standardClientEdits, standardPlan } from './standard.ts';
import { VENDOR_MODEL_SOURCES } from './model-store.ts';
import type { ModelSourceKey } from './model-store.ts';
import {
  clientProviders,
  localLists,
  lookUpModels,
  nearestModel,
  sourceLabel,
  withRefreshHints,
} from './selection.ts';
import type { Lists } from './selection.ts';
import { appliedText, deliveryLines, deliverySteps } from './text.ts';
import type { AgentWriteOutcome, AgentWritePolicy, Applied, Notice } from './text.ts';

type ClientName = ClientAgent['client'];
type Release = NonNullable<NonNullable<ConfigFile['security']>['providerData']>[number];
type ReleaseOperation = Release['operations'][number];
type ReleaseSide = Release['sides'][number];
type ModelProfile = NonNullable<ConfigFile['models']>[number];

const CLIENTS: readonly ClientName[] = ['claude-code', 'codex', 'antigravity'];
const OPERATIONS: readonly ReleaseOperation[] = ['review', 'qa', 'role', 'work'];
const SIDES: readonly ReleaseSide[] = ['base', 'candidate'];
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/u;
const FINGERPRINT = /^[0-9a-f]{12}$/u;
const MAX_TIMEOUT_MINUTES = Math.floor(2_147_483_647 / 60_000);

export interface CellEdit {
  readonly agent: string;
  readonly client: ClientName | null;
  readonly remove: boolean;
  readonly callerModel: boolean;
  readonly models: readonly string[];
}

export interface ShareEdit {
  readonly provider: string;
  readonly remove: boolean;
  readonly operations: readonly ReleaseOperation[];
  readonly sides: readonly ReleaseSide[];
  readonly attachments: boolean;
}

export interface RouterEdits {
  readonly pay?: 'subscription' | 'api' | undefined;
  readonly budget?: number | undefined;
  readonly atBudget?: 'stop' | 'warn' | undefined;
  readonly timeoutMinutes?: number | undefined;
  readonly shares: readonly ShareEdit[];
  readonly image?: string | undefined;
  readonly merge?: 'default' | 'owner' | undefined;
  readonly collectAfterDelivery?: boolean | undefined;
}

interface ParsedSet {
  readonly standard: boolean;
  readonly unchecked: boolean;
  readonly edits: readonly CellEdit[];
  readonly router: RouterEdits;
  readonly expect: string | undefined;
  readonly repository: string | undefined;
  readonly git: string | undefined;
}

const SET_HELP = [
  'temrax agents set --standard [--expect <fingerprint>] [--repository <path>] [--git <path>]',
  'temrax agents set [--agent <name> [--client <claude-code|codex|antigravity>]',
  '  --models <model>:<effort>[,...] | --remove]... [--pay subscription|api]',
  '  [--budget <usd>] [--at-budget stop|warn] [--timeout <minutes>]',
  '  [--share <provider>:<ops>:<sides>[:attachments|no-attachments] | <provider>:none]...',
  '  [--image on|off|<model>:<effort>] [--merge default|owner]',
  '  [--collect-after-delivery on|off] [--unchecked]',
  '  [--expect <fingerprint>] [--repository <path>] [--git <path>]',
  '',
  'Use --standard alone to add the standard client agents for clients found on this computer',
  'without overwriting existing entries or turning on router agents or reviews.',
  'Use --unchecked to save a name missing from a known list. Effort checks still apply.',
  'Use :none where a client offers no effort setting. Look up again with temrax agents models --refresh.',
  'Repeat --agent ... to change several cells in one write. For a client cell,',
  'include "caller" in --models to try the caller model first. For a model',
  'outside the price catalog, prefix the provider: <provider>/<model>:<effort>.',
].join('\n');

const invalid = (name: string, takes: string) =>
  new CliRefusal('invalid_option', `option ${name} takes ${takes}`);

function parseShareSpec(spec: string): ShareEdit {
  const parts = spec.split(':');
  const provider = parts[0] ?? '';
  if (!IDENTIFIER.test(provider))
    throw invalid(
      '--share',
      '<provider>:<ops>:<sides>[:attachments|no-attachments] or <provider>:none',
    );
  if (parts.length === 2 && parts[1] === 'none')
    return { provider, remove: true, operations: [], sides: [], attachments: false };
  if (parts.length !== 3 && parts.length !== 4)
    throw invalid(
      '--share',
      '<provider>:<ops>:<sides>[:attachments|no-attachments] or <provider>:none',
    );
  const ops = tokenItemsOf(parts[1]!, '--share', `operations from ${OPERATIONS.join(', ')}`);
  for (const op of ops) {
    if (!(OPERATIONS as readonly string[]).includes(op))
      throw invalid('--share', `operations from ${OPERATIONS.join(', ')}`);
  }
  const sides = tokenItemsOf(parts[2]!, '--share', `sides from ${SIDES.join(', ')}`);
  for (const side of sides) {
    if (!(SIDES as readonly string[]).includes(side))
      throw invalid('--share', `sides from ${SIDES.join(', ')}`);
  }
  const flag = parts[3] ?? 'no-attachments';
  if (flag !== 'attachments' && flag !== 'no-attachments')
    throw invalid('--share', 'attachments or no-attachments as the fourth part');
  return {
    provider,
    remove: false,
    operations: ops as ReleaseOperation[],
    sides: sides as ReleaseSide[],
    attachments: flag === 'attachments',
  };
}

function parseSetArgs(argv: readonly string[]): ParsedSet {
  let standard = false;
  let unchecked = false;
  const edits: CellEdit[] = [];
  const shares: ShareEdit[] = [];
  let pay: 'subscription' | 'api' | undefined;
  let budget: number | undefined;
  let atBudget: 'stop' | 'warn' | undefined;
  let timeoutMinutes: number | undefined;
  let image: string | undefined;
  let merge: 'default' | 'owner' | undefined;
  let collectAfterDelivery: boolean | undefined;
  let current: {
    agent: string;
    client?: ClientName;
    remove?: boolean;
    models?: string;
  } | null = null;
  let expect: string | undefined;
  let repository: string | undefined;
  let git: string | undefined;

  const flush = () => {
    if (!current) return;
    if (current.remove && current.models !== undefined)
      throw new CliRefusal(
        'invalid_option',
        'use either --models or --remove for an agent, not both',
      );
    if (!current.remove && current.models === undefined)
      throw new CliRefusal(
        'missing_option',
        `option --models or --remove is required for --agent ${current.agent}`,
      );
    const tokens =
      current.models === undefined
        ? []
        : splitTokens(current.models, '--models', 'comma-separated <model>:<effort> entries');
    const callerCount = tokens.filter((item) => item === 'caller').length;
    if (callerCount > 1) throw invalid('--models', 'caller at most once');
    if (callerCount > 0 && current.client === undefined)
      throw invalid('--models', 'caller only with --client');
    const models = tokens.filter((item) => item !== 'caller');
    if (!current.remove && callerCount === 0 && models.length === 0)
      throw invalid('--models', 'at least one <model>:<effort>');
    if (new Set(models).size < models.length)
      throw invalid('--models', 'each <model>:<effort> once');
    edits.push({
      agent: current.agent,
      client: current.client ?? null,
      remove: Boolean(current.remove),
      callerModel: callerCount > 0,
      models,
    });
    current = null;
  };

  const nextValue = (index: number, option: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new CliRefusal('invalid_option', `option ${option} needs a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--unchecked') {
      if (unchecked) throw new CliRefusal('invalid_option', 'option --unchecked is given twice');
      unchecked = true;
    } else if (arg === '--standard') {
      flush();
      if (standard) throw new CliRefusal('invalid_option', 'option --standard is given twice');
      standard = true;
    } else if (arg === '--agent') {
      flush();
      const agent = nextValue(index, '--agent');
      if (!IDENTIFIER.test(agent))
        throw invalid('--agent', 'a lowercase agent identifier (a-z, 0-9, -, _)');
      current = { agent };
      index += 1;
    } else if (arg === '--client') {
      if (!current) throw new CliRefusal('invalid_option', 'give --agent before --client');
      if (current.client !== undefined)
        throw new CliRefusal('invalid_option', 'option --client is given twice for one agent');
      const value = nextValue(index, '--client');
      if (!(CLIENTS as readonly string[]).includes(value))
        throw invalid('--client', `one of ${CLIENTS.join(', ')}`);
      current.client = value as ClientName;
      index += 1;
    } else if (arg === '--models') {
      if (!current) throw new CliRefusal('invalid_option', 'give --agent before --models');
      if (current.models !== undefined)
        throw new CliRefusal('invalid_option', 'option --models is given twice for one agent');
      current.models = nextValue(index, '--models');
      index += 1;
    } else if (arg === '--remove') {
      if (!current) throw new CliRefusal('invalid_option', 'give --agent before --remove');
      if (current.remove)
        throw new CliRefusal('invalid_option', 'option --remove is given twice for one agent');
      current.remove = true;
    } else if (arg === '--pay') {
      flush();
      if (pay !== undefined) throw new CliRefusal('invalid_option', 'option --pay is given twice');
      const value = nextValue(index, '--pay');
      if (value !== 'subscription' && value !== 'api')
        throw invalid('--pay', 'subscription or api');
      pay = value;
      index += 1;
    } else if (arg === '--budget') {
      flush();
      if (budget !== undefined)
        throw new CliRefusal('invalid_option', 'option --budget is given twice');
      const raw = nextValue(index, '--budget');
      if (!/^\d+(?:\.\d+)?$/u.test(raw))
        throw invalid('--budget', 'a non-negative USD number, for example 10 or 2.5');
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed < 0)
        throw invalid('--budget', 'a non-negative USD number');
      budget = parsed;
      index += 1;
    } else if (arg === '--at-budget') {
      flush();
      if (atBudget !== undefined)
        throw new CliRefusal('invalid_option', 'option --at-budget is given twice');
      const value = nextValue(index, '--at-budget');
      if (value !== 'stop' && value !== 'warn') throw invalid('--at-budget', 'stop or warn');
      atBudget = value;
      index += 1;
    } else if (arg === '--timeout') {
      flush();
      if (timeoutMinutes !== undefined)
        throw new CliRefusal('invalid_option', 'option --timeout is given twice');
      const raw = nextValue(index, '--timeout');
      if (!/^[1-9]\d*$/u.test(raw))
        throw invalid('--timeout', `a whole number of minutes (1 to ${MAX_TIMEOUT_MINUTES})`);
      const minutes = Number(raw);
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_TIMEOUT_MINUTES)
        throw invalid('--timeout', `a whole number of minutes (1 to ${MAX_TIMEOUT_MINUTES})`);
      timeoutMinutes = minutes;
      index += 1;
    } else if (arg === '--share') {
      flush();
      const spec = parseShareSpec(nextValue(index, '--share'));
      if (shares.some((entry) => entry.provider === spec.provider))
        throw new CliRefusal(
          'invalid_option',
          `option --share is given twice for ${spec.provider}`,
        );
      shares.push(spec);
      index += 1;
    } else if (arg === '--image') {
      flush();
      if (image !== undefined)
        throw new CliRefusal('invalid_option', 'option --image is given twice');
      image = nextValue(index, '--image');
      index += 1;
    } else if (arg === '--merge') {
      flush();
      if (merge !== undefined)
        throw new CliRefusal('invalid_option', 'option --merge is given twice');
      const value = nextValue(index, '--merge');
      if (value !== 'default' && value !== 'owner') throw invalid('--merge', 'default or owner');
      merge = value;
      index += 1;
    } else if (arg === '--collect-after-delivery') {
      flush();
      if (collectAfterDelivery !== undefined)
        throw new CliRefusal('invalid_option', 'option --collect-after-delivery is given twice');
      const value = nextValue(index, '--collect-after-delivery');
      if (value !== 'on' && value !== 'off') throw invalid('--collect-after-delivery', 'on or off');
      collectAfterDelivery = value === 'on';
      index += 1;
    } else if (arg === '--expect') {
      flush();
      if (expect !== undefined)
        throw new CliRefusal('invalid_option', 'option --expect is given twice');
      expect = nextValue(index, '--expect');
      if (!FINGERPRINT.test(expect))
        throw invalid('--expect', 'the 12-character fingerprint that temrax agents shows');
      index += 1;
    } else if (arg === '--repository') {
      flush();
      if (repository !== undefined)
        throw new CliRefusal('invalid_option', 'option --repository is given twice');
      repository = nextValue(index, '--repository');
      index += 1;
    } else if (arg === '--git') {
      flush();
      if (git !== undefined) throw new CliRefusal('invalid_option', 'option --git is given twice');
      git = nextValue(index, '--git');
      index += 1;
    } else {
      throw new CliRefusal(
        'invalid_option',
        arg.startsWith('--') ? 'unknown option' : 'positional arguments are not accepted',
      );
    }
  }
  flush();
  const hasRouterEdit =
    pay !== undefined ||
    budget !== undefined ||
    atBudget !== undefined ||
    timeoutMinutes !== undefined ||
    shares.length > 0 ||
    image !== undefined ||
    merge !== undefined ||
    collectAfterDelivery !== undefined;
  if (standard && (unchecked || edits.length > 0 || hasRouterEdit))
    throw new CliRefusal(
      'invalid_option',
      'use --standard alone without --agent or other setting options',
    );
  if (!standard && edits.length === 0 && !hasRouterEdit)
    throw new CliRefusal(
      'missing_option',
      'give --standard, --agent or a setting option (--pay, --budget, --at-budget, --timeout, --share, --image, --merge, --collect-after-delivery)',
    );
  const keys = edits.map(({ agent, client }) => `${agent}@${client ?? 'temrax'}`);
  if (new Set(keys).size < keys.length)
    throw new CliRefusal('invalid_option', 'the same agent cell is given twice');
  if (
    image !== undefined &&
    edits.some(({ agent, client }) => agent === IMAGE_ROLE && client === null)
  )
    throw new CliRefusal('invalid_option', `use either --image or --agent ${IMAGE_ROLE}, not both`);
  return {
    standard,
    unchecked,
    edits,
    router: {
      pay,
      budget,
      atBudget,
      timeoutMinutes,
      shares,
      image,
      merge,
      collectAfterDelivery,
    },
    expect,
    repository,
    git,
  };
}

export interface Selection {
  readonly lists: Lists;
  readonly unchecked: boolean;
  readonly messages: Set<string>;
}

function modelProvider(model: string) {
  return (
    priceEntry(bundledCatalog, model)?.provider ??
    Object.entries(PROVIDERS).find(([, { family }]) => model.startsWith(family + '-'))?.[0]
  );
}

export function readUnit(
  spec: string,
  config: EffectiveConfig,
  client: ClientName | null,
  optionName = '--models',
): Unit {
  if (/\s/u.test(spec))
    throw invalid(
      optionName,
      '<model>:<effort> (or <provider>/<model>:<effort>), for example gpt-6.1-sol:xhigh',
    );
  const slash = spec.indexOf('/');
  const explicitProvider =
    slash > 0 && Object.hasOwn(PROVIDERS, spec.slice(0, slash)) ? spec.slice(0, slash) : null;
  const body = explicitProvider ? spec.slice(slash + 1) : spec;
  const match = /^([^\s]+):([a-z][a-z0-9_-]*)$/u.exec(body);
  if (!match)
    throw invalid(
      optionName,
      '<model>:<effort> (or <provider>/<model>:<effort>), for example gpt-6.1-sol:xhigh',
    );
  const [, model, effort] = match;
  const known = config.models.find(
    (profile) =>
      profile.model === model && (!explicitProvider || profile.provider === explicitProvider),
  );
  const inferred = modelProvider(model!);
  const provider =
    explicitProvider ??
    (client ? inferred : undefined) ??
    known?.provider ??
    inferred ??
    (client ? clientProviders[client] : optionName === '--image' ? 'openai' : undefined);
  const family =
    known && known.provider === provider ? known.family : provider && providerOf(provider)?.family;
  if (!provider || !family)
    throw invalid(
      optionName,
      'a known model or <provider>/<model>:<effort> with provider openai, anthropic or google',
    );
  return { provider, family, model: model!, effort: effort! };
}

function sourceFor(unit: Unit, client: ClientName | null): ModelSourceKey {
  if (client) return client;
  const vendor = VENDOR_MODEL_SOURCES.find((source) => source === unit.provider);
  if (!vendor) throw invalid('--models', 'a supported provider');
  return vendor;
}

export function checkChoice(
  unit: Unit,
  saved: readonly ModelProfile[],
  client: ClientName | null,
  payment: 'subscription' | 'api',
  selection?: Selection,
  optionName = '--models',
): Unit {
  if (saved.some((profile) => sameUnit(unit, profile))) return unit;
  const { model, effort, provider } = unit;
  const source = sourceFor(unit, client);
  const list = selection?.lists[source];
  const label = sourceLabel(source, list);
  const offered = list?.names.includes(model);
  if (list && !offered) {
    const nearest = nearestModel(model, list.names);
    const suggestion = nearest ? `Try ${nearest}. ` : 'The list is empty. ';
    const refresh = client ? 'Update the client and look up again' : 'Look up again';
    const next = list.refreshProblem ?? `${refresh} with temrax agents models --refresh.`;
    if (!selection?.unchecked)
      throw new CliRefusal(
        'invalid_option',
        suggestion +
          `${label} does not list ${model}. ${next} ` +
          'To save this name, repeat the same command with --unchecked. Nothing was written.',
      );
    selection.messages.add(`Saved ${model} unchecked (--unchecked). ${label} does not list it.`);
  }
  if (client && offered) {
    const expected = modelProvider(model);
    if (expected && expected !== provider)
      throw invalid(optionName, `${expected}/${model} for this client`);
  }
  if (!list)
    selection?.messages.add(
      client
        ? `Model names are not checked for ${label}.`
        : `${label} has no list. Model names are not checked. Look up again with temrax agents models --refresh.`,
    );
  const confirmed = offered ? list?.efforts[model] : null;
  const efforts = confirmed ?? effortsOf(provider, model, client ? 'subscription' : payment);
  if (efforts && !efforts.includes(effort) && !(efforts.length === 0 && effort === 'none'))
    throw invalid(
      optionName,
      efforts.length
        ? `one of the efforts ${efforts.join(', ')} for ${model}`
        : `${model}:none because this model has no effort setting`,
    );
  if (list && offered && !confirmed)
    selection?.messages.add(`${label}: effort levels are not confirmed by the vendor.`);
  return unit;
}

/** Only the profiles in this cell before the edit count, regardless of their order. */
export function savedProfiles(config: EffectiveConfig, ids: readonly string[] = []) {
  return config.models.filter(({ id }) => ids.includes(id));
}

function parseImageOption(
  spec: string,
  config: EffectiveConfig,
  payment: 'subscription' | 'api',
  selection?: Selection,
): Unit | null {
  if (spec === 'off') return null;
  const unit = spec === 'on' ? IMAGE_CHECKER : readUnit(spec, config, null, '--image');
  if (unit.provider !== IMAGE_CHECKER.provider)
    throw invalid('--image', 'on, off or a model of OpenAI, because only those check pictures');
  const original = config.router.assignments.find(({ role }) => role === IMAGE_ROLE);
  return checkChoice(
    unit,
    savedProfiles(config, original?.profiles),
    null,
    payment,
    selection,
    '--image',
  );
}

const sameUnit = (a: Unit, b: Pick<ModelProfile, 'provider' | 'family' | 'model' | 'effort'>) =>
  a.provider === b.provider &&
  a.family === b.family &&
  a.model === b.model &&
  a.effort === b.effort;

function profileSlug(unit: Unit): string {
  const clean = unit.model
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  const base = /^[a-z]/u.test(clean)
    ? `${clean}-${unit.effort}`
    : `${unit.provider}-${clean || 'model'}-${unit.effort}`;
  return base.slice(0, 58);
}

const keepList = <T>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
): readonly T[] | undefined => {
  if (after && after.length > 0) return after;
  // Preserve an unrelated explicit empty list (`[]`) already present before this edit.
  if (before !== undefined && before.length === 0) return before;
  return undefined;
};

function tidy(before: ConfigFile, after: ConfigFile): ConfigFile {
  const plain = JSON.parse(JSON.stringify(after)) as Record<string, unknown>;
  const old = before as unknown as Record<string, unknown>;
  const isEmpty = (value: unknown) => JSON.stringify(value) === '{}';
  return Object.fromEntries(
    Object.entries(plain).filter(([key, value]) => !isEmpty(value) || isEmpty(old[key])),
  ) as unknown as ConfigFile;
}

function ensureReleases(
  before: ConfigFile,
  after: ConfigFile,
  touchedTemraxAgents: ReadonlySet<string>,
  explicitShares: readonly ShareEdit[],
): readonly Release[] | undefined {
  const existing = before.security?.providerData;
  const requiredReview = new Set((after.review?.required ?? []).map(({ role }) => role));
  const requiredQa = new Set((after.qa?.required ?? []).map(({ role }) => role));
  const policyRoles = new Set((after.review?.familyPolicy ?? []).map(({ role }) => role));
  const hasImage = (after.router?.assignments ?? []).some(({ role }) => role === IMAGE_ROLE);
  const hasEnforced =
    existing !== undefined ||
    explicitShares.length > 0 ||
    requiredReview.size > 0 ||
    requiredQa.size > 0 ||
    policyRoles.size > 0 ||
    hasImage;
  if (!hasEnforced) return undefined;

  const models = after.models ?? [];
  const beforeModels = before.models ?? [];
  const providersOf = (
    assignments: readonly { readonly role: string; readonly profiles: readonly string[] }[],
    pool: readonly ModelProfile[],
    filter: (role: string) => boolean,
  ) =>
    new Set(
      assignments
        .filter(({ role }) => filter(role))
        .flatMap(({ profiles }) => profiles)
        .map((id) => pool.find((m) => m.id === id)?.provider)
        .filter((provider): provider is string => provider !== undefined),
    );

  const isQa = (file: ConfigFile, role: string) =>
    (file.qa?.required ?? []).some((entry) => entry.role === role);
  const isWork = (file: ConfigFile, role: string) => (file.work?.roles ?? []).includes(role);
  const isImage = (role: string) => role === IMAGE_ROLE;
  const isReview = (file: ConfigFile, role: string) =>
    !isQa(file, role) && !isWork(file, role) && !isImage(role);

  const oldReview = providersOf(
    before.router?.assignments ?? [],
    beforeModels,
    (r) => touchedTemraxAgents.has(r) && isReview(before, r),
  );
  const oldQa = providersOf(
    before.router?.assignments ?? [],
    beforeModels,
    (r) => touchedTemraxAgents.has(r) && isQa(before, r),
  );
  const oldImage = providersOf(
    before.router?.assignments ?? [],
    beforeModels,
    (r) => touchedTemraxAgents.has(r) && isImage(r),
  );
  const nowReview = providersOf(
    [...(after.router?.assignments ?? []), ...(after.review?.writtenBy ?? [])],
    models,
    (r) => isReview(after, r),
  );
  const nowQa = providersOf(after.router?.assignments ?? [], models, (r) => isQa(after, r));
  const nowImage = providersOf(after.router?.assignments ?? [], models, (r) => isImage(r));
  const touchedReview = providersOf(
    after.router?.assignments ?? [],
    models,
    (r) => touchedTemraxAgents.has(r) && isReview(after, r),
  );
  const touchedQa = providersOf(
    after.router?.assignments ?? [],
    models,
    (r) => touchedTemraxAgents.has(r) && isQa(after, r),
  );
  const touchedImage = providersOf(
    after.router?.assignments ?? [],
    models,
    (r) => touchedTemraxAgents.has(r) && isImage(r),
  );

  let releases: Release[] = (existing ?? []).flatMap((release): Release[] => {
    const ended: ('review' | 'qa')[] = [];
    if (
      (oldReview.has(release.provider) || oldImage.has(release.provider)) &&
      !nowReview.has(release.provider) &&
      !nowImage.has(release.provider)
    )
      ended.push('review');
    if (oldQa.has(release.provider) && !nowQa.has(release.provider)) ended.push('qa');
    const imageEnded = oldImage.has(release.provider) && !nowImage.has(release.provider);
    if (ended.length === 0 && !imageEnded) return [release];
    const operations = release.operations.filter((op) => !ended.some((e) => e === op));
    if (operations.length === 0) return [];
    return [
      {
        ...release,
        operations,
        sides: remainingSides(release, operations),
        attachments: imageEnded ? false : release.attachments,
      },
    ];
  });

  const withheld = [...new Set((existing ?? []).flatMap(({ exclude = [] }) => exclude))];

  const need = (
    provider: string,
    operation: 'review' | 'qa',
    sides: Release['sides'],
    attachments = false,
  ) => {
    const at = releases.findIndex((r) => r.provider === provider);
    const current = releases[at];
    if (!current) {
      releases.push({
        provider,
        operations: [operation],
        sides,
        attachments,
        ...(withheld.length > 0 ? { exclude: withheld } : {}),
      });
      return;
    }
    releases[at] = {
      ...current,
      operations: [...new Set([...current.operations, operation])],
      sides: [...new Set([...current.sides, ...sides])],
      attachments: current.attachments || attachments,
    };
  };

  for (const provider of touchedReview) need(provider, 'review', ['base', 'candidate']);
  for (const provider of touchedQa) need(provider, 'qa', ['base']);
  for (const provider of touchedImage) need(provider, 'review', ['base'], true);

  for (const share of explicitShares) {
    const at = releases.findIndex((r) => r.provider === share.provider);
    if (share.remove) {
      if (at >= 0) releases = releases.filter((r) => r.provider !== share.provider);
      continue;
    }
    const previous = existing?.find((entry) => entry.provider === share.provider);
    const exclude = previous ? previous.exclude : withheld.length > 0 ? withheld : undefined;
    const nextEntry: Release = {
      provider: share.provider,
      operations: [...share.operations],
      sides: [...share.sides],
      attachments: share.attachments,
      ...(exclude ? { exclude } : {}),
    };
    if (at >= 0) releases[at] = nextEntry;
    else releases.push(nextEntry);
  }

  return keepList(before.security?.providerData, releases);
}

const EMPTY_ROUTER_EDITS: RouterEdits = { shares: [] };

export function applyAgentEdits(
  file: ConfigFile,
  config: EffectiveConfig,
  edits: readonly CellEdit[],
  routerEdits: RouterEdits = EMPTY_ROUTER_EDITS,
  selection?: Selection,
): ConfigFile {
  const effectiveMode =
    file.operation?.mode ?? (fromVersion5(config) ? config.operation.mode : 'single-user');
  if (routerEdits.merge !== undefined && effectiveMode === 'team')
    throw new CliRefusal(
      'agents_unsupported',
      'operation.merge is only available in single-user mode. In team mode, repository protection and the merge queue control merges. Nothing was written.',
    );
  if (routerEdits.pay === 'api' && (routerEdits.budget ?? file.router?.maxBudgetUsd) === 0) {
    const policy =
      routerEdits.atBudget ?? file.router?.budgetPolicy ?? config.router.budgetPolicy ?? 'stop';
    throw new CliRefusal(
      'budget_exceeded',
      policy === 'warn'
        ? 'The budget of a job is 0 USD with "warn" (which allows charges with a warning), so --pay api refuses to switch at 0 USD. Pass --budget with what one job over an API key may cost, for example --budget 10.'
        : 'The budget of a job is 0 USD with "stop", so no paid job starts. Pass --budget with what one job over an API key may cost, for example --budget 10.',
    );
  }

  const nextRoute =
    routerEdits.pay === 'api'
      ? 'api-first'
      : routerEdits.pay === 'subscription'
        ? 'subscription-only'
        : (file.router?.route ?? config.router.route);
  const payment = nextRoute === 'api-first' ? 'api' : 'subscription';
  const models: ModelProfile[] = [...(file.models ?? [])];
  let assignments = [...(file.router?.assignments ?? [])];
  let clientList = [...(file.agents ?? [])];
  let reviewRequired = file.review?.required ? [...file.review.required] : undefined;
  let familyPolicy: FamilyPolicyEntry[] | undefined = file.review?.familyPolicy
    ? [...file.review.familyPolicy]
    : undefined;
  let writtenBy = file.review?.writtenBy ? [...file.review.writtenBy] : undefined;
  let qaRequired = file.qa?.required ? [...file.qa.required] : undefined;
  let workRoles = file.work?.roles ? [...file.work.roles] : undefined;

  const touchedProfileIds = new Set<string>();
  const touchedTemraxAgents = new Set<string>();

  const idFor = (unit: Unit): string => {
    const known = models.find((profile) => sameUnit(unit, profile));
    if (known) return known.id;
    const base = profileSlug(unit);
    let id = base;
    for (let next = 2; models.some((profile) => profile.id === id); next += 1)
      id = `${base}-${next}`;
    models.push({ id, ...unit });
    return id;
  };

  const ensureImagePolicy = () => {
    familyPolicy = familyPolicy ?? [];
    if (!familyPolicy.some((entry) => entry.role === IMAGE_ROLE))
      familyPolicy.push({ role: IMAGE_ROLE, policy: 'any' });
  };

  // Apply `--image` convenience option first as an `image-checker` router edit.
  if (routerEdits.image !== undefined) {
    const imageUnit = parseImageOption(routerEdits.image, config, payment, selection);
    touchedTemraxAgents.add(IMAGE_ROLE);
    if (imageUnit === null) {
      const idx = assignments.findIndex((entry) => entry.role === IMAGE_ROLE);
      if (idx >= 0) {
        for (const id of assignments[idx]!.profiles) touchedProfileIds.add(id);
        assignments.splice(idx, 1);
      }
      if (familyPolicy) familyPolicy = familyPolicy.filter((e) => e.role !== IMAGE_ROLE);
    } else {
      if (clientList.some((entry) => entry.agent === IMAGE_ROLE))
        throw new CliRefusal(
          'agent_routed',
          `${IMAGE_ROLE} is a client agent. Remove its client entries before enabling --image.`,
        );
      const profileId = idFor(imageUnit);
      const idx = assignments.findIndex((entry) => entry.role === IMAGE_ROLE);
      if (idx >= 0) {
        for (const id of assignments[idx]!.profiles) touchedProfileIds.add(id);
        assignments[idx] = { role: IMAGE_ROLE, profiles: [profileId] };
      } else {
        assignments.push({ role: IMAGE_ROLE, profiles: [profileId] });
      }
      ensureImagePolicy();
    }
  }

  // First apply removals so an agent moving between client and Smart API Router in one call passes.
  for (const edit of edits) {
    if (!edit.remove) continue;
    if (edit.client !== null) {
      const idx = clientList.findIndex(
        (entry) => entry.agent === edit.agent && entry.client === edit.client,
      );
      if (idx >= 0) {
        for (const id of clientList[idx]!.profiles ?? []) touchedProfileIds.add(id);
        clientList.splice(idx, 1);
      }
    } else {
      touchedTemraxAgents.add(edit.agent);
      const idx = assignments.findIndex((entry) => entry.role === edit.agent);
      if (idx >= 0) {
        for (const id of assignments[idx]!.profiles) touchedProfileIds.add(id);
        assignments.splice(idx, 1);
      }
      if (reviewRequired) reviewRequired = reviewRequired.filter((e) => e.role !== edit.agent);
      if (familyPolicy) familyPolicy = familyPolicy.filter((e) => e.role !== edit.agent);
      if (writtenBy) {
        for (const entry of writtenBy) {
          if (entry.role === edit.agent) {
            for (const id of entry.profiles) touchedProfileIds.add(id);
          }
        }
        writtenBy = writtenBy.filter((e) => e.role !== edit.agent);
      }
      if (qaRequired) qaRequired = qaRequired.filter((e) => e.role !== edit.agent);
      if (workRoles) workRoles = workRoles.filter((role) => role !== edit.agent);
    }
  }

  for (const edit of edits) {
    if (edit.remove) continue;
    const original =
      edit.client === null
        ? file.router?.assignments?.find(({ role }) => role === edit.agent)
        : file.agents?.find(({ agent, client }) => agent === edit.agent && client === edit.client);
    const saved = savedProfiles(config, original?.profiles);
    const units = edit.models.map((spec) =>
      checkChoice(readUnit(spec, config, edit.client), saved, edit.client, payment, selection),
    );
    const profileIds = [...new Set(units.map(idFor))];

    if (edit.client !== null) {
      if (assignments.some((entry) => entry.role === edit.agent))
        throw new CliRefusal(
          'agent_routed',
          `Temrax starts ${edit.agent} itself. Change it without --client, or remove the router agent first.`,
        );
      const nextEntry: ClientAgent = {
        agent: edit.agent,
        client: edit.client,
        ...(edit.callerModel ? { callerModel: true as const } : {}),
        ...(profileIds.length > 0 ? { profiles: profileIds } : {}),
      };
      const idx = clientList.findIndex(
        (entry) => entry.agent === edit.agent && entry.client === edit.client,
      );
      if (idx >= 0) {
        for (const id of clientList[idx]!.profiles ?? []) touchedProfileIds.add(id);
        clientList[idx] = nextEntry;
      } else {
        clientList.push(nextEntry);
      }
    } else {
      if (clientList.some((entry) => entry.agent === edit.agent))
        throw new CliRefusal(
          'agent_routed',
          `${edit.agent} is a client agent. Pass --client to edit it, or remove its client entries first.`,
        );
      touchedTemraxAgents.add(edit.agent);
      const idx = assignments.findIndex((entry) => entry.role === edit.agent);
      if (idx >= 0) {
        for (const id of assignments[idx]!.profiles) touchedProfileIds.add(id);
        assignments[idx] = { role: edit.agent, profiles: profileIds };
      } else {
        assignments.push({ role: edit.agent, profiles: profileIds });
      }
      if (edit.agent === IMAGE_ROLE) ensureImagePolicy();
    }
  }

  for (const role of touchedTemraxAgents) {
    if (!qaRequired?.some((entry) => entry.role === role)) continue;
    const assignment = assignments.find((entry) => entry.role === role);
    if (!assignment) continue;
    const first = models.find((profile) => profile.id === assignment.profiles[0]);
    if (!canRunQaProvider(first?.provider)) {
      const option =
        role === IMAGE_ROLE &&
        routerEdits.image !== undefined &&
        !edits.some((edit) => !edit.remove && edit.client === null && edit.agent === IMAGE_ROLE)
          ? '--image'
          : '--models';
      throw invalid(
        option,
        `a model of Anthropic first for ${role}, because only Anthropic models write a QA plan`,
      );
    }
  }

  // Prune only profiles that were replaced/removed by this command and are now unreferenced.
  const stillUsed = new Set<string>([
    ...assignments.flatMap(({ profiles }) => profiles),
    ...clientList.flatMap(({ profiles = [] }) => profiles),
    ...(writtenBy ?? []).flatMap(({ profiles }) => profiles),
  ]);
  const writtenByModels = new Set<string>(
    (writtenBy ?? []).flatMap(({ model }) => (model !== undefined ? [model] : [])),
  );
  const prunedModels = models.filter(
    (profile) =>
      stillUsed.has(profile.id) ||
      writtenByModels.has(profile.model) ||
      !touchedProfileIds.has(profile.id),
  );

  const nextReview =
    file.review || (familyPolicy && familyPolicy.length > 0)
      ? {
          ...file.review,
          required: keepList(file.review?.required, reviewRequired),
          familyPolicy: keepList(file.review?.familyPolicy, familyPolicy),
          writtenBy: keepList(file.review?.writtenBy, writtenBy),
        }
      : undefined;
  const reviewEnded =
    (file.review?.required?.length ?? 0) > 0 && (reviewRequired?.length ?? 0) === 0;
  const nextQaRequired = keepList(file.qa?.required, qaRequired);
  const nextQa =
    nextQaRequired !== undefined ? { ...file.qa, required: nextQaRequired } : undefined;
  const nextWork = file.work
    ? {
        ...file.work,
        roles: keepList(file.work.roles, workRoles),
      }
    : undefined;

  const hasRouterFieldChange =
    routerEdits.pay !== undefined ||
    routerEdits.budget !== undefined ||
    routerEdits.atBudget !== undefined ||
    routerEdits.timeoutMinutes !== undefined;
  const needsDefaultBudget =
    routerEdits.pay === 'api' &&
    routerEdits.budget === undefined &&
    file.router?.maxBudgetUsd === undefined;
  const nextRouter =
    file.router || assignments.length > 0 || hasRouterFieldChange
      ? {
          ...file.router,
          ...(routerEdits.pay !== undefined ? { route: nextRoute } : {}),
          ...(routerEdits.budget !== undefined
            ? { maxBudgetUsd: routerEdits.budget }
            : needsDefaultBudget
              ? { maxBudgetUsd: BUDGET_USD }
              : {}),
          ...(routerEdits.atBudget !== undefined ? { budgetPolicy: routerEdits.atBudget } : {}),
          ...(routerEdits.timeoutMinutes !== undefined
            ? { timeoutMs: routerEdits.timeoutMinutes * 60_000 }
            : {}),
          assignments: keepList(file.router?.assignments, assignments),
        }
      : undefined;

  let nextSchemaVersion = file.schemaVersion;
  if (routerEdits.atBudget !== undefined) nextSchemaVersion = Math.max(nextSchemaVersion, 9);
  if (clientList.length > 0 || routerEdits.collectAfterDelivery !== undefined)
    nextSchemaVersion = Math.max(nextSchemaVersion, 10);
  if (routerEdits.merge === 'owner') nextSchemaVersion = Math.max(nextSchemaVersion, 11);

  const nextOperation =
    routerEdits.merge === undefined
      ? file.operation
      : routerEdits.merge === 'owner'
        ? {
            ...file.operation,
            mode: file.operation?.mode ?? 'single-user',
            merge: 'owner' as const,
          }
        : nextSchemaVersion >= 11 && file.operation?.merge !== undefined
          ? {
              ...file.operation,
              mode: file.operation?.mode ?? 'single-user',
              merge: 'default' as const,
            }
          : file.operation;

  const nextObservation =
    routerEdits.collectAfterDelivery === undefined
      ? file.observation
      : {
          ...file.observation,
          collectAfterDelivery: routerEdits.collectAfterDelivery,
        };

  const nextAgents = keepList(file.agents, clientList);
  const draft: ConfigFile = {
    ...file,
    schemaVersion: nextSchemaVersion,
    ...(nextOperation !== undefined ? { operation: nextOperation } : {}),
    ...(nextObservation !== undefined ? { observation: nextObservation } : {}),
    router: nextRouter,
    models: keepList(file.models, prunedModels),
    ...(nextAgents !== undefined
      ? { agents: nextAgents }
      : file.agents !== undefined
        ? { agents: undefined }
        : {}),
    ...(nextReview !== undefined ? { review: nextReview } : {}),
    ...(file.qa !== undefined ? { qa: nextQa } : {}),
    ...(nextWork !== undefined ? { work: nextWork } : {}),
    ...(reviewEnded && file.mergeGovernance
      ? { mergeGovernance: { ...file.mergeGovernance, verdict: undefined } }
      : {}),
  };

  const releases = ensureReleases(file, draft, touchedTemraxAgents, routerEdits.shares);
  const byKey =
    nextRoute === 'api-first' && (touchedTemraxAgents.size > 0 || routerEdits.pay === 'api');
  const relevantAssignments =
    routerEdits.pay === 'api'
      ? [...assignments, ...(writtenBy ?? [])]
      : assignments.filter(({ role }) => touchedTemraxAgents.has(role));
  const touchedJobs = relevantAssignments
    .flatMap(({ profiles }) => profiles)
    .map((id) => prunedModels.find((profile) => profile.id === id))
    .filter((profile): profile is ModelProfile => profile !== undefined);
  const credentialNames = byKey ? [...(file.credentials?.names ?? [])] : null;
  if (credentialNames) {
    for (const { provider, credentialName } of touchedJobs)
      if (
        credentialName === undefined &&
        !credentialNames.some((entry) => entry.provider === provider)
      )
        credentialNames.push({ provider, name: usualKeyName(provider) });
  }
  const withReleases: ConfigFile = {
    ...draft,
    ...(credentialNames && credentialNames.length > (file.credentials?.names?.length ?? 0)
      ? { credentials: { ...file.credentials, names: credentialNames } }
      : {}),
    ...(releases !== undefined || file.security?.providerData !== undefined
      ? {
          security: { ...file.security, providerData: releases },
        }
      : {}),
  };

  return tidy(file, withReleases);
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

type ChangeNotice = Notice & { readonly grantsData?: true };

function noticesFor(
  before: {
    readonly config: EffectiveConfig;
    readonly matrix: AgentMatrix;
    readonly file: ConfigFile;
  },
  after: {
    readonly config: EffectiveConfig;
    readonly matrix: AgentMatrix;
    readonly file: ConfigFile;
  },
  routerEdits: RouterEdits,
): ChangeNotice[] {
  const notices: ChangeNotice[] = [];
  const oldReview = new Set(reviewSettings(before.config).required.map(({ role }) => role));
  const nowReview = new Set(reviewSettings(after.config).required.map(({ role }) => role));
  for (const role of oldReview) {
    if (!nowReview.has(role))
      notices.push({
        check: true,
        text: `Review turns off for agent ${role}. Changes then merge without that review.`,
      });
  }
  const oldQa = new Set(
    fromVersion8(before.config) ? (before.config.qa?.required ?? []).map(({ role }) => role) : [],
  );
  const nowQa = new Set(
    fromVersion8(after.config) ? (after.config.qa?.required ?? []).map(({ role }) => role) : [],
  );
  for (const role of oldQa) {
    if (!nowQa.has(role))
      notices.push({ check: true, text: `The QA plan turns off for agent ${role}.` });
  }
  const hadImage = before.matrix.agents.some(({ agent }) => agent === IMAGE_ROLE);
  const hasImage = after.matrix.agents.some(({ agent }) => agent === IMAGE_ROLE);
  if (hadImage !== hasImage) {
    notices.push({
      check: false,
      text: hasImage
        ? 'The image checker turns on. It looks at pictures only when you run temrax image check.'
        : 'The image checker turns off.',
    });
  }
  const providers = new Set([
    ...before.matrix.shares.map(({ provider }) => provider),
    ...after.matrix.shares.map(({ provider }) => provider),
  ]);
  for (const provider of providers) {
    const old = before.matrix.shares.find((s) => s.provider === provider);
    const now = after.matrix.shares.find((s) => s.provider === provider);
    if (!now) {
      notices.push({ check: false, text: `${labelOf(provider)} no longer receives project data.` });
      continue;
    }
    if (!old && now.withheld.length > 0 && routerEdits.shares.some((s) => s.provider === provider))
      notices.push({
        check: false,
        text: `${labelOf(provider)} inherited ${now.withheld.length} exclusion pattern${now.withheld.length === 1 ? '' : 's'} from the other vendors.`,
      });
    const more =
      now.operations.some((op) => !old?.operations.includes(op)) ||
      now.sides.some((side) => !old?.sides.includes(side)) ||
      (now.attachments && !old?.attachments);
    if (more)
      notices.push({
        check: true,
        grantsData: true,
        text: `${labelOf(provider)} may receive project data: ${now.operations.join(', ')}, ${now.sides.join(' and ')}${now.attachments ? ', with attachments' : ''}.`,
      });
  }
  if (
    routerEdits.pay === 'api' &&
    routerEdits.budget === undefined &&
    before.file.router?.maxBudgetUsd === undefined &&
    after.file.router?.maxBudgetUsd === BUDGET_USD
  ) {
    notices.push({
      check: true,
      text:
        after.matrix.limits.budgetPolicy === 'warn'
          ? `Default budget set to ${BUDGET_USD} USD per job over an API key (warn at limit); change it with --budget.`
          : `Default budget set to ${BUDGET_USD} USD per job over an API key; change it with --budget.`,
    });
  }
  const oldMerge = before.file.operation?.merge ?? 'default';
  const nowMerge = after.file.operation?.merge ?? 'default';
  if (oldMerge !== nowMerge) {
    notices.push(
      nowMerge === 'owner'
        ? {
            check: false,
            text: 'Merges are reserved for the owner (operation.merge: "owner"). Temrax checks changes and leaves the target branch unchanged.',
          }
        : {
            check: true,
            text: 'Temrax may merge verified changes directly again (operation.merge: "default").',
          },
    );
  }
  const oldCollect = before.file.observation?.collectAfterDelivery ?? true;
  const nowCollect = after.file.observation?.collectAfterDelivery ?? true;
  if (oldCollect !== nowCollect) {
    notices.push({
      check: false,
      text: nowCollect
        ? 'Background observation collection after GitHub delivery turns on.'
        : 'Background observation collection after GitHub delivery turns off.',
    });
  }
  return notices;
}

export async function executeSetAgents(
  argv: readonly string[],
  host: Host,
  policy: AgentWritePolicy = {},
): Promise<AgentWriteOutcome> {
  const parsed = parseSetArgs(argv);
  const fakeOptions = {
    value: (name: string) =>
      name === '--repository' ? parsed.repository : name === '--git' ? parsed.git : undefined,
    flag: () => false,
    values: () => [],
  };
  const root = checkout(host, fakeOptions);
  const git = gitExecutable(host, fakeOptions);
  const text = await readOwnConfigWithRetry(join(root, OWN_FILE), host.platform);
  const request = expectedEdit(text, parsed.expect);

  const { config, file } = request.parse(() => {
    const config = accepted(
      text,
      `Temrax does not accept the present ${OWN_FILE}. Correct it first.`,
    );
    const file = JSON.parse(text) as ConfigFile;
    if (file.schemaVersion < 7)
      throw new CliRefusal(
        'config_refused',
        `${OWN_FILE} needs schemaVersion 7 or newer first. Run temrax init on an untouched setup, or update schemaVersion in ${OWN_FILE} by hand, then try again.`,
      );
    return { config, file };
  });

  let effectiveEdits = parsed.edits;
  let template: Parameters<typeof standardPlan>[0] | undefined;
  const extraNotices: Notice[] = [];
  if (parsed.standard) {
    const detected = await readComputer(host, configuredKeyNames(config));
    const { claude, codex, agy } = detected.clients;
    if (!claude && !codex && !agy)
      throw new CliRefusal(
        'client_missing',
        'No supported coding client (Claude Code, Codex, or Antigravity) was found on this computer. Install one of them or choose a model manually (temrax agents set --agent … --client … --models …). Nothing was written.',
      );
    template = {
      foundClients: detected.clients,
      existingAgents: file.agents ?? [],
      routedRoles: (file.router?.assignments ?? []).map(({ role }) => role),
    };
    effectiveEdits = standardClientEdits(template);
  }

  const needed = new Set<ModelSourceKey>();
  for (const edit of effectiveEdits) {
    for (const spec of edit.models)
      needed.add(sourceFor(readUnit(spec, config, edit.client), edit.client));
  }
  if (parsed.router.image && parsed.router.image !== 'off') needed.add('openai');
  const { lists: available, details } = policy.localModelsOnly
    ? { lists: localLists(host), details: new Map<ModelSourceKey, string>() }
    : await lookUpModels(
        host,
        root,
        config,
        request.stale ? new Set<ModelSourceKey>() : needed,
        false,
      );
  const lists = withRefreshHints(available, host, root);
  const selection: Selection = {
    lists,
    unchecked: parsed.unchecked,
    messages: new Set(details.values()),
  };
  if (template) {
    const plan = standardPlan({ ...template, lists });
    effectiveEdits = plan.edits;
    const hint = skippedClientHint({ ...template, lists });
    if (hint) extraNotices.push({ check: false, text: hint });
    for (const item of plan.skipped) {
      extraNotices.push({
        check: false,
        text: `Skipped ${item.agent} in ${sourceLabel(item.client, lists[item.client])}. The list does not offer ${item.unavailable}.`,
      });
    }
    for (const client of new Set(plan.skipped.map((item) => item.client))) {
      const problem = lists[client]?.refreshProblem;
      extraNotices.push({
        check: false,
        text: problem
          ? `${problem} To save an unlisted name, use temrax agents set --agent <name> --client ${client} --models <model>:<effort> --unchecked.`
          : `Update ${sourceLabel(client)} and look up the models again with temrax agents models --refresh`,
      });
    }
    if (effectiveEdits.length === 0 && !plan.skipped.length)
      extraNotices.push({
        check: false,
        text: 'No missing standard client agents apply automatically for the clients found on this computer.',
      });
  }

  const next =
    parsed.standard && effectiveEdits.length === 0
      ? file
      : applyAgentEdits(file, config, effectiveEdits, parsed.router, selection);
  for (const message of selection.messages) extraNotices.push({ check: false, text: message });
  const changes = request.changes(file, next);
  const edited = changes.length === 0 ? text : editJson(text, { ...next }, { keepOneLine: true });
  const nextConfig = accepted(edited, 'Temrax would not accept the new file.');
  const computer = await readComputer(host, configuredKeyNames(nextConfig));
  const before = { config, matrix: describeAgents(config, computer), file };
  const after = { config: nextConfig, matrix: describeAgents(nextConfig, computer), file: next };

  const commands = next.evidence?.stack?.commands ?? [];
  const edit = (version: string) => {
    try {
      const other = JSON.parse(version) as ConfigFile;
      const nextOther =
        parsed.standard && effectiveEdits.length === 0
          ? other
          : applyAgentEdits(other, accepted(version, ''), effectiveEdits, parsed.router, {
              ...selection,
              messages: new Set(),
            });
      return changesOf(other, nextOther).length === 0
        ? version
        : editJson(version, { ...nextOther }, { keepOneLine: true });
    } catch (error) {
      if (error instanceof CliRefusal || error instanceof SyntaxError) return null;
      throw error;
    }
  };
  const {
    main,
    next: nextStep,
    notices: deliveryNotices,
  } = await deliveryPlanFor(root, git, host, commands, { edited, edit });

  const notices = noticesFor(before, after, parsed.router);
  const allNotices = [...extraNotices, ...notices, ...deliveryNotices];
  const warnings = notices.filter(({ check }) => check).map(({ text: line }) => line);
  if (policy.confirmed === false && changes.length > 0 && warnings.length > 0)
    return { status: 'confirmation_required', warnings };
  if (changes.length > 0) {
    if (policy.writePreNotice) {
      for (const notice of notices) {
        if (notice.grantsData)
          host.write(
            `Before writing security.providerData — ${notice.text.replace(/\p{Cc}/gu, '?')}`,
          );
      }
    }
    await replaceOwnConfig(host, root, text, edited, { requireLock: policy.requireLock });
  }
  const fingerprint = fingerprintOf(edited);
  const inEffect = main.file.state === 'read' && main.file.fingerprint === fingerprint;
  const applied: Applied = {
    changes,
    notices: allNotices,
    matrix: after.matrix,
    fingerprint,
    main: main.branch,
    inEffect,
    next: nextStep,
  };
  return {
    status: 'saved',
    changed: changes.length > 0,
    fingerprint,
    changes,
    notices: allNotices,
    inEffect,
    delivery: deliveryLines(applied),
    deliverySteps: deliverySteps(applied),
    output: appliedText(applied),
  };
}

export async function setAgents(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    host.write(SET_HELP);
    return EXIT.passed;
  }
  const outcome = await executeSetAgents(argv, host, { confirmed: true, writePreNotice: true });
  if (outcome.status === 'saved') host.write(outcome.output);
  return EXIT.passed;
}
