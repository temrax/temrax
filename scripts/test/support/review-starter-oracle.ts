// The oracle of the review starter's decisions for the counter-test, written from
// docs/design/review-starter.md alone: the decision table and the paragraph under it, the `origin`
// bullet of "The review path", "The authors file" and "No silent fallback". It does not read the
// starter.

export type StarterPath = 'route' | 'review';
export type ReviewAuthor = 'claude' | 'codex';
export type PathAnswer = { readonly path: StarterPath } | { readonly refused: string };
export type FamilyAnswer = { readonly family: string } | { readonly refused: string };
export type RepositoryNameAnswer = { readonly name: string } | { readonly refused: string };
export type PathFailure = 'review_path_failed' | null;

type JsonObject = { readonly [key: string]: unknown };

/** "only those two exact texts name the review path" */
const REVIEW_PATH_STAGES: readonly unknown[] = ['observing', 'required'];
/** "'Version 5' is the number 5 exactly (a text `"5"` is not)." */
const REVIEW_CONFIGURATION_VERSION = 5;
/** The table's last two rows: `pin-1` to `pin-7` refuse, "`pin-8` or later" takes the review path. */
const FIRST_REVIEW_PIN = 8;
/** "`pin-` and a number from 1"; the scenarios pass only this form, as the note says it is checked before. */
const PIN_FORM = /^pin-([1-9][0-9]*)$/u;

/** The path the table decides for the configuration and pin tag at the base. */
export function oraclePath(config: unknown, pinTag: string): PathAnswer {
  // "The rows are read in this order."
  if (!REVIEW_PATH_STAGES.includes(lastReviewStage(config))) return { path: 'route' };
  if (configurationVersion(config) !== REVIEW_CONFIGURATION_VERSION) {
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
