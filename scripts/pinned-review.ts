import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { createPrivateFolder, placesOf } from '../packages/cli/src/places.ts';
import type { loadConfig, resolveConfig } from '../packages/core/src/config.ts';
import type { executionSettings } from '../packages/core/src/execution.ts';
import type { measurementLineEnabled } from '../packages/core/src/observation.ts';
import type { Hold, openSlots } from '../packages/slots/src/index.ts';

// The pinned review starter: runs one cross-family review of Temrax's own pull requests through
// the tool checkout at the pin. Pin record, stage plan and configuration come from the base commit,
// never from the candidate or a working tree; this file itself must equal its copy at the base, so
// a pull request cannot change the starter that reviews it.
//
//   node scripts/pinned-review.ts --author claude|codex|antigravity --repository <dir> --base <commit>
//        --candidate <commit> --prompt-file <file> --out <new dir> --tool <dir>
//        [--pull-request <n>] [--author-model <model>] [--git <file>] [--gh <file>]
//        [--profile <id>] [--claude <file> | --codex <file>] [--check]
//
// Two paths, decided from the base alone (`docs/design/review-starter.md`): while the base's
// stage plan has no `review` record in use, `temrax route` runs as it always did. Once it has one,
// `temrax review run` of the pinned tool reviews the platform's pull request and writes the
// verdict record into the records repository (`--repository`) under the role `review`, the same for
// every author; a pin without that command, a base configuration before version 5, or one whose
// `review` role leaves no independent reviewer refuses, and a failing review
// path never falls back to route or to the author's role. The starter builds its own argument list;
// nothing the caller supplies is passed through.
// While the base's stage plan has slots `observing`, the review waits in arrival order for a load
// slot of the slot code of the pinned clone; when no slot can be had, the starter records why and
// runs the review without one, so a slot never blocks a review.
//
// Since `pin-7` the pinned clone runs the Python keeper: on Windows its runtime must be installed
// (`node scripts/keeper-runtime.ts install`), and the starter refuses a clone without it before
// any slot or model call. Every probe of the job leaves its grammar audit in `probe-record.json`
// beside `result.json`. The read confinement stays the router's default (`strict`): the starter
// passes none, so the configuration at the base decides.

// The starter is checked against its base as a single file. Keep it standalone.
function supportedVersion(version: unknown): version is number {
  return typeof version === 'number' && Number.isInteger(version) && version >= 1 && version <= 10;
}

export const STARTER_PATH = 'scripts/pinned-review.ts';
export const PIN_PATH = 'temrax.pin.json';
export const CONFIG_PATH = 'temrax.config.json';
export const MAIN_REF = 'refs/remotes/origin/main';
// The interpreter of the Windows keeper in the tool clone, put there by the runtime install step.
export const KEEPER_RUNTIME_PATH = join('packages', 'keeper-win32-x64', 'runtime', 'python.exe');

const OPTIONS = {
  '--author': 'value',
  '--repository': 'value',
  '--base': 'value',
  '--candidate': 'value',
  '--prompt-file': 'value',
  '--out': 'value',
  '--tool': 'value',
  '--pull-request': 'value',
  '--author-model': 'value',
  '--profile': 'value',
  '--git': 'value',
  '--gh': 'value',
  '--claude': 'value',
  '--codex': 'value',
  '--check': 'flag',
} as const;
type OptionName = keyof typeof OPTIONS;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const PIN_TAG = /^pin-[1-9][0-9]{0,5}$/u;
const PROFILE_ID = /^[a-z][a-z0-9_-]{0,63}$/u;
const PULL_REQUEST = /^[1-9][0-9]{0,9}$/u;
// A model name as configurations write it, within the form of the governance records.
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/u;
// The URL forms of a GitHub `origin`, as the checked command reads them.
const ORIGIN_URL =
  /^(?:https:\/\/|ssh:\/\/git@|git@)([A-Za-z0-9.-]+)[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u;

// The author declares the caller and family. Only the base assigns the reviewer.
export const AUTHORS = {
  claude: { provider: 'anthropic', family: 'claude' },
  codex: { provider: 'openai', family: 'gpt' },
  antigravity: { provider: 'google', family: 'gemini' },
} as const;
export type Author = keyof typeof AUTHORS;

// The role of the review path, for every author: its family policy leaves the review command only
// profiles of another family than the author's (`docs/design/review-starter.md`, "The role").
export const NEUTRAL_ROLE = 'review';

// Stages in which the router is Temrax's review route.
const ROUTER_IN_USE = ['observing', 'required'];

// Stages in which the review command is Temrax's review path.
const REVIEW_IN_USE = ['observing', 'required'];

// The last pin whose tool has no review path (`temrax review run --vcs github`): pins up to it run
// route only, so a base that names the review path with such a pin refuses.
export const LAST_ROUTE_ONLY_PIN = 7;

// The label of a review's hold in the slot-state record.
export const SLOT_LABEL = 'pinned-review';

// The Codex home of the subscription fallback: a home of its own below the user's home, never the
// client's default home and never a folder the caller names, so the fallback runs on the login
// placed there for Temrax's reviews.
export function codexHomeOf(home: string): string {
  return join(home, '.temrax', 'codex-native');
}

export class StarterRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface StarterInput {
  readonly author: Author;
  readonly repository: string;
  readonly base: string;
  readonly candidate: string;
  readonly promptFile: string;
  readonly out: string;
  readonly tool: string;
  // The platform's pull request and the model that implemented it: required on the review path.
  readonly pullRequest: string | null;
  readonly authorModel: string | null;
  readonly profile: string | null;
  readonly git: string;
  // The GitHub CLI the review path's adapter reads the pull request with.
  readonly gh: string;
  readonly claude: string | null;
  // The Codex CLI and its home for the subscription fallback of the OpenAI reviewer, or none.
  readonly codex: { readonly executable: string; readonly home: string } | null;
  readonly check: boolean;
}

export interface Pin {
  /** A legacy record may name a label. Tool selection always uses the commit. */
  readonly tag?: string;
  readonly commit: string;
}

// Whether the review takes a slot: only while the base's stage plan has slots `observing`.
export type SlotStage = 'observing' | 'not_in_use';

// The path a review takes: `temrax route`, or `temrax review run` writing a verdict record.
export type StarterPath = 'route' | 'review';

// What the path was decided from, all read at the base.
export interface Decision {
  readonly path: StarterPath;
  // The stage of the last `review` record of the stage plan, or `null` without one.
  readonly reviewStage: string | null;
  readonly schemaVersion: unknown;
  readonly pin: string;
}

// The declared author set the review path hands the review command.
export interface Authors {
  readonly candidate: string;
  readonly entries: readonly {
    readonly kind: 'author';
    readonly family: string;
    readonly model: string;
  }[];
}

export interface Prepared {
  readonly pin: Pin;
  // The author's role on the route path, `review` on the review path.
  readonly role: string;
  readonly slots: SlotStage;
  readonly decision: Decision;
  // The argument list of the review: `temrax route`, or `temrax review run` on the review path.
  readonly argv: readonly string[];
  // The review path's check without a model call (`temrax review status`), or `null` on route.
  readonly checkArgv: readonly string[] | null;
  readonly authors: Authors | null;
  // Whether the review runs with a temporary folder of its own (`reviewEnvironment`).
  readonly ownTemporaryFolder: boolean;
}

export function parseOptions(
  args: readonly string[],
  platform = process.platform,
  home = homedir(),
): StarterInput {
  const values = new Map<OptionName, string | true>();
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index]!;
    if (!Object.hasOwn(OPTIONS, name))
      throw new StarterRefusal('invalid_option', 'unknown option or positional argument');
    const option = name as OptionName;
    if (values.has(option)) throw new StarterRefusal('invalid_option', `repeated option ${option}`);
    if (OPTIONS[option] === 'flag') {
      values.set(option, true);
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new StarterRefusal('invalid_option', `option ${option} takes a value`);
    values.set(option, value);
    index += 1;
  }
  const text = (name: OptionName): string | null => {
    const value = values.get(name);
    return typeof value === 'string' ? value : null;
  };
  const required = (name: OptionName): string => {
    const value = text(name);
    if (value === null) throw new StarterRefusal('invalid_option', `option ${name} is required`);
    return value;
  };
  const path = (name: OptionName): string => {
    const value = required(name);
    if (!isAbsolute(value))
      throw new StarterRefusal('invalid_option', `option ${name} takes an absolute path`);
    return resolve(value);
  };
  const author = required('--author');
  if (author !== 'claude' && author !== 'codex' && author !== 'antigravity')
    throw new StarterRefusal(
      'invalid_option',
      'option --author takes claude, codex or antigravity',
    );
  const profile = text('--profile');
  if (profile !== null && !PROFILE_ID.test(profile))
    throw new StarterRefusal('invalid_option', 'option --profile takes a profile identifier');
  const commit = (name: OptionName): string => {
    const value = required(name);
    if (!OBJECT_ID.test(value))
      throw new StarterRefusal('invalid_option', `option ${name} takes a full commit id`);
    return value;
  };
  const claude = text('--claude');
  const codex = text('--codex');
  if (claude !== null && codex !== null)
    throw new StarterRefusal('invalid_option', 'choose at most one reviewer client');
  if (codex !== null && platform !== 'win32')
    throw new StarterRefusal(
      'invalid_option',
      'the Codex fallback is qualified for the native launcher on Windows only',
    );
  let git = text('--git');
  if (git === null) {
    git = platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
  } else if (!isAbsolute(git)) {
    throw new StarterRefusal('invalid_option', 'option --git takes an absolute path');
  }
  let gh = text('--gh');
  if (gh === null) {
    gh = platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh';
  } else if (!isAbsolute(gh)) {
    throw new StarterRefusal('invalid_option', 'option --gh takes an absolute path');
  }
  const pullRequest = text('--pull-request');
  if (pullRequest !== null && !PULL_REQUEST.test(pullRequest))
    throw new StarterRefusal('invalid_option', 'option --pull-request takes a pull request number');
  const authorModel = text('--author-model');
  if (authorModel !== null && !MODEL_NAME.test(authorModel))
    throw new StarterRefusal('invalid_option', 'option --author-model takes a model name');
  return {
    author,
    repository: path('--repository'),
    base: commit('--base'),
    candidate: commit('--candidate'),
    promptFile: path('--prompt-file'),
    out: path('--out'),
    tool: path('--tool'),
    pullRequest,
    authorModel,
    profile,
    git,
    gh,
    claude: claude === null ? null : path('--claude'),
    codex: codex === null ? null : { executable: path('--codex'), home: codexHomeOf(home) },
    check: values.get('--check') === true,
  };
}

// Git with no global, system or inherited repository configuration and no replacement objects.
function gitEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) environment[name] = value;
  environment.GIT_CONFIG_NOSYSTEM = '1';
  environment.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  environment.GIT_NO_REPLACE_OBJECTS = '1';
  environment.GIT_TERMINAL_PROMPT = '0';
  return environment;
}

interface GitResult {
  readonly status: number | null;
  readonly stdout: Buffer;
}

function runGit(git: string, directory: string, args: readonly string[]): GitResult {
  const result = spawnSync(git, ['-C', directory, ...args], {
    env: gitEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw new StarterRefusal('git_unavailable', 'Git could not be started');
  return { status: result.status, stdout: result.stdout };
}

function gitText(git: string, directory: string, args: readonly string[]): string | null {
  const result = runGit(git, directory, args);
  return result.status === 0 ? result.stdout.toString('utf8').trim() : null;
}

/** The commit a revision names in `directory`, read with Git's configuration isolated; or null. */
export function resolveCommit(git: string, directory: string, revision: string): string | null {
  return gitText(git, directory, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]);
}

function isAncestor(git: string, directory: string, older: string, newer: string): boolean {
  return runGit(git, directory, ['merge-base', '--is-ancestor', older, newer]).status === 0;
}

/**
 * JSON read exactly: a key twice in one object, a reserved key, or a number whose text is not the
 * number JavaScript reads (rounded, an exponent, a trailing zero) throws, where `JSON.parse` would
 * keep the last value or round. Shared with `checked-gh.ts`.
 */
export function parseExactJson(text: string): unknown {
  const value: unknown = JSON.parse(
    text,
    (_key, parsed: unknown, context?: { readonly source?: string }) => {
      if (typeof parsed === 'number' && String(parsed) !== context?.source)
        throw new SyntaxError('a number is not read exactly');
      return parsed;
    },
  );
  // Syntax was checked by the parse; every key token is compared within its own object.
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}[\]:,]/gu) ?? [];
  const scopes: (Set<string> | null)[] = [];
  tokens.forEach((token, index) => {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token.startsWith('"') && tokens[index + 1] === ':') {
      const key = JSON.parse(token) as string;
      const keys = scopes.at(-1);
      if (!keys || keys.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key))
        throw new SyntaxError('a key is given twice or reserved');
      keys.add(key);
    }
  });
  return value;
}

/** The bytes of `path` at the base commit; a missing file refuses. */
export function blobAtBase(git: string, repository: string, base: string, path: string): Buffer {
  const result = runGit(git, repository, ['cat-file', 'blob', `${base}:${path}`]);
  if (result.status !== 0)
    throw new StarterRefusal('base_file_missing', `${path} is missing at the base`);
  return result.stdout;
}

/** The JSON document of `path` at the base commit; a missing or invalid file refuses. */
export function jsonAtBase(git: string, repository: string, base: string, path: string): unknown {
  try {
    return parseExactJson(
      new TextDecoder('utf-8', { fatal: true }).decode(blobAtBase(git, repository, base, path)),
    );
  } catch (error) {
    if (error instanceof StarterRefusal) throw error;
    throw new StarterRefusal('base_file_invalid', `${path} at the base is not JSON read exactly`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parsePin(value: unknown): Pin {
  if (isRecord(value) && typeof value.commit === 'string' && OBJECT_ID.test(value.commit)) {
    const keys = Object.keys(value).sort().join(',');
    if (value.schemaVersion === 2 && keys === 'commit,schemaVersion')
      return { commit: value.commit };
    if (
      value.schemaVersion === 1 &&
      keys === 'commit,schemaVersion,tag' &&
      typeof value.tag === 'string' &&
      PIN_TAG.test(value.tag)
    )
      return { tag: value.tag, commit: value.commit };
  }
  throw new StarterRefusal('pin_invalid', 'the base needs an exact pin record');
}

// The stage of the router, from the base configuration: both paths need it in use. Only the exact
// texts of a stage in use count; a value of another type is never converted.
export function checkRouterInUse(config: unknown): void {
  requireVersion(config);
  const records = isRecord(config) && isRecord(config.delivery) ? config.delivery.stages : null;
  const router = Array.isArray(records)
    ? records.filter((record) => isRecord(record) && record.component === 'router').at(-1)
    : undefined;
  if (
    !isRecord(router) ||
    typeof router.stage !== 'string' ||
    !ROUTER_IN_USE.includes(router.stage)
  )
    throw new StarterRefusal(
      'router_not_in_use',
      'the stage plan at the base does not use the router',
    );
}

type Provider = (typeof AUTHORS)[Author]['provider'];
interface Reviewer {
  readonly id: string;
  readonly provider: Provider;
  readonly family: string;
}

// Keep the assignment order. An unresolved entry invalidates the list, including
// when the caller selected a different profile.
function roleProfiles(config: unknown, role: string): Reviewer[] {
  const assignments =
    isRecord(config) && isRecord(config.router) ? config.router.assignments : null;
  const assignment = Array.isArray(assignments)
    ? assignments.find((entry) => isRecord(entry) && entry.role === role)
    : undefined;
  if (
    !isRecord(assignment) ||
    !Array.isArray(assignment.profiles) ||
    assignment.profiles.length === 0
  )
    throw new StarterRefusal('reviewer_not_allowed', `the base configuration has no role ${role}`);
  const models = isRecord(config) && Array.isArray(config.models) ? config.models : [];
  return assignment.profiles.map((profile) => {
    const model = models.find((entry) => isRecord(entry) && entry.id === profile);
    if (
      typeof profile !== 'string' ||
      !isRecord(model) ||
      typeof model.family !== 'string' ||
      !model.family ||
      (model.provider !== 'openai' && model.provider !== 'anthropic' && model.provider !== 'google')
    )
      throw new StarterRefusal(
        'reviewer_not_allowed',
        `every profile of ${role} must name a supported reviewer`,
      );
    return { id: profile, family: model.family, provider: model.provider };
  });
}

// Route passes its entire list to dispatch. A fallback must have the primary
// provider and both profiles must be independent of the caller.
function routeReviewer(config: unknown, author: Author) {
  const role = `review-of-${author}`;
  const profiles = roleProfiles(config, role);
  const { provider } = profiles[0]!;
  const caller = AUTHORS[author];
  if (
    provider === caller.provider ||
    profiles.some((entry) => entry.provider !== provider || entry.family === caller.family)
  )
    throw new StarterRefusal('reviewer_not_allowed', `${role} needs one independent provider`);
  return { role, provider };
}

function neutralReviewer(config: unknown, family: string, profile: string | null) {
  const review = isRecord(config) && isRecord(config.review) ? config.review : null;
  const policies = review !== null && Array.isArray(review.familyPolicy) ? review.familyPolicy : [];
  const policy = policies.find((entry) => isRecord(entry) && entry.role === NEUTRAL_ROLE);
  if (
    !isRecord(policy) ||
    policy.policy !== 'other-family' ||
    (Object.hasOwn(review!, 'familyMode') && review!.familyMode !== 'cross-family')
  )
    throw new StarterRefusal(
      'review_role_unconfigured',
      `the base configuration gives ${NEUTRAL_ROLE} no other-family policy in the cross-family mode`,
    );
  // Under this policy the review command skips exactly the author's family.
  // Leave the default implicit so the pinned command retains its own fallback.
  const eligible = roleProfiles(config, NEUTRAL_ROLE).filter((entry) => entry.family !== family);
  const selected = profile === null ? eligible[0] : eligible.find((entry) => entry.id === profile);
  if (!selected) {
    if (profile !== null)
      throw new StarterRefusal(
        'profile_not_eligible',
        'the selected profile is not eligible for this review',
      );
    throw new StarterRefusal('reviewer_not_allowed', 'the review role has no independent profile');
  }
  return { role: NEUTRAL_ROLE, provider: selected.provider };
}

// Keep the role-only entry points for callers that inspect a base without launching.
export function reviewRole(config: unknown, author: Author): string {
  return routeReviewer(config, author).role;
}

export function neutralRole(config: unknown, author: Author, family: string): string {
  if (family !== authorFamily(config, author))
    throw new StarterRefusal('author_family_unknown', 'the family does not match the author');
  return neutralReviewer(config, family, null).role;
}

function selectReviewer(
  config: unknown,
  author: Author,
  path: StarterPath,
  profile: string | null,
) {
  if (path === 'route') {
    if (profile !== null)
      throw new StarterRefusal('invalid_option', '--profile requires the review path');
    return routeReviewer(config, author);
  }
  return neutralReviewer(config, authorFamily(config, author), profile);
}

export function chooseRole(config: unknown, author: Author, path: StarterPath): string {
  return selectReviewer(config, author, path, null).role;
}

// The stage of slots in the base's stage plan, from its last record. While slots are `observing`
// the review takes a slot and proceeds without one when none can be had; a stage that makes them
// binding needs a starter that binds, so this one refuses `required`. Any other stage, or no
// record, leaves slots out of the review.
export function slotStage(config: unknown): SlotStage {
  requireVersion(config);
  const records = isRecord(config) && isRecord(config.delivery) ? config.delivery.stages : null;
  const slots = Array.isArray(records)
    ? records.filter((record) => isRecord(record) && record.component === 'slots').at(-1)
    : undefined;
  if (!isRecord(slots)) return 'not_in_use';
  if (slots.stage === 'observing') return 'observing';
  if (slots.stage === 'required')
    throw new StarterRefusal(
      'slots_required_unsupported',
      'this starter takes slots only while they are observing',
    );
  return 'not_in_use';
}

/**
 * The path of the review, from the base alone: route while the last `review` record of the stage
 * plan is missing or not `observing` or `required`. With one in use it is the review path, which
 * needs configuration version 5 (`review_unconfigured`) and a pin after `pin-7`
 * (`pin_without_review`): a base that names the review path never falls back to route.
 */
/**
 * Whether a configuration version names the review settings: version 5 or later, the rule of the
 * product's `fromVersion5`, within the supported project versions.
 */
export function reviewConfigured(schemaVersion: unknown): boolean {
  return supportedVersion(schemaVersion) && schemaVersion >= 5;
}

function requireVersion(config: unknown): void {
  if (!isRecord(config) || !supportedVersion(config.schemaVersion))
    throw new StarterRefusal('review_unconfigured', 'unsupported project configuration version');
}

export function choosePath(config: unknown, pin: Pin): Decision {
  requireVersion(config);
  const records = isRecord(config) && isRecord(config.delivery) ? config.delivery.stages : null;
  const review = Array.isArray(records)
    ? records.filter((record) => isRecord(record) && record.component === 'review').at(-1)
    : undefined;
  const reviewStage = isRecord(review) && typeof review.stage === 'string' ? review.stage : null;
  const schemaVersion = isRecord(config) ? config.schemaVersion : undefined;
  const inputs = { reviewStage, schemaVersion, pin: pin.tag ?? pin.commit };
  if (reviewStage === null || !REVIEW_IN_USE.includes(reviewStage))
    return { path: 'route', ...inputs };
  if (!reviewConfigured(schemaVersion))
    throw new StarterRefusal(
      'review_unconfigured',
      'the stage plan at the base names the review path; its configuration is older than version 5',
    );
  if (pin.tag !== undefined && Number(pin.tag.slice('pin-'.length)) <= LAST_ROUTE_ONLY_PIN)
    throw new StarterRefusal('pin_without_review', `the tool of ${pin.tag} has no review path`);
  return { path: 'review', ...inputs };
}

/** The one family of the author's provider among the base's models; none or several refuse. */
export function authorFamily(config: unknown, author: Author): string {
  const { provider, family } = AUTHORS[author];
  const models = isRecord(config) && Array.isArray(config.models) ? config.models : [];
  const families = new Set(
    models
      .filter((model) => isRecord(model) && model.provider === provider)
      .map((model) => (model as Record<string, unknown>).family),
  );
  if (families.size !== 1 || !families.has(family))
    throw new StarterRefusal(
      'author_family_unknown',
      `the base must name only the declared family for ${provider}`,
    );
  return family;
}

/**
 * Whether the review command's exit is a failure of the review path: on the review path every exit
 * but 0 and 1 (the review's answers), with `--check` every exit but 0; never on route.
 */
export function reviewPathFailure(
  path: StarterPath,
  check: boolean,
  exit: number,
): 'review_path_failed' | null {
  return path === 'review' && exit !== 0 && (check || exit !== 1) ? 'review_path_failed' : null;
}

/** `owner/name` of a GitHub `origin` URL on github.com; any other host or form refuses. */
export function repositoryNameOf(url: string): string {
  const parts = ORIGIN_URL.exec(url.trim());
  if (parts === null || parts[1]!.toLowerCase() !== 'github.com')
    throw new StarterRefusal('origin_not_github', 'origin is no repository on github.com');
  return `${parts[2]}/${parts[3]}`;
}

function originName(git: string, repository: string): string {
  const url = gitText(git, repository, ['remote', 'get-url', 'origin']);
  if (url === null) throw new StarterRefusal('origin_not_github', 'the repository has no origin');
  return repositoryNameOf(url);
}

/** Whether `child` is `parent` or lies below it. */
export function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  // Only the parent folder itself leads out: a name that merely starts with two dots is inside.
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** The real path of an existing folder; a missing one refuses with `code`. */
export function realDirectory(path: string, code: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new StarterRefusal(code, 'the folder does not exist');
  }
}

/** Only a commit on the protected first-parent line can supply a judging tool.
 * A commit introduced through a side parent is not a prior main state. */
export function checkPinHistory(git: string, repository: string, base: string, pin: Pin): void {
  const commits = gitText(git, repository, [
    '--no-replace-objects',
    'rev-list',
    '--first-parent',
    base,
  ]);
  if (!commits?.split('\n').includes(pin.commit))
    throw new StarterRefusal(
      'pin_not_on_main',
      'the tool commit is outside the first-parent history of the base',
    );
}

// Windows only: the keeper's pinned runtime is part of the clone's install procedure and is not in
// Git, so a clone without it would fail every supervised job closed with `helper-runtime-missing`.
// Whether its files are the pinned ones is the supervisor's check at the first job.
function checkKeeperRuntime(tool: string, platform: NodeJS.Platform): void {
  if (platform !== 'win32') return;
  let present = false;
  try {
    present = statSync(join(tool, KEEPER_RUNTIME_PATH)).isFile();
  } catch {
    present = false;
  }
  if (!present)
    throw new StarterRefusal(
      'keeper_runtime_missing',
      'the tool checkout has no Windows keeper runtime; run node scripts/keeper-runtime.ts install there',
    );
}

/** Both launchers require a clean checkout at exactly the protected commit.
 * On Windows the keeper runtime must be installed as well. */
export function checkPinnedTool(
  git: string,
  tool: string,
  pin: Pin,
  platform: NodeJS.Platform,
): void {
  // Git's work tree is the tool folder itself: a configured work tree elsewhere would let status
  // look at other files.
  const top = gitText(git, tool, ['rev-parse', '--show-toplevel']);
  let same = false;
  try {
    same = top !== null && realpathSync.native(top) === realpathSync.native(tool);
  } catch {
    same = false;
  }
  if (!same)
    throw new StarterRefusal('tool_dirty', 'the tool checkout is not the work tree Git reads');
  // No file-system monitor answers for the files, and no index entry hides a change from status
  // (assume-unchanged, a lower-case tag, or skip-worktree, `S`).
  const status = gitText(git, tool, [
    '-c',
    'core.fsmonitor=false',
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
  ]);
  if (status === null || status !== '')
    throw new StarterRefusal('tool_dirty', 'the tool checkout has changes or untracked files');
  const entries = gitText(git, tool, ['ls-files', '-v', '-z']);
  if (
    entries === null ||
    entries
      .split('\0')
      .filter(Boolean)
      .some((entry) => entry[0] === 'S' || entry[0] !== entry[0]!.toUpperCase())
  )
    throw new StarterRefusal('tool_dirty', 'the tool checkout hides changes from status');
  if (resolveCommit(git, tool, 'HEAD') !== pin.commit)
    throw new StarterRefusal(
      'tool_head_not_pinned',
      'the tool checkout is not at the pinned commit',
    );
  checkKeeperRuntime(tool, platform);
}

/**
 * The review command reads its configuration at the tip of main, the starter at `--base`. The way of
 * billing follows the reviewer that this configuration selects, so on the review path both must be
 * the same commit: the starter decides nothing from a base that the command will not read. The tip
 * is the one the records repository knows; the caller fetches and names it.
 */
function checkBaseIsTip(git: string, repository: string, base: string): void {
  if (resolveCommit(git, repository, MAIN_REF) !== base)
    throw new StarterRefusal(
      'base_not_current',
      'on the review path the base must be the tip of main; fetch and give the current base',
    );
}

/**
 * How the review is billed. The owner's rule for Temrax's own reviews: a Google reviewer runs over
 * the subscription and never starts on the API, where it would be billed whenever credit is there.
 * Every other reviewer starts on the API as before. The caller of the starter cannot choose.
 */
export function reviewerRoute(provider: Provider): 'api-first' | 'subscription-only' {
  return provider === 'google' ? 'subscription-only' : 'api-first';
}

/**
 * The environment of a review that gets a temporary folder of its own: the three names a client
 * reads for it, in any spelling, name `folder`. A Google reviewer's client can read below the folder
 * these names give it, and the user's own temporary folder holds the work of other programs.
 */
export function reviewEnvironment(
  environment: NodeJS.ProcessEnv,
  folder: string,
): NodeJS.ProcessEnv {
  const kept = Object.entries(environment).filter(
    ([name]) => !/^(?:TEMP|TMP|TMPDIR)$/iu.test(name),
  );
  return { ...Object.fromEntries(kept), TEMP: folder, TMP: folder, TMPDIR: folder };
}

/** A new folder below the temporary folder of this process, or `not_created` when it refuses one. */
function ownTemporaryFolder(): { readonly path: string } | 'not_created' {
  try {
    return { path: mkdtempSync(join(tmpdir(), 'temrax-review-')) };
  } catch {
    return 'not_created';
  }
}

/** Removes the review's own folder. A folder that a program still holds stays and is named. */
export function removedFolder(folder: string): 'removed' | { readonly left: string } {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    return 'removed';
  } catch {
    return { left: folder };
  }
}

function checkClient(
  input: StarterInput,
  provider: Provider,
  host: { readonly platform: NodeJS.Platform; readonly repository: string; readonly tool: string },
): void {
  if (provider === 'anthropic' && input.claude === null)
    throw new StarterRefusal('invalid_option', 'an Anthropic reviewer requires --claude');
  if (input.claude !== null && provider !== 'anthropic')
    throw new StarterRefusal('invalid_option', '--claude requires an Anthropic reviewer');
  if (input.codex === null) return;
  if (provider !== 'openai' || host.platform !== 'win32')
    throw new StarterRefusal('invalid_option', '--codex requires an OpenAI reviewer on Windows');
  if (!existsSync(input.codex.executable))
    throw new StarterRefusal('codex_missing', 'the Codex CLI is not at the given place');
  const codexHome = realDirectory(input.codex.home, 'codex_home_missing');
  if (
    [host.repository, host.tool].some(
      (checkout) => inside(checkout, codexHome) || inside(codexHome, checkout),
    )
  )
    throw new StarterRefusal(
      'codex_home_inside_checkout',
      'the Codex home must lie outside both checkouts',
    );
}

// Check both the trusted input and the resolved client before taking a slot.
export function prepare(
  input: StarterInput,
  self: Buffer,
  platform: NodeJS.Platform = process.platform,
): Prepared {
  const { git, base, candidate } = input;
  if (!existsSync(git))
    throw new StarterRefusal('git_unavailable', 'Git is not at the given place');
  const repository = realDirectory(input.repository, 'repository_missing');
  const tool = realDirectory(input.tool, 'tool_missing');
  if (inside(repository, tool) || inside(tool, repository))
    throw new StarterRefusal(
      'tool_inside_repository',
      'the tool checkout must be a separate folder',
    );
  if (existsSync(input.out))
    throw new StarterRefusal('out_exists', 'the output folder must be new');
  const outParent = realDirectory(dirname(input.out), 'out_parent_missing');
  if (inside(repository, outParent) || inside(tool, outParent))
    throw new StarterRefusal(
      'out_inside_checkout',
      'the output folder must lie outside both checkouts',
    );
  if (!existsSync(input.promptFile)) throw new StarterRefusal('prompt_missing', 'no prompt file');

  // The base is a commit of main; the candidate builds on it.
  if (
    resolveCommit(git, repository, base) !== base ||
    resolveCommit(git, repository, candidate) !== candidate
  )
    throw new StarterRefusal(
      'commit_unknown',
      'base and candidate must be commits of the repository',
    );
  if (!isAncestor(git, repository, base, MAIN_REF))
    throw new StarterRefusal('base_not_on_main', 'the base must be a commit of main');
  if (!isAncestor(git, repository, base, candidate))
    throw new StarterRefusal('candidate_not_descendant', 'the candidate must contain the base');

  // The starter that runs is the starter of the base.
  if (!self.equals(blobAtBase(git, repository, base, STARTER_PATH)))
    throw new StarterRefusal(
      'starter_not_from_base',
      'this starter differs from its copy at the base',
    );

  const pin = parsePin(jsonAtBase(git, repository, base, PIN_PATH));
  const config = jsonAtBase(git, repository, base, CONFIG_PATH);
  checkRouterInUse(config);
  const slots = slotStage(config);
  const decision = choosePath(config, pin);

  // The review path's own inputs: the platform's pull request, the GitHub CLI that reads it, the
  // repository's name at `origin`, and the author set bound to the candidate. The role follows the
  // path: the author's on route, `review` on the review path.
  let review: {
    readonly pullRequest: string;
    readonly name: string;
    readonly authors: Authors;
  } | null = null;
  if (decision.path === 'review') {
    if (input.pullRequest === null || input.authorModel === null)
      throw new StarterRefusal(
        'review_input_missing',
        'the review path needs --pull-request and --author-model',
      );
    if (!existsSync(input.gh))
      throw new StarterRefusal('gh_missing', 'the GitHub CLI is not at the given place');
    const name = originName(git, repository);
    const { family } = AUTHORS[input.author];
    review = {
      pullRequest: input.pullRequest,
      name,
      authors: {
        candidate,
        entries: [{ kind: 'author', family, model: input.authorModel }],
      },
    };
  }
  const { role, provider } = selectReviewer(config, input.author, decision.path, input.profile);
  if (decision.path === 'review') checkBaseIsTip(git, repository, base);
  checkClient(input, provider, { platform, repository, tool });

  checkPinHistory(git, repository, base, pin);
  checkPinnedTool(git, tool, pin, platform);

  const cli = join(tool, 'packages', 'cli', 'src', 'main.ts');
  const caller = [
    '--route',
    reviewerRoute(provider),
    '--caller-provider',
    AUTHORS[input.author].provider,
  ];
  const ownTemporaryFolder = provider === 'google';
  const clients = [
    ...(input.claude === null ? [] : ['--claude', input.claude]),
    // Registered as the OpenAI provider's subscription adapter: the job starts on the API and
    // reaches it only through the router's billing rule (exhausted credit, a spending limit or an
    // unavailable API), after its read-profile probe passed.
    ...(input.codex === null
      ? []
      : [
          '--codex',
          input.codex.executable,
          '--codex-home',
          input.codex.home,
          '--launcher',
          'native',
        ]),
  ];
  if (review !== null) {
    const target = [
      '--vcs',
      'github',
      '--gh',
      input.gh,
      '--repository',
      repository,
      '--repository-name',
      review.name,
      '--pull-request',
      review.pullRequest,
      '--role',
      role,
      '--git',
      git,
      '--authors',
      join(input.out, 'authors.json'),
      ...(input.profile === null ? [] : ['--profile', input.profile]),
    ];
    const argv = [
      cli,
      'review',
      'run',
      ...target,
      '--prompt-file',
      input.promptFile,
      '--result',
      join(input.out, 'result.json'),
      '--answer',
      join(input.out, 'answer.md'),
      ...caller,
      ...clients,
    ];
    const checkArgv = [cli, 'review', 'status', ...target];
    return {
      pin,
      role,
      slots,
      decision,
      argv,
      checkArgv,
      authors: review.authors,
      ownTemporaryFolder,
    };
  }
  const argv = [
    cli,
    'route',
    '--repository',
    repository,
    '--base',
    base,
    '--candidate',
    candidate,
    '--role',
    role,
    '--prompt-file',
    input.promptFile,
    '--result',
    join(input.out, 'result.json'),
    '--answer',
    join(input.out, 'answer.md'),
    '--probe-record',
    join(input.out, 'probe-record.json'),
    ...caller,
    '--git',
    git,
    ...clients,
  ];
  return { pin, role, slots, decision, argv, checkArgv: null, authors: null, ownTemporaryFolder };
}

// The slot code of the pinned clone: the slots package, the configuration loader the router uses,
// and the CLI's state folder. Loaded from the clone only after its checks passed, never from this
// checkout or the pull request.
export interface SlotCode {
  readonly loadConfig: typeof loadConfig;
  readonly executionSettings: typeof executionSettings;
  readonly openSlots: typeof openSlots;
  readonly placesOf: typeof placesOf;
  readonly createPrivateFolder: typeof createPrivateFolder;
}

export async function loadSlotCode(tool: string): Promise<SlotCode> {
  const load = (...path: string[]) => import(pathToFileURL(join(tool, 'packages', ...path)).href);
  const [slots, config, execution, places] = await Promise.all([
    load('slots', 'src', 'index.ts'),
    load('core', 'src', 'config.ts'),
    load('core', 'src', 'execution.ts'),
    load('cli', 'src', 'places.ts'),
  ]);
  const code = {
    loadConfig: config.loadConfig,
    executionSettings: execution.executionSettings,
    openSlots: slots.openSlots,
    placesOf: places.placesOf,
    createPrivateFolder: places.createPrivateFolder,
  };
  if (Object.values(code).some((value) => typeof value !== 'function'))
    throw new Error('slot code incomplete');
  return code;
}

// Why a review runs without a slot while slots are observing.
export type SlotSkip =
  | 'slot_code_unavailable'
  | 'config_unreadable'
  | 'state_unavailable'
  | 'stuck_hold'
  | 'slot_refused';

export type SlotRecord =
  | { readonly stage: 'not_in_use' }
  | {
      readonly stage: 'observing';
      readonly outcome: 'held';
      readonly stateDir: string;
      readonly acquisition: string;
      readonly slots: readonly number[];
      readonly queued: boolean;
      readonly waitedMs: number;
      readonly release: 'released' | 'refused' | null;
      readonly releaseCode: string | null;
    }
  | {
      readonly stage: 'observing';
      readonly outcome: 'none';
      readonly stateDir: string | null;
      readonly reason: SlotSkip;
      readonly code: string | null;
      readonly kept: readonly string[];
      readonly queued: boolean;
      readonly waitedMs: number | null;
    };

export interface SlotTaken {
  readonly record: SlotRecord;
  readonly hold: Hold | null;
}

// The refusal code an error of the slot code carries, if it carries one.
function codeOf(error: unknown): string | null {
  const code = isRecord(error) ? error.code : undefined;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? code : null;
}

// Waits in arrival order for one load slot of the review. Every failure becomes a record of why
// the review runs without a slot; nothing here throws, so the review always runs. The settings
// come from the configuration at the base, read by the pinned clone's loader.
export async function takeSlot(
  input: StarterInput,
  home: string,
  options: {
    readonly load?: (tool: string) => Promise<SlotCode>;
    readonly queued?: () => void;
  } = {},
): Promise<SlotTaken> {
  let stateDir: string | null = null;
  let queued = false;
  let started: number | null = null;
  const skip = (reason: SlotSkip, code: string | null = null, kept: string[] = []) => ({
    record: {
      stage: 'observing' as const,
      outcome: 'none' as const,
      stateDir,
      reason,
      code,
      kept,
      queued,
      waitedMs: started === null ? null : Date.now() - started,
    },
    hold: null,
  });
  let code: SlotCode;
  try {
    code = await (options.load ?? loadSlotCode)(input.tool);
  } catch {
    return skip('slot_code_unavailable');
  }
  let settings: ReturnType<SlotCode['executionSettings']>;
  try {
    settings = code.executionSettings(
      await code.loadConfig({
        source: {
          kind: 'base',
          repository: input.repository,
          commit: input.base,
          gitExecutable: input.git,
        },
      }),
    );
  } catch (error) {
    return skip('config_unreadable', codeOf(error));
  }
  stateDir = settings.slots.stateDir;
  let slots: ReturnType<SlotCode['openSlots']>;
  try {
    const stateRoot = code.placesOf(home).state;
    code.createPrivateFolder(stateRoot, process.platform, process.env);
    slots = code.openSlots({ stateRoot, settings });
  } catch (error) {
    return skip('state_unavailable', codeOf(error));
  }
  try {
    // A hold no path can end would keep the review waiting until the deadline for nothing.
    const kept = (await slots.reap()).kept
      .filter((entry) => entry.reason !== 'holder_living')
      .map((entry) => entry.reason);
    if (kept.length > 0) return skip('stuck_hold', null, kept);
    started = Date.now();
    const hold = await slots.acquire(
      { request: 'load' },
      {
        label: SLOT_LABEL,
        queued: () => {
          queued = true;
          options.queued?.();
        },
      },
    );
    return {
      record: {
        stage: 'observing',
        outcome: 'held',
        stateDir,
        acquisition: hold.acquisition,
        slots: hold.slots,
        queued,
        waitedMs: Date.now() - started,
        release: null,
        releaseCode: null,
      },
      hold,
    };
  } catch (error) {
    return skip('slot_refused', codeOf(error));
  }
}

// Frees the review's slot; a refused release stays in the record, and the next starter's reap
// frees the hold once this process ended.
async function releaseSlot(taken: SlotTaken): Promise<SlotRecord> {
  if (taken.hold === null || taken.record.stage !== 'observing' || taken.record.outcome !== 'held')
    return taken.record;
  try {
    await taken.hold.release();
    return { ...taken.record, release: 'released' };
  } catch (error) {
    return { ...taken.record, release: 'refused', releaseCode: codeOf(error) };
  }
}

// --- The observation trigger (REQ-OBS-016, REQ-OBS-019; claim 7) ---------------------------------
// The starter and the launcher start the collection after their own result, detached, and never
// wait for it: their exit, output line and records are the same with a healthy, an absent or a
// broken observer. Nothing starts and nothing is written when the host names no observation root.
// The launcher imports this part, so both tools share one trigger.

/** The fixed first line of a posted measurement line; a comment that holds it is never posted again. */
export const MEASUREMENT_MARKER = '<!-- temrax-measurement-line v1 -->';

/** What the host names for one observation namespace, read from its variables only. */
export interface ObservationHost {
  readonly namespace: string;
  /** `TEMRAX_OBS_<NAMESPACE>_`. */
  readonly prefix: string;
  /** The observation root the host names, or `null`: then nothing starts. */
  readonly root: string | null;
}

const OBS_GIT =
  process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';

// One protected snapshot supplies both the namespace and the switch.
function observationSource(repository: string) {
  try {
    const commit = resolveCommit(OBS_GIT, repository, MAIN_REF);
    if (!commit || !OBJECT_ID.test(commit)) return null;
    const entry = gitText(OBS_GIT, repository, ['ls-tree', commit, '--', CONFIG_PATH]);
    if (!entry || !/^100644 blob [a-f0-9]{40}\ttemrax\.config\.json$/u.test(entry)) return null;
    const project = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      blobAtBase(OBS_GIT, repository, commit, CONFIG_PATH),
    );
    const config = parseExactJson(project);
    if (!isRecord(config)) return null;
    return { commit, project, config };
  } catch {
    return null;
  }
}

// The detached collector may run after a checkout changed or a launcher refused.
function verifiedTool(repository: string, tool: string, commit: string): boolean {
  try {
    const pin = parsePin(jsonAtBase(OBS_GIT, repository, commit, PIN_PATH));
    checkPinHistory(OBS_GIT, repository, commit, pin);
    checkPinnedTool(OBS_GIT, tool, pin, process.platform);
    return true;
  } catch {
    return false;
  }
}

const NAMESPACE = /^(?=.{1,32}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const observationPrefix = (namespace: string) =>
  `TEMRAX_OBS_${namespace.toUpperCase().replaceAll('-', '_')}_`;

/**
 * The observation namespace of the repository's own configuration (`observation.namespace`, default
 * `observation`) and what the host names for it. A configuration that cannot be read names no root.
 */
export function observationHost(
  repository: string,
  environment: Readonly<Record<string, string | undefined>>,
  source = observationSource(repository),
): ObservationHost {
  let namespace = 'observation';
  const observation = source?.config.observation;
  const named = isRecord(observation) ? observation.namespace : undefined;
  const readable =
    source !== null &&
    (named === undefined || (typeof named === 'string' && NAMESPACE.test(named)));
  if (readable && typeof named === 'string') namespace = named;
  const prefix = observationPrefix(namespace);
  const root = environment[`${prefix}ROOT`];
  return {
    namespace,
    prefix,
    root: readable && typeof root === 'string' && isAbsolute(root) ? root : null,
  };
}

// The launcher returns its exit synchronously. Use the same project resolver as loadConfig,
// from the tool checkout, before writing the submission mark or posting for a prior submission.
function lineEnabled(
  tool: string,
  project: string,
  environment: TriggerSeams['environment'],
): boolean {
  try {
    const load = createRequire(import.meta.url);
    const core = resolve(tool, 'packages', 'core', 'src');
    const configCode = load(join(core, 'config.ts')) as { resolveConfig: typeof resolveConfig };
    const config = configCode.resolveConfig({ project });
    const observation = load(join(core, 'observation.ts')) as {
      measurementLineEnabled?: typeof measurementLineEnabled;
    };
    if (observation.measurementLineEnabled !== undefined)
      return observation.measurementLineEnabled(config, { environment }) === true;

    // Only projects that predate the project switch can opt in through the host on an older pin.
    const version = config.schemaVersion;
    if (!Number.isInteger(version) || version < 1 || version >= 7) return false;
    const namespace = 'observation' in config ? config.observation.namespace : 'observation';
    return environment[`${observationPrefix(namespace)}MEASUREMENT_LINE`] === 'on';
  } catch {
    // A failed read or decision withholds permission without stopping collection.
    return false;
  }
}

// The names of the regular files of a folder below the root, never through a link; `null` when the
// folder cannot be read, `[]` when it does not exist.
function plainFiles(folder: string): readonly string[] | null {
  try {
    if (!statSync(folder).isDirectory()) return null;
    if (realpathSync.native(folder) !== resolve(folder)) return null;
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}

const REPORT_NAME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d*)Z\.json$/u;
const INBOX_NAME = /^\d{16}-\d{1,10}-\d{6,}-[0-9a-f]{16}\.json$/u;

/** The staleness line before this collection: the stream's newest report and its pending inbox. */
export function stalenessLine(host: ObservationHost & { readonly root: string }): string {
  const stream = join(host.root, '.temrax', host.namespace, 'operational');
  let last: string | null = null;
  for (const name of plainFiles(join(stream, 'reports')) ?? []) {
    const match = REPORT_NAME.exec(name);
    if (match === null) continue;
    const at = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
    const date = new Date(at);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== at.slice(0, 19))
      continue;
    if (last === null || at > last) last = at;
  }
  const inbox = plainFiles(join(stream, 'inbox'));
  const pending =
    inbox === null ? 'unknown' : String(inbox.filter((name) => INBOX_NAME.test(name)).length);
  return `observation: last collection ${last ?? 'none'}; inbox pending ${pending}; collection started`;
}

/** How the trigger reaches the system; the tests replace it. */
export interface TriggerSeams {
  verifiedTool: typeof verifiedTool;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Starts the detached collection; it never waits for it. */
  start(argv: readonly string[], cwd: string): void;
  /** One line on standard error; standard output stays the tool's one line. */
  warn(text: string): void;
}

export const hostTriggerSeams: TriggerSeams = {
  verifiedTool,
  environment: process.env,
  start(argv, cwd) {
    const child = spawn(process.execPath, argv, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  },
  warn(text) {
    // A closed reader of standard error raises its error later, as an event: it is caught here
    // and dropped, so the tool's exit never depends on it.
    if (process.stderr.listenerCount('error') === 0) process.stderr.on('error', () => {});
    process.stderr.write(`${text}\n`, () => {});
  },
};

/**
 * After a tool's own result: starts the collection detached when the host names an observation
 * root, with the pinned tool's `observe`, and returns the result unchanged whatever happens here.
 */
export function afterResult<T>(
  result: T,
  input: { readonly repository: string; readonly tool: string },
  seams: TriggerSeams = hostTriggerSeams,
): T {
  try {
    const host = observationHost(input.repository, seams.environment);
    if (host.root === null) return result;
    const root = host.root;
    seams.warn(stalenessLine({ ...host, root }));
    seams.start(
      [
        fileURLToPath(import.meta.url),
        '--collect',
        '--repository',
        input.repository,
        '--tool',
        input.tool,
      ],
      input.repository,
    );
  } catch {
    try {
      seams.warn('observation: collection not started');
    } catch {
      // Nothing of the observer may change the tool's result.
    }
  }
  return result;
}

/**
 * After the launcher's result: a pull request it enqueued (exit 0) while the line is enabled
 * is recorded as submitted from this host, so this host alone posts its line later; then the
 * trigger. Nothing here changes the result.
 */
export function afterSubmit(
  result: number,
  input: {
    readonly repository: string;
    readonly tool: string;
    readonly pullRequest: number;
    /**
     * Whether this run enqueued the pull request (the gate ran on the enqueue path): an exit 0 also
     * answers a pull request already queued or merged, which this host did not submit.
     */
    readonly enqueued: boolean;
  },
  seams: TriggerSeams = hostTriggerSeams,
): number {
  try {
    const source = observationSource(input.repository);
    const host = observationHost(input.repository, seams.environment, source);
    if (
      result === 0 &&
      input.enqueued &&
      host.root !== null &&
      source !== null &&
      seams.verifiedTool(input.repository, input.tool, source.commit) &&
      lineEnabled(input.tool, source.project, seams.environment)
    ) {
      const marks = marksFolder(input.repository, host.root, seams.environment);
      if (marks !== null) recordSubmitted(marks, input.pullRequest);
    }
  } catch {
    // The record is the observer's; the launcher's result stays its own.
  }
  return afterResult(result, input, seams);
}

// --- The collection and the measurement line (the detached part) --------------------------------

/** The identifiers a measurement line may hold, as the observer, the predicates and the pricing write them. */
export const LINE_IDENTIFIERS = Object.freeze({
  amountStates: ['known', 'partial', 'unknown'],
  methods: ['exact', 'interval', 'upper', 'none'],
  predicateReasons: [
    'merge_unknown',
    'verification_missing',
    'verification_order_unknown',
    'verification_not_green',
    'review_missing',
    'review_order_unknown',
    'review_not_approved',
    'pinned_approval_missing',
  ],
  valuationGaps: [
    'model_not_in_catalog',
    'provider_mismatch',
    'missing_usage',
    'invalid_usage',
    'missing_rate',
    'invalid_amount',
  ],
  gapDimensions: ['usage', 'cost', 'time', 'attribution', 'source'],
  gapReasons: [
    'unknown_format_version',
    'invalid_record',
    'missing_usage',
    'missing_cost',
    'missing_price',
    'missing_time',
    'missing_source',
    'missing_cut',
  ],
} as const);

const anyOf = (values: readonly string[]) => `(?:${values.join('|')})`;

/** A posted body, checked before it is posted: the marker and one line of figures and states only. */
export function isMeasurementBody(text: string): boolean {
  const ids = LINE_IDENTIFIERS;
  const id = '[A-Za-z0-9][A-Za-z0-9._-]{0,63}';
  const valuationGap = anyOf(ids.valuationGaps);
  const gaps = `(?:none|${valuationGap} \\d+(?:, ${valuationGap} \\d+)*)`;
  const money =
    '(?:≤ \\d+\\.\\d{2} USD|\\d+\\.\\d{2,9} USD|\\d+\\.\\d{2}–\\d+\\.\\d{2} USD|unknown)';
  const amount = `${money} \\(${anyOf(ids.amountStates)}, ${anyOf(ids.methods)}, valued \\d+, gaps ${gaps}\\)`;
  const gapEvent = `${anyOf(ids.gapDimensions)}/${anyOf(ids.gapReasons)} \\d+`;
  const reason = anyOf(ids.predicateReasons);
  const line =
    `Observer: ${id} (?:checked|not_checked)(?: \\(${reason}(?:, ${reason})*\\))?` +
    ` · cost ${amount}` +
    ` · review (?:${amount}|unknown)` +
    ` · time (?:\\d+ s|unknown, open \\d+)` +
    ` · coverage (?:complete|incomplete)(?: \\(gap events ${gapEvent}(?:, ${gapEvent})*\\))?` +
    ` · report \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,9})?Z`;
  return new RegExp(`^${MEASUREMENT_MARKER}\\n${line}$`, 'u').test(text);
}

/** One delivery merged on the main line, with the pull request that merged it. */
export interface LandedDelivery {
  readonly delivery: string;
  readonly pullRequest: number;
  readonly mergedAt: string;
}

/** How the posting reaches the system; the tests replace it. */
export interface PostSeams {
  /** The folder of the marks, checked by `marksFolder`. */
  readonly marks: string;
  /** The deliveries merged on the main line, newest first. */
  landed(): readonly LandedDelivery[];
  /** The delivery's measurement line from the report, or `null` when the report holds none. */
  lineOf(delivery: string): string | null;
  /** The bodies of the pull request's comments; `null` when they cannot be read. */
  comments(pullRequest: number): readonly string[] | null;
  /** Posts one comment through the checked command; true when it was posted. */
  post(pullRequest: number, body: string): boolean;
}

export type PostOutcome =
  | 'posted'
  | 'marked'
  | 'already_posted'
  | 'found_on_platform'
  | 'not_in_report'
  | 'body_refused'
  | 'comments_unreadable'
  | 'post_failed';

/**
 * The launcher's record that this host submitted a pull request while the switch was on: only that
 * host ever posts its line, so two hosts never race for one comment. Created once; nothing of it
 * reaches the launcher's result.
 */
export function recordSubmitted(marks: string, pullRequest: number): void {
  mkdirSync(marks, { recursive: true });
  try {
    writeFileSync(join(marks, `${pullRequest}.submitted`), 'submitted\n', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/**
 * Posts the measurement line of each landed delivery this host submitted, once. The mark, a file
 * per pull request created exclusively, is written before the post: a mark means posted or tried,
 * so a failed post leaves a gap and never a second comment. A comment that already holds the marker
 * (a lost mark) is never posted again. A pull request this host did not submit is never posted to.
 */
export function postLandedLines(seams: PostSeams): ReadonlyMap<number, PostOutcome> {
  const outcomes = new Map<number, PostOutcome>();
  for (const landed of seams.landed()) {
    if (!existsSync(join(seams.marks, `${landed.pullRequest}.submitted`))) continue;
    const mark = join(seams.marks, `${landed.pullRequest}.mark`);
    if (existsSync(mark)) {
      outcomes.set(landed.pullRequest, 'already_posted');
      continue;
    }
    const line = seams.lineOf(landed.delivery);
    if (line === null) {
      outcomes.set(landed.pullRequest, 'not_in_report');
      continue;
    }
    const body = `${MEASUREMENT_MARKER}\n${line}`;
    if (!isMeasurementBody(body)) {
      outcomes.set(landed.pullRequest, 'body_refused');
      continue;
    }
    // The mark first: from here on this pull request is never posted to again by this host.
    try {
      writeFileSync(mark, 'tried\n', { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      outcomes.set(landed.pullRequest, 'already_posted');
      continue;
    }
    const comments = seams.comments(landed.pullRequest);
    if (comments === null) {
      writeFileSync(mark, 'gap: comments_unreadable\n');
      outcomes.set(landed.pullRequest, 'comments_unreadable');
      continue;
    }
    if (comments.some((comment) => comment.includes(MEASUREMENT_MARKER))) {
      writeFileSync(mark, 'found on the platform\n');
      outcomes.set(landed.pullRequest, 'found_on_platform');
      continue;
    }
    const posted = seams.post(landed.pullRequest, body);
    writeFileSync(mark, posted ? 'posted\n' : 'gap: post_failed\n');
    outcomes.set(landed.pullRequest, posted ? 'posted' : 'post_failed');
  }
  return outcomes;
}

// The folder of this host's marks for one repository: tool state, never in the observation store.
// On Windows the local application data folder the host names; without it there are no marks, so
// nothing is posted. The folder is refused when it lies inside the observation root or the
// repository, or when its real place is not where it is named (a link on the way).
export function marksFolder(
  repository: string,
  root: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const local = environment['LOCALAPPDATA'];
  const state = environment.XDG_STATE_HOME;
  const base =
    platform === 'win32'
      ? local !== undefined && isAbsolute(local)
        ? join(local, 'Temrax')
        : null
      : state !== undefined && isAbsolute(state)
        ? join(state, 'temrax')
        : join(homedir(), '.local', 'state', 'temrax');
  if (base === null) return null;
  const key = createHash('sha256').update(realpathSync.native(repository)).digest('hex');
  const folder = resolve(base, 'measurement-line', key.slice(0, 32));
  for (const outer of [root, repository]) {
    // Inside unless the way from the outer folder starts with a `..` segment: a child named
    // `..state` is inside.
    const inside = relative(resolve(outer), folder);
    const leaves = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
    if (!leaves) return null;
  }
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (realpathSync.native(folder) !== folder) return null;
  } catch {
    return null;
  }
  return folder;
}

/**
 * The report `observe` names, read only at its own form of name (`.temrax/<namespace>/operational/
 * reports/<UTC time>.json`), as a regular file whose real place is where it is named: no traversal,
 * no link. `null` for anything else.
 */
export function reportFile(root: string, namespace: string, named: unknown): string | null {
  const form = new RegExp(
    `^\\.temrax/${namespace}/operational/reports/\\d{8}T\\d{6,15}Z\\.json$`,
    'u',
  );
  if (typeof named !== 'string' || !form.test(named)) return null;
  const path = resolve(root, ...named.split('/'));
  try {
    if (!lstatSync(path).isFile() || realpathSync.native(path) !== path) return null;
  } catch {
    return null;
  }
  return path;
}

const MERGE_LINE = /^([0-9-]+T[0-9:]+(?:Z|[+-]\d{2}:\d{2}))\t(\S+) .* \(#([1-9][0-9]{0,8})\)$/u;

// Keep the first word of a merge subject as the package id, even on tools that
// default to the pull request number. Older tools may lack the option entirely.
async function deliveryOptions(tool: string): Promise<string[]> {
  const file = join(tool, 'packages', 'cli', 'src', 'observe.ts');
  if (!existsSync(file)) return [];
  const { SOURCE_OPTIONS, OBSERVE_OPTIONS } = await import(pathToFileURL(file).href);
  const options: unknown = SOURCE_OPTIONS ?? OBSERVE_OPTIONS;
  const name = '--delivery-pattern';
  // Match the option parser: inherited entries are unknown options.
  if (!isRecord(options) || !Object.hasOwn(options, name) || options[name] !== 'value') return [];
  return [name, '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'];
}

interface CollectionSeams {
  verifiedTool: typeof verifiedTool;
  readonly environment: TriggerSeams['environment'];
  run(
    command: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ): { readonly status: number | null; readonly stdout: string };
}

/**
 * The detached collection: runs the pinned tool's `observe` for the repository into the root the
 * host names, then, with the switch on, posts the landed deliveries' lines. Its outcome goes into
 * the marks folder only; nothing here reaches the tool that started it.
 */
export async function collect(
  args: readonly string[],
  { environment, run, verifiedTool: verify }: CollectionSeams = {
    environment: process.env,
    run: spawnSync,
    verifiedTool,
  },
): Promise<number> {
  const value = (name: string) => {
    const at = args.indexOf(name);
    return at < 0 ? undefined : args[at + 1];
  };
  const repository = value('--repository');
  const tool = value('--tool');
  if (repository === undefined || tool === undefined) return 3;
  const source = observationSource(repository);
  const host = observationHost(repository, environment, source);
  if (host.root === null || source === null || !verify(repository, tool, source.commit)) return 0;
  const observed = run(
    process.execPath,
    [
      join(tool, 'packages', 'cli', 'src', 'main.ts'),
      'observe',
      '--repository',
      repository,
      '--root',
      host.root,
      ...(await deliveryOptions(tool)),
    ],
    { cwd: repository, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  if (!lineEnabled(tool, source.project, environment)) return 0;
  const output = (observed.stdout ?? '').trim().split('\n').at(-1) ?? '';
  let named: unknown;
  try {
    named = JSON.parse(output).reportJson;
  } catch {
    return 0;
  }
  const reportPath = reportFile(host.root, host.namespace, named);
  if (reportPath === null) return 0;
  const observer = await import(
    pathToFileURL(join(tool, 'packages', 'observer', 'src', 'index.ts')).href
  );
  if (typeof observer.measurementLine !== 'function') return 0;
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const marks = marksFolder(repository, host.root, environment);
  if (marks === null) return 0;
  const git = run(
    'git',
    [
      '-C',
      repository,
      'log',
      '--first-parent',
      '--max-count=200',
      '--format=%cI%x09%s',
      'refs/remotes/origin/main',
      '--',
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  postLandedLines({
    marks,
    landed: () =>
      (git.stdout ?? '').split('\n').flatMap((text) => {
        const match = MERGE_LINE.exec(text);
        return match === null
          ? []
          : [
              {
                mergedAt: new Date(match[1]!).toISOString(),
                delivery: match[2]!,
                pullRequest: Number(match[3]),
              },
            ];
      }),
    lineOf: (delivery) => observer.measurementLine(report, delivery),
    comments(pullRequest) {
      const read = run('gh', ['pr', 'view', String(pullRequest), '--json', 'comments'], {
        cwd: repository,
        encoding: 'utf8',
        windowsHide: true,
      });
      try {
        return JSON.parse(read.stdout).comments.map((comment: { body: string }) => comment.body);
      } catch {
        return null;
      }
    },
    post(pullRequest, body) {
      const file = join(marks, `${pullRequest}.body`);
      writeFileSync(file, `${body}\n`);
      return (
        run(
          process.execPath,
          [
            join(tool, 'scripts', 'checked-gh.ts'),
            'pr',
            'comment',
            String(pullRequest),
            '--body-file',
            file,
          ],
          { cwd: repository, encoding: 'utf8', stdio: 'ignore', windowsHide: true },
        ).status === 0
      );
    },
  });
  return 0;
}

function line(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

// The value of a raw option, for the trigger only: the review reads its options exactly itself.
const optionOf = (args: readonly string[], name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};

/**
 * The starter: the review (or the check), then the observation trigger after its result; with
 * `--collect` the detached collection the trigger starts.
 */
export async function main(args: readonly string[]): Promise<number> {
  if (args[0] === '--collect') return collect(args.slice(1));
  const exit = await review(args);
  const repository = optionOf(args, '--repository');
  const tool = optionOf(args, '--tool');
  return repository === undefined || tool === undefined
    ? exit
    : afterResult(exit, { repository, tool });
}

async function review(args: readonly string[]): Promise<number> {
  let input: StarterInput;
  let prepared: Prepared;
  try {
    input = parseOptions(args);
    prepared = prepare(input, readFileSync(fileURLToPath(import.meta.url)));
  } catch (error) {
    if (!(error instanceof StarterRefusal)) throw error;
    line({ starter: 'refused', code: error.code, message: error.message });
    return 3;
  }
  mkdirSync(input.out);
  const { decision } = prepared;
  const authorsFile = join(input.out, 'authors.json');
  if (prepared.authors !== null)
    writeFileSync(authorsFile, `${JSON.stringify(prepared.authors, null, 2)}\n`, { flag: 'wx' });
  const record = {
    starter: STARTER_PATH,
    mode: input.check ? 'check' : 'review',
    path: decision.path,
    decision,
    pin: prepared.pin,
    base: input.base,
    candidate: input.candidate,
    author: input.author,
    role: prepared.role,
    pullRequest: input.pullRequest,
    authorModel: input.authorModel,
    authors: prepared.authors === null ? null : authorsFile,
    argv: [process.execPath, ...prepared.argv],
    ...(prepared.checkArgv === null
      ? {}
      : { checkArgv: [process.execPath, ...prepared.checkArgv] }),
    startedAt: new Date().toISOString(),
  };
  const write = (fields: Record<string, unknown>) =>
    writeFileSync(
      join(input.out, 'starter.json'),
      `${JSON.stringify({ ...record, ...fields }, null, 2)}\n`,
    );
  // The review path that fails says so with a code; it never falls back to route.
  const failure = (exit: number) => reviewPathFailure(decision.path, input.check, exit);
  const child = (argv: readonly string[], env: NodeJS.ProcessEnv = process.env) =>
    spawnSync(process.execPath, argv, { cwd: input.tool, env, stdio: 'inherit', windowsHide: true })
      .status ?? 4;
  const taken: SlotTaken =
    prepared.slots === 'observing'
      ? await takeSlot(input, homedir(), { queued: () => line({ starter: 'waiting_for_slot' }) })
      : { record: { stage: 'not_in_use' }, hold: null };
  if (input.check) {
    // A check takes and frees the slot as a review would, without a model call. On the review path
    // it reads the platform's pull request, the base configuration and the record store through
    // the pinned `temrax review status`, which runs no job.
    let exit = 0;
    try {
      if (prepared.checkArgv !== null) exit = child(prepared.checkArgv);
    } finally {
      const slot = await releaseSlot(taken);
      write({ slot, exit, failure: failure(exit) });
      if (failure(exit) !== null) line({ starter: 'review_path_failed', exit });
      line({
        starter: 'checked',
        path: decision.path,
        pin: prepared.pin,
        role: prepared.role,
        slot,
        exit,
      });
    }
    return exit;
  }
  const runStartedAt = new Date().toISOString();
  write({ slot: taken.record, runStartedAt });
  let exit = 4;
  // An empty folder of this review alone, removed with whatever the client left in it. A Google
  // review that cannot have one does not start: it would run in the folder all programs share.
  const folder = prepared.ownTemporaryFolder ? ownTemporaryFolder() : null;
  try {
    if (folder === null) exit = child(prepared.argv);
    else if (folder !== 'not_created')
      exit = child(prepared.argv, reviewEnvironment(process.env, folder.path));
  } finally {
    const slot = await releaseSlot(taken);
    write({
      slot,
      runStartedAt,
      endedAt: new Date().toISOString(),
      exit,
      failure: failure(exit),
      ...(folder === null
        ? {}
        : { temporaryFolder: folder === 'not_created' ? folder : removedFolder(folder.path) }),
    });
    if (folder === 'not_created') line({ starter: 'temporary_folder_not_created' });
    if (failure(exit) !== null) line({ starter: 'review_path_failed', exit });
  }
  return exit;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
