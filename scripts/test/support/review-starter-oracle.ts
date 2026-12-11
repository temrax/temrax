// The oracle of the review starter's decisions for the counter-test, written from
// docs/design/review-starter.md alone: the decision table and the paragraph under it, the `origin`
// bullet of "The review path", "The authors file", "The role" and "No silent fallback". It does not
// read the starter.

export type StarterPath = 'route' | 'review';
export type ReviewAuthor = 'claude' | 'codex';
export type PathAnswer = { readonly path: StarterPath } | { readonly refused: string };
export type FamilyAnswer = { readonly family: string } | { readonly refused: string };
export type RoleAnswer = { readonly role: string } | { readonly refused: string };
export type RepositoryNameAnswer = { readonly name: string } | { readonly refused: string };
export type PathFailure = 'review_path_failed' | null;

type JsonObject = { readonly [key: string]: unknown };

/** "only those two exact texts name the review path" */
const REVIEW_PATH_STAGES: readonly unknown[] = ['observing', 'required'];
/** "'Version 5 or later' is a whole number from 5, with no upper bound (a text `"5"` is not)" */
const FIRST_REVIEW_CONFIGURATION_VERSION = 5;
/** The table's last two rows: `pin-1` to `pin-7` refuse, "`pin-8` or later" takes the review path. */
const FIRST_REVIEW_PIN = 8;
/** "`pin-` and a number from 1"; the scenarios pass only this form, as the note says it is checked before. */
const PIN_FORM = /^pin-([1-9][0-9]*)$/u;

/** The path the table decides for the configuration and pin tag at the base. */
export function oraclePath(config: unknown, pinTag: string): PathAnswer {
  // "The rows are read in this order."
  if (!REVIEW_PATH_STAGES.includes(lastReviewStage(config))) return { path: 'route' };
  if (!isReviewConfigurationVersion(configurationVersion(config))) {
    return { refused: 'review_unconfigured' };
  }
  if (pinNumber(pinTag) < FIRST_REVIEW_PIN) return { refused: 'pin_without_review' };
  return { path: 'review' };
}

/** The `stage` of the last `review` record of `delivery.stages`; undefined when there is none. */
function lastReviewStage(config: unknown): unknown {
  // "'None' also covers a configuration or `delivery` that is no object, a stage plan that is no list"
  if (!isJsonObject(config) || !isJsonObject(config.delivery)) return undefined;
  const plan: unknown = config.delivery.stages;
  if (!Array.isArray(plan)) return undefined;
  // "Records of other components and earlier `review` records do not count."
  const reviewRecords = (plan as readonly unknown[]).filter(isReviewRecord);
  return reviewRecords.at(-1)?.stage;
}

/** "A `review` record is an object of the list whose `component` is `review`." */
function isReviewRecord(entry: unknown): entry is JsonObject {
  return isJsonObject(entry) && entry.component === 'review';
}

function isReviewConfigurationVersion(version: unknown): boolean {
  return (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    version >= FIRST_REVIEW_CONFIGURATION_VERSION
  );
}

function configurationVersion(config: unknown): unknown {
  return isJsonObject(config) ? config.schemaVersion : undefined;
}

/** "its number decides" */
function pinNumber(pinTag: string): number {
  const digits = PIN_FORM.exec(pinTag)?.[1];
  if (digits === undefined) throw new Error(`the scenario passed no pin tag: ${pinTag}`);
  return Number(digits);
}

/** "`anthropic` for a Claude author, `openai` for a Codex author" */
const PROVIDER_OF_AUTHOR: Readonly<Record<ReviewAuthor, string>> = {
  claude: 'anthropic',
  codex: 'openai',
};

/** The one family of the author's provider among the configuration's model profiles. */
export function oracleFamily(config: unknown, author: ReviewAuthor): FamilyAnswer {
  const families = familiesOfProvider(config, PROVIDER_OF_AUTHOR[author]);
  const [family] = families;
  // "No such entry, two different values, or a value that is no text refuses `author_family_unknown`"
  if (typeof family !== 'string' || families.some((other) => other !== family)) {
    return { refused: 'author_family_unknown' };
  }
  return { family };
}

/**
 * "the `family` values of the entries of `models` that are objects with that `provider`";
 * "entries of other providers do not count". `models` is read as a list: the note names its entries.
 */
function familiesOfProvider(config: unknown, provider: string): readonly unknown[] {
  const profiles: unknown = isJsonObject(config) ? config.models : undefined;
  if (!Array.isArray(profiles)) return [];
  return (profiles as readonly unknown[])
    .filter((entry): entry is JsonObject => isJsonObject(entry) && entry.provider === provider)
    .map((entry) => entry.family);
}

/** "The other provider is `openai` for a Claude author and `anthropic` for a Codex author." */
const OTHER_PROVIDER: Readonly<Record<ReviewAuthor, string>> = {
  claude: 'openai',
  codex: 'anthropic',
};
/**
 * "The role is the author's: `review-of-claude` for a Claude author, `review-of-codex` for a Codex
 * author."
 */
const ROUTE_ROLE: Readonly<Record<ReviewAuthor, string>> = {
  claude: 'review-of-claude',
  codex: 'review-of-codex',
};
/** "The role is `review`, the same for every author." */
const REVIEW_ROLE = 'review';
/** "has the text `other-family` exactly as its `policy`" */
const OTHER_FAMILY_POLICY = 'other-family';
/** "`review` has no key `familyMode`, or it has the text `cross-family` there." */
const FAMILY_MODE_KEY = 'familyMode';
const CROSS_FAMILY_MODE = 'cross-family';
const REVIEWER_NOT_ALLOWED = { refused: 'reviewer_not_allowed' } as const;
const REVIEW_ROLE_UNCONFIGURED = { refused: 'review_role_unconfigured' } as const;

/**
 * The role the starter passes on `path`, chosen from the base configuration and the author. Only
 * the role choice: the router-stage check, the slots stage, the table and the review path's inputs
 * come before it, and the path is given.
 */
export function oracleRole(config: unknown, author: ReviewAuthor, path: StarterPath): RoleAnswer {
  return path === 'route' ? routeRole(config, author) : reviewRole(config, author);
}

/**
 * "**Route path.** The role is the author's ... Every model of its profiles must have the other
 * provider as its `provider`; otherwise `reviewer_not_allowed`."
 */
function routeRole(config: unknown, author: ReviewAuthor): RoleAnswer {
  const role = ROUTE_ROLE[author];
  const models = modelsOfRole(config, role);
  if (models === null) return REVIEWER_NOT_ALLOWED;
  if (!models.every((model) => model.provider === OTHER_PROVIDER[author])) {
    return REVIEWER_NOT_ALLOWED;
  }
  return { role };
}

/**
 * "**Review path.** The role is `review`, the same for every author. The author's route role is not
 * read. The checks run in this order:"
 */
function reviewRole(config: unknown, author: ReviewAuthor): RoleAnswer {
  // "1. The author's family, as in [the authors file](...) (`author_family_unknown`)."
  const family = oracleFamily(config, author);
  if ('refused' in family) return family;
  // "2. The policy: ... Anything else refuses `review_role_unconfigured`."
  if (!hasOtherFamilyPolicy(config)) return REVIEW_ROLE_UNCONFIGURED;
  // "3. ... The profiles of `review` are read as above (`reviewer_not_allowed`)."
  const models = modelsOfRole(config, REVIEW_ROLE);
  if (models === null) return REVIEWER_NOT_ALLOWED;
  // "The profiles left for the author are those whose model's `family` is not the author's family;
  // the comparison is exact, and a value that is no text never equals it."
  const left = models.filter((model) => model.family !== family.family);
  // "At least one profile must be left, and every one left must have the other provider as its
  // `provider`; otherwise `reviewer_not_allowed`."
  if (left.length === 0) return REVIEWER_NOT_ALLOWED;
  if (!left.every((model) => model.provider === OTHER_PROVIDER[author])) {
    return REVIEWER_NOT_ALLOWED;
  }
  return { role: REVIEW_ROLE };
}

/**
 * "- `review` of the configuration is an object, and its `familyPolicy` is a list;
 *  - the first entry of that list that is an object with `role` `review` has the text
 *    `other-family` exactly as its `policy`;
 *  - `review` has no key `familyMode`, or it has the text `cross-family` there."
 */
function hasOtherFamilyPolicy(config: unknown): boolean {
  const review: unknown = isJsonObject(config) ? config.review : undefined;
  if (!isJsonObject(review)) return false;
  const policies: unknown = review.familyPolicy;
  if (!Array.isArray(policies)) return false;
  const policy = firstObjectWithRole(policies, REVIEW_ROLE);
  if (policy === undefined || policy.policy !== OTHER_FAMILY_POLICY) return false;
  return !Object.hasOwn(review, FAMILY_MODE_KEY) || review.familyMode === CROSS_FAMILY_MODE;
}

/**
 * "**The profiles of a role** are read the same way on both paths. `router.assignments` must be a
 * list. Its first entry that is an object with that `role` must have a `profiles` list with at
 * least one entry. ... No such assignment, an empty or missing list, or a profile that names no
 * model refuses `reviewer_not_allowed`." The model each profile names, in the profiles' order; null
 * where the note refuses. A `router` that is no object has no `assignments` list, so no such
 * assignment.
 */
function modelsOfRole(config: unknown, role: string): readonly JsonObject[] | null {
  const router: unknown = isJsonObject(config) ? config.router : undefined;
  const assignments: unknown = isJsonObject(router) ? router.assignments : undefined;
  if (!Array.isArray(assignments)) return null;
  const assignment = firstObjectWithRole(assignments, role);
  if (assignment === undefined) return null;
  const profiles: unknown = assignment.profiles;
  if (!Array.isArray(profiles) || profiles.length === 0) return null;
  const models = (profiles as readonly unknown[]).map((profile) => modelNamedBy(config, profile));
  return models.every((model) => model !== undefined) ? (models as readonly JsonObject[]) : null;
}

/**
 * "Each profile must name a model: the first entry of `models` (a list) that is an object with that
 * `id`." The profile is the `id`, compared exactly; the note does not ask for a text, so a number
 * names the model whose `id` is that number, and a list or object profile names none.
 */
function modelNamedBy(config: unknown, profile: unknown): JsonObject | undefined {
  const models: unknown = isJsonObject(config) ? config.models : undefined;
  if (!Array.isArray(models)) return undefined;
  return (models as readonly unknown[]).find(
    (entry): entry is JsonObject => isJsonObject(entry) && entry.id === profile,
  );
}

/** "the first entry of that list that is an object with `role` ..." */
function firstObjectWithRole(list: readonly unknown[], role: string): JsonObject | undefined {
  return list.find((entry): entry is JsonObject => isJsonObject(entry) && entry.role === role);
}

/**
 * "`https://`, `ssh://git@` or `git@`; a host of letters, digits, dots and hyphens; `/` or `:`; the
 * owner; `/`; the name; then optionally `.git` and optionally `/`, nothing else. Owner and name are
 * ASCII letters, digits, `_`, `.` and `-`, at least one character each." The last segment still
 * holds the optional `.git`.
 */
const ORIGIN_FORM =
  /^(?:https:\/\/|ssh:\/\/git@|git@)(?<host>[A-Za-z0-9.-]+)[/:](?<owner>[A-Za-z0-9_.-]+)\/(?<segment>[A-Za-z0-9_.-]+)\/?$/u;
/** "The host must be `github.com` (compared without case)." */
const GITHUB_HOST = 'github.com';
const GIT_SUFFIX = '.git';
const REFUSED_ORIGIN = { refused: 'origin_not_github' } as const;

interface GitHubOrigin {
  readonly owner: string;
  /** The name with the optional `.git` still attached. */
  readonly segment: string;
}

/** `owner/name` of an `origin` URL. */
export function oracleRepositoryName(url: string): RepositoryNameAnswer {
  const origin = githubOrigin(url);
  if (origin === null) return REFUSED_ORIGIN;
  return { name: `${origin.owner}/${nameOf(origin.segment)}` };
}

/**
 * "One trailing `.git` is not part of the name as long as a name remains (`r.git.git` is `r.git`; a
 * last part that is `.git` alone is the name `.git`)."
 */
function nameOf(segment: string): string {
  const dropsSuffix = segment.endsWith(GIT_SUFFIX) && segment.length > GIT_SUFFIX.length;
  return dropsSuffix ? segment.slice(0, -GIT_SUFFIX.length) : segment;
}

function githubOrigin(url: string): GitHubOrigin | null {
  // "after trimming white space"
  const groups = ORIGIN_FORM.exec(url.trim())?.groups;
  const host = groups?.host;
  const owner = groups?.owner;
  const segment = groups?.segment;
  if (host === undefined || owner === undefined || segment === undefined) return null;
  if (host.toLowerCase() !== GITHUB_HOST) return null;
  return { owner, segment };
}

/** "Exit 1 is the review's answer, not a failure of the path." */
const ANSWERS_OF_REVIEW_RUN: readonly number[] = [0, 1];
/** "(with `--check`: any exit but 0)" */
const ANSWERS_OF_REVIEW_CHECK: readonly number[] = [0];

/** Whether the starter marks the exit `review_path_failed`. */
export function oracleFailure(path: StarterPath, check: boolean, exit: number): PathFailure {
  // "On the route path no exit is such a failure."
  if (path === 'route') return null;
  const answers = check ? ANSWERS_OF_REVIEW_CHECK : ANSWERS_OF_REVIEW_RUN;
  // "any exit but 0 and 1 (with `--check`: any exit but 0) adds ... `failure: "review_path_failed"`"
  return answers.includes(exit) ? null : 'review_path_failed';
}

/** A JSON object: not null and not a list. */
function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
