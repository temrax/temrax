// Who reviews whom, with which model at which effort: a configuration and the facts of this
// computer, described for a reader. Pure. Every rule is the product's own: the family rule and the
// choice of profiles of `review run`, the data release of the router and the price catalog.
import {
  clientAgents,
  fromVersion5,
  fromVersion8,
  mergeGovernanceSettings,
  reviewSettings,
  writtenByEntries,
  workSettings,
} from '@temrax/core/config';
import type { ClientAgent, EffectiveConfig, RequiredReview } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { bundledCatalog, modelProvider, priceEntry } from '@temrax/pricing';
import { judgeEntries, resolveRole, unknownAuthor } from '@temrax/review';
import {
  CLAUDE_EFFORTS,
  CODEX_EFFORTS,
  credentialName,
  OPENAI_EFFORTS,
  providerDataOf,
  releaseFor,
} from '@temrax/router';
import type { ModelProfile } from '@temrax/router';
import { checkDays } from '../qualification.ts';
import { jobProfiles } from '../review.ts';
import { isNumberedAuthor, providerOf, PROVIDERS } from './computer.ts';
import type { Computer } from './computer.ts';
import { hintsOf, IMAGE_ROLE, MODEL_FORM } from './hints.ts';

/** What an agent works with. Model and effort are one choice and are shown together. */
export interface Setup {
  readonly model: string;
  readonly effort: string;
}

export interface Profile extends Setup {
  readonly id: string;
  readonly provider: string;
  readonly family: string;
}

export type Duty = 'review' | 'qa' | 'work' | 'image';

export type Payment = 'subscription' | 'api';

export interface Access {
  /**
   * What pays for a job, in the order Temrax tries it. A subscription behind the key takes over only
   * when the provider reports the credit used up or itself unavailable, never for a missing key.
   */
  readonly payments: readonly Payment[];
  /** The name of the key an API job reads. */
  readonly keyName: string | null;
  /** `null` when only a job can tell. */
  readonly ready: boolean | null;
  /**
   * The check that a client's model reads only what it may: `passed` here not long ago, `not_yet`, or
   * made by `each_job` anew. `null` when no such check runs, or when the key is open already.
   */
  readonly check: 'passed' | 'not_yet' | 'each_job' | null;
  /** The version of the client that passed it, where one is remembered. */
  readonly checkedWith?: string;
  readonly code: 'subscription_not_personal' | 'route_unsupported' | 'key_missing' | null;
}

export interface AgentEntry extends Profile {
  /** Its name: the `role` of `router.assignments`. */
  readonly agent: string;
  readonly duty: Duty;
  /** Whose work this list is for: a vendor or one model. `null` for the general list. */
  readonly writtenBy: Pick<Author, 'provider' | 'family' | 'model'> | null;
  /** The place in its list, from 1. The first one that may do the job does it. */
  readonly place: number;
  /** What needs this agent before it merges, or `null` when nothing does. */
  readonly required: RequiredReview['paths'] | null;
  /** A QA agent can also review changes on an independent set of paths. */
  readonly reviewPaths?: RequiredReview['paths'];
  readonly access: Access;
  /** Whether the price catalog knows the model. Without a price its cost is unknown. */
  readonly priced: boolean;
  /** Whether the client accepts the effort; `null` when Temrax cannot tell. */
  readonly effortAccepted: boolean | null;
  /** The risks for which the file asks for this agent as the second review. */
  readonly risks: readonly string[];
  /** Why no job starts with this profile on any computer, or `null` when the file allows it. */
  readonly refusal: FileRefusal | null;
}

/** The refusals of the router that follow from the configuration alone. */
export type FileRefusal =
  | 'provider_mismatch'
  | 'route_unsupported'
  | 'endpoint_mismatch'
  | 'key_missing'
  | 'unsupported_profile'
  | 'budget_exceeded';

export interface Author {
  readonly family: string;
  /** The vendor whose models have this family. */
  readonly provider: string | null;
  /** Named only where the reviewer depends on it. `null` stands for every other model of the family. */
  readonly model: string | null;
  /** Whether the file says that this family writes: with a profile that no agent of Temrax reads. */
  readonly named: boolean;
}

/** Who reviews the work of one author for one agent, as `review run` chooses. */
export interface Pairing {
  readonly agent: string;
  readonly author: Author;
  readonly reviewer: Profile | null;
  /** Tried when the reviewer's model is unavailable. */
  readonly fallback: Profile | null;
  /** The entry of `review.writtenBy` that chose the list, or `null` for the general one. */
  readonly chosenBy: 'model' | 'family' | null;
  /** Why the review would be refused, or `null` when it would start. */
  readonly code: string | null;
}

/** What the file sets for an agent in one place: the models in the order in which they are tried. */
export interface Choice {
  /** The model of the session that calls the agent comes before the profiles. */
  readonly callerModel: boolean;
  readonly profiles: readonly Profile[];
}

/** Who starts an agent: a client, or Temrax itself with its Smart API Router. */
export type Starter = ClientAgent['client'] | 'temrax';

/** One agent of the whole matrix with what the file sets for it at each starter. */
export interface MatrixRow {
  readonly agent: string;
  readonly set: Readonly<Partial<Record<Starter, Choice>>>;
}

/** What a provider may receive of the project. */
export interface Share {
  readonly provider: string;
  readonly operations: readonly string[];
  readonly sides: readonly string[];
  readonly attachments: boolean;
  /** Patterns of files withheld from this provider, beside those withheld from all. */
  readonly withheld: readonly string[];
}

/** `blocking` only for what stops every review or every QA plan. */
export interface Hint {
  readonly level: 'blocking' | 'warning' | 'info';
  readonly code: string | null;
  readonly cause: string;
  readonly next: string;
}

export interface AgentMatrix {
  readonly schemaVersion: number;
  /** Whether a merge waits for the tests and the gate. `observing` only records what they say. */
  readonly gate: 'required' | 'observing';
  readonly setup: 'verify' | 'review' | 'qa' | 'review-and-qa';
  /** A tagged review still applies when no profile has been assigned to its role. */
  readonly taggedReview?: { readonly role: string; readonly tags: readonly string[] };
  /** The whole matrix: the agents a client starts and those Temrax starts. */
  readonly matrix: readonly MatrixRow[];
  /** The agents Temrax starts, with what it needs to start them. */
  readonly agents: readonly AgentEntry[];
  readonly pairings: readonly Pairing[];
  readonly shares: readonly Share[];
  readonly limits: {
    /** What one job may cost over an API key. With `stop`, 0 starts no such job. */
    readonly maxBudgetUsd: number;
    readonly budgetPolicy: 'stop' | 'warn';
    readonly timeoutMs: number;
  };
  readonly hints: readonly Hint[];
}

const profileOf = ({ id, provider, family, model, effort }: ModelProfile): Profile => ({
  id,
  provider,
  family,
  model,
  effort,
});

/** The vendor whose models have this family. */
const vendorOf = (family: string) =>
  Object.entries(PROVIDERS).find(([, vendor]) => vendor.family === family)?.[0] ?? null;

const qaRequired = (config: EffectiveConfig) =>
  fromVersion8(config) ? (config.qa?.required ?? []) : [];

/** The efforts the client of a provider accepts for a model, or `null` when Temrax cannot tell. */
export function effortsOf(
  provider: string,
  model: string,
  payment: Payment,
): readonly string[] | null {
  if (provider === 'openai') return payment === 'api' ? OPENAI_EFFORTS : CODEX_EFFORTS;
  if (provider === 'anthropic') return CLAUDE_EFFORTS;
  const entry = priceEntry(bundledCatalog, model);
  return entry?.provider === 'google' ? entry.thinkingLevels : null;
}

/** The one address the adapter of each provider sends to with a key. */
export const ADDRESSES: Readonly<Record<string, string>> = {
  anthropic: 'https://api.anthropic.com/',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  openai: 'https://api.openai.com/v1',
};
function hasOtherAddress({ provider, endpoint }: ModelProfile): boolean {
  if (endpoint === undefined) return false;
  const plain = (address: string) => new URL(address).href.replace(/\/+$/u, '');
  try {
    return plain(endpoint) !== plain(ADDRESSES[provider]!);
  } catch {
    return true;
  }
}

/** Why the router starts no job with a profile because of the file alone, in the order it checks. */
function refusalOf(config: EffectiveConfig, profile: ModelProfile, duty: Duty): FileRefusal | null {
  const { provider, model, effort } = profile;
  const listed = modelProvider(bundledCatalog, model);
  if (listed !== null && listed !== provider) return 'provider_mismatch';
  if (providerOf(provider) === null) return 'route_unsupported';
  const byKey = duty !== 'work' && config.router.route === 'api-first';
  if (byKey && hasOtherAddress(profile)) return 'endpoint_mismatch';
  if (byKey && credentialName(config, profile) === null) return 'key_missing';
  if (!MODEL_FORM.test(model)) return 'unsupported_profile';
  if (!effortsOf(provider, model, byKey ? 'api' : 'subscription')?.includes(effort))
    return 'unsupported_profile';
  // Without a price the router cannot bound the cost, whatever the budget is.
  const { maxBudgetUsd, budgetPolicy } = config.router;
  const isPriced = priceEntry(bundledCatalog, model) !== null;
  const isSpent = maxBudgetUsd <= 0 && budgetPolicy !== 'warn';
  return byKey && (!isPriced || isSpent) ? 'budget_exceeded' : null;
}
// The router checks these for the fallback as well, before the first call.
const CHECKED_AHEAD: ReadonlySet<string | null> = new Set([
  'provider_mismatch',
  'route_unsupported',
  'endpoint_mismatch',
  'key_missing',
]);

/** Which check runs before the first job of this model, as the router starts it. */
function checkOf(
  config: EffectiveConfig,
  { provider, model, effort }: ModelProfile,
  duty: Duty,
  payment: Payment,
  computer: Computer,
): Access['check'] {
  // A worker writes in a folder of its own, and over the API only Claude runs in its client.
  if (duty === 'work' || (payment === 'api' && provider !== 'anthropic')) return null;
  if (provider !== 'openai') return 'each_job';
  if (config.router.readConfinement === 'non-strict') return null;
  const age = computer.checked[`${model}:${effort}`];
  return age !== undefined && age <= checkDays(config) ? 'passed' : 'not_yet';
}

// In the order the router checks: the subscription, the client, the key.
function accessOf(
  config: EffectiveConfig,
  profile: ModelProfile,
  duty: Duty,
  computer: Computer,
): Access {
  const provider = providerOf(profile.provider);
  // A routed worker always runs on the subscription, and Claude in its client on either payment.
  const personal = duty === 'work' || config.router.route === 'subscription-only';
  const keyName = personal ? null : credentialName(config, profile);
  const allowed = computer.subscriptions.includes(profile.provider);
  const hasClient = provider !== null && computer.clients[provider.program];
  const payments: readonly Payment[] = personal
    ? ['subscription']
    : allowed && hasClient
      ? ['api', 'subscription']
      : ['api'];
  const check = checkOf(config, profile, duty, payments[0]!, computer);
  const version =
    check === 'passed' ? computer.checkedWith?.[`${profile.model}:${profile.effort}`] : undefined;
  const known = { payments, keyName, ...(version === undefined ? {} : { checkedWith: version }) };
  const refused = (code: Access['code']) => ({ ...known, ready: false, check, code }) as const;
  if (personal && !allowed) return refused('subscription_not_personal');
  const needsClient = personal || profile.provider === 'anthropic';
  if (provider === null || (needsClient && !hasClient)) return refused('route_unsupported');
  // What a check has not shown, no table can promise.
  const isShown = check === null || check === 'passed';
  if (personal) return { ...known, ready: isShown ? true : null, check, code: null };
  const key = keyName === null ? 'not_set' : (computer.keys[keyName] ?? 'unknown');
  if (key === 'not_set') return refused('key_missing');
  if (key === 'unknown') return { payments, keyName, ready: null, check: null, code: null };
  return { ...known, ready: isShown ? true : null, check, code: null };
}

/** The full review scope for the terminal and the page. A tag can require a review on its own. */
export function reviewCoverage(config: EffectiveConfig) {
  const { required, second, familyMode } = reviewSettings(config);
  const scope: RequiredReview['paths'] | null =
    required.length === 0
      ? null
      : required.some(({ paths }) => paths === 'repository')
        ? 'repository'
        : [...new Set(required.flatMap(({ paths }) => paths))];
  return { required, second, familyMode, scope };
}

function routedAgents(config: EffectiveConfig, computer: Computer): AgentEntry[] {
  const workers = new Set(workSettings(config).roles);
  const plans = qaRequired(config);
  const { required: reviews, second } = reviewSettings(config);
  const lists = [
    ...config.router.assignments.map((assignment) => ({ ...assignment, writtenBy: null })),
    ...writtenByEntries(config).map(({ role, family, model = null, profiles }) => {
      const written = family ?? config.models.find((profile) => profile.model === model)!.family;
      const writtenBy = { provider: vendorOf(written), family: written, model };
      return { role, profiles, writtenBy };
    }),
  ];
  return lists.flatMap(({ role, profiles, writtenBy }) => {
    const plan = plans.find((entry) => entry.role === role);
    const duty: Duty = workers.has(role)
      ? 'work'
      : plan
        ? 'qa'
        : role === IMAGE_ROLE
          ? 'image'
          : 'review';
    const review = reviews.find((entry) => entry.role === role);
    const required = plan ?? review;
    // A review and an image check try their list in order. The other jobs take the first profile only.
    const single = duty === 'qa' || duty === 'work';
    return (single ? profiles.slice(0, 1) : profiles).map((id, index) => {
      const profile = config.models.find((model) => model.id === id)!;
      const access = accessOf(config, profile, duty, computer);
      const efforts = effortsOf(profile.provider, profile.model, access.payments[0]!);
      return {
        ...profileOf(profile),
        agent: role,
        duty,
        writtenBy,
        place: index + 1,
        required: required?.paths ?? null,
        ...(plan && review ? { reviewPaths: review.paths } : {}),
        risks: role === second.role ? second.tags : [],
        access,
        priced: priceEntry(bundledCatalog, profile.model) !== null,
        effortAccepted: efforts === null ? null : efforts.includes(profile.effort),
        refusal: refusalOf(config, profile, duty),
      };
    });
  });
}

// The places of the matrix, first to last. A project names its agents freely, so the first word that
// stands here decides. An agent without such a word stands at the end.
const PLACES: readonly (readonly string[])[] = [
  ['architect'],
  ['define'],
  ['harness'],
  ['qa'],
  ['implementer', 'work'],
  ['advisor'],
  ['co'],
  ['helper'],
  ['runner'],
  ['review'],
  ['image', 'img'],
];

function placeOf(agent: string, duty: Duty | null): number {
  // A name says more than the duty: an image checker is a review for Temrax. Only a plan is a plan.
  const words = [...(duty === 'qa' ? ['qa'] : []), ...agent.split(/[-_]/u), duty ?? ''];
  const places = words.map((word) => PLACES.findIndex((names) => names.includes(word)));
  return places.find((place) => place >= 0) ?? PLACES.length;
}

function rowsOf(config: EffectiveConfig, routed: readonly AgentEntry[]): MatrixRow[] {
  const chosen = (ids: readonly string[], callerModel = false): Choice => ({
    callerModel,
    profiles: ids.map((id) => profileOf(config.models.find((model) => model.id === id)!)),
  });
  const rows = new Map<string, Partial<Record<Starter, Choice>>>();
  const set = (agent: string, starter: Starter, choice: Choice) =>
    rows.set(agent, { ...rows.get(agent), [starter]: choice });
  for (const { agent, client, callerModel, profiles = [] } of clientAgents(config))
    set(agent, client, chosen(profiles, callerModel));
  for (const { role, profiles } of config.router.assignments) set(role, 'temrax', chosen(profiles));
  const dutyOf = (agent: string) => routed.find((entry) => entry.agent === agent)?.duty ?? null;
  return [...rows]
    .map(([agent, places]) => ({ agent, set: places }))
    .sort((a, b) => placeOf(a.agent, dutyOf(a.agent)) - placeOf(b.agent, dutyOf(b.agent)));
}

/** The profiles that no reviewing agent of Temrax reads, so their families write here. */
function writingProfiles(config: EffectiveConfig): readonly ModelProfile[] {
  const workers = new Set(workSettings(config).roles);
  const lists = [...config.router.assignments, ...writtenByEntries(config)];
  const reading = new Set(
    lists.filter(({ role }) => !workers.has(role)).flatMap(({ profiles }) => profiles),
  );
  return config.models.filter(
    ({ id, family }) => !reading.has(id) && !isNumberedAuthor(id, family),
  );
}

// Every family the file knows, and the family of each client Temrax works with: a review of work
// from a family without a profile is refused, and the reader should see that before it happens.
function authorsOf(config: EffectiveConfig): Author[] {
  const writing = new Set(writingProfiles(config).map(({ family }) => family));
  const singled = new Set(writtenByEntries(config).flatMap(({ model }) => model ?? []));
  const families = new Set([
    ...Object.values(PROVIDERS).map((vendor) => vendor.family),
    ...config.models.map((model) => model.family),
  ]);
  const authors = [...families].flatMap((family): Author[] => {
    const profiles = config.models.filter((model) => model.family === family);
    const author = {
      family,
      provider: vendorOf(family),
      model: null,
      named: writing.has(family),
    };
    const models = [...new Set(profiles.map(({ model }) => model))].map((model) => ({
      ...author,
      model,
    }));
    const isWithin = reviewSettings(config).familyMode === 'single-family';
    return [author, ...models.filter(({ model }) => isWithin || singled.has(model))];
  });
  return [...authors.filter(({ named }) => named), ...authors.filter(({ named }) => !named)];
}

function pairingOf(config: EffectiveConfig, role: string, author: Author): Pairing {
  const refused = (code: string): Pairing => ({
    agent: role,
    author,
    reviewer: null,
    fallback: null,
    chosenBy: null,
    code,
  });
  if (!fromVersion5(config)) return refused('review_unconfigured');
  const found = resolveRole(config, role);
  if ('status' in found) return refused(found.reason.code);
  // Without a name it is any model of the family that has no list of its own.
  const declared = { kind: 'author', family: author.family, model: author.model ?? '' } as const;
  if (unknownAuthor(config, declared)) return refused('author_unknown');
  const first = found.policy === 'other-model' ? firstReviewer(config, author) : null;
  if (found.policy === 'other-model' && first === null) return refused('first_review_missing');
  const { entries, chosenBy } = found.listFor([declared]);
  const { eligible } = judgeEntries({
    entries,
    policy: found.policy,
    familyMode: config.review.familyMode,
    authors: [declared],
    firstReview: first,
  });
  const [reviewer, fallback] = jobProfiles(eligible, null);
  if (!reviewer) return { ...refused('no_eligible_profile'), chosenBy };
  const release = releaseFor(providerDataOf(config.security), reviewer.provider, 'review');
  const withheld = !release.released
    ? release.refusal
    : ['base', 'candidate'].every((side) => release.release.sides.some((name) => name === side))
      ? null
      : 'view_incomplete';
  const ahead = fallback ? refusalOf(config, fallback, 'review') : null;
  const refusal =
    refusalOf(config, reviewer, 'review') ?? (CHECKED_AHEAD.has(ahead) ? ahead : null);
  return {
    agent: role,
    author,
    reviewer: profileOf(reviewer),
    fallback: fallback ? profileOf(fallback) : null,
    chosenBy,
    code: withheld ?? refusal,
  };
}

/** The first review a second one must differ from, when the file leaves no choice and it can run. */
function firstReviewer(config: EffectiveConfig, author: Author): Profile | null {
  const { familyPolicy, required } = reviewSettings(config);
  const roles = required.filter(({ role }) =>
    familyPolicy.some((entry) => entry.role === role && entry.policy === 'other-family'),
  );
  const first = roles.length === 1 ? pairingOf(config, roles[0]!.role, author) : null;
  return first?.code === null ? first.reviewer : null;
}

function pairingsOf(config: EffectiveConfig): Pairing[] {
  const { required, second, familyPolicy } = reviewSettings(config);
  const plans = new Set(qaRequired(config).map(({ role }) => role));
  // A file that requires no review can still name reviewers for a review by hand.
  const byHand = familyPolicy
    .map(({ role }) => role)
    .filter((role) => !plans.has(role) && role !== IMAGE_ROLE);
  const roles = new Set([
    ...(required.length > 0 ? required.map(({ role }) => role) : byHand),
    ...(second.tags.length > 0 || writtenByEntries(config).some(({ role }) => role === second.role)
      ? [second.role]
      : []),
  ]);
  const authors = authorsOf(config);
  const pairings = [...roles].flatMap((role) =>
    authors.map((author) => pairingOf(config, role, author)),
  );
  // A model stands beside its family where it has a list, or where the answer for it is another one:
  // by its other first review, or because a project reviews within one family.
  const answerOf = ({ reviewer, fallback, code }: Pairing) =>
    JSON.stringify([reviewer?.id, fallback?.id, code]);
  return pairings.filter((pairing) => {
    const { agent, author, chosenBy } = pairing;
    if (author.model === null || chosenBy === 'model') return true;
    const whole = pairings.find(
      (other) =>
        other.agent === agent &&
        other.author.family === author.family &&
        other.author.model === null,
    );
    return whole !== undefined && answerOf(whole) !== answerOf(pairing);
  });
}

/**
 * The matrix of one configuration on one computer: its agents, who reviews whom, what each provider
 * may receive, and what would stop a review. The same input gives the same answer.
 */
export function describeAgents(config: EffectiveConfig, computer: Computer): AgentMatrix {
  const { required, second, familyMode, scope } = reviewCoverage(config);
  const review = scope !== null || second.tags.length > 0;
  const plans = qaRequired(config).map(({ role }) => role);
  const { maxBudgetUsd, budgetPolicy = 'stop', timeoutMs } = config.router;
  const agents = routedAgents(config, computer);
  const described = {
    schemaVersion: config.schemaVersion,
    gate: [
      evidenceSettings(config).verify.effectLevel,
      mergeGovernanceSettings(config).gate.effectLevel,
    ].every((level) => level === 'required')
      ? 'required'
      : 'observing',
    setup: review
      ? plans.length > 0
        ? 'review-and-qa'
        : 'review'
      : plans.length > 0
        ? 'qa'
        : 'verify',
    ...(second.tags.length ? { taggedReview: second } : {}),
    matrix: rowsOf(config, agents),
    agents,
    pairings: pairingsOf(config),
    shares: (providerDataOf(config.security) ?? []).map((release) => ({
      provider: release.provider,
      operations: release.operations,
      sides: release.sides,
      attachments: release.attachments,
      withheld: release.exclude ?? [],
    })),
    limits: { maxBudgetUsd, budgetPolicy, timeoutMs },
  } as const;
  const hasSetup =
    required.length <= 1 &&
    plans.length <= 1 &&
    second.tags.length === 0 &&
    familyMode !== 'single-family';
  return { ...described, hints: hintsOf(described, plans, computer, hasSetup) };
}
