import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The pinned review starter: runs one cross-family review of Temrax's own pull requests through
// `temrax route` of the tool checkout at the pin. Pin record, stage plan and configuration come
// from the base commit, never from the candidate or a working tree; this file itself must equal
// its copy at the base, so a pull request cannot change the starter that reviews it.
//
//   node scripts/pinned-review.ts --author claude|codex --repository <dir> --base <commit>
//        --candidate <commit> --prompt-file <file> --out <new dir> --tool <dir>
//        [--git <file>] [--claude <file>] [--codex <file>] [--check]
//
// The starter builds its own argument list; nothing the caller supplies is passed through.

export const STARTER_PATH = 'scripts/pinned-review.ts';
export const PIN_PATH = 'temrax.pin.json';
export const CONFIG_PATH = 'temrax.config.json';
export const MAIN_REF = 'refs/remotes/origin/main';

const OPTIONS = {
  '--author': 'value',
  '--repository': 'value',
  '--base': 'value',
  '--candidate': 'value',
  '--prompt-file': 'value',
  '--out': 'value',
  '--tool': 'value',
  '--git': 'value',
  '--claude': 'value',
  '--codex': 'value',
  '--check': 'flag',
} as const;
type OptionName = keyof typeof OPTIONS;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const PIN_TAG = /^pin-[1-9][0-9]{0,5}$/u;

// Who wrote the change decides the reviewer: the other provider, over its API.
export const AUTHORS = {
  claude: { provider: 'anthropic', role: 'review-of-claude', reviewer: 'openai' },
  codex: { provider: 'openai', role: 'review-of-codex', reviewer: 'anthropic' },
} as const;
export type Author = keyof typeof AUTHORS;

// Stages in which the router is Temrax's review route.
const ROUTER_IN_USE = ['observing', 'required'];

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
  readonly git: string;
  readonly claude: string | null;
  // The Codex CLI and its home for the subscription fallback of the OpenAI reviewer, or none.
  readonly codex: { readonly executable: string; readonly home: string } | null;
  readonly check: boolean;
}

export interface Pin {
  readonly tag: string;
  readonly commit: string;
}

export interface Prepared {
  readonly pin: Pin;
  readonly role: string;
  readonly argv: readonly string[];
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
  if (author !== 'claude' && author !== 'codex')
    throw new StarterRefusal('invalid_option', 'option --author takes claude or codex');
  const commit = (name: OptionName): string => {
    const value = required(name);
    if (!OBJECT_ID.test(value))
      throw new StarterRefusal('invalid_option', `option ${name} takes a full commit id`);
    return value;
  };
  // The Claude CLI is the Anthropic reviewer's client; an OpenAI reviewer runs over the API only.
  const claude = text('--claude');
  if (author === 'codex' && claude === null)
    throw new StarterRefusal('invalid_option', 'a Codex author needs --claude for the reviewer');
  if (author === 'claude' && claude !== null)
    throw new StarterRefusal('invalid_option', 'a Claude author has an API reviewer; no --claude');
  // The Codex CLI is the OpenAI reviewer's subscription client: only for a Claude author, whose
  // reviewer runs over the API first, and only on the launcher it is qualified on here (native
  // Windows). For a Codex author it would review its own provider's work.
  const codex = text('--codex');
  if (codex !== null && author !== 'claude')
    throw new StarterRefusal(
      'invalid_option',
      'a Codex author has an Anthropic reviewer; no --codex',
    );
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
  return {
    author,
    repository: path('--repository'),
    base: commit('--base'),
    candidate: commit('--candidate'),
    promptFile: path('--prompt-file'),
    out: path('--out'),
    tool: path('--tool'),
    git,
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

function resolveCommit(git: string, directory: string, revision: string): string | null {
  return gitText(git, directory, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]);
}

function isAncestor(git: string, directory: string, older: string, newer: string): boolean {
  return runGit(git, directory, ['merge-base', '--is-ancestor', older, newer]).status === 0;
}

function blobAtBase(git: string, repository: string, base: string, path: string): Buffer {
  const result = runGit(git, repository, ['cat-file', 'blob', `${base}:${path}`]);
  if (result.status !== 0)
    throw new StarterRefusal('base_file_missing', `${path} is missing at the base`);
  return result.stdout;
}

function jsonAtBase(git: string, repository: string, base: string, path: string): unknown {
  try {
    return JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(blobAtBase(git, repository, base, path)),
    );
  } catch (error) {
    if (error instanceof StarterRefusal) throw error;
    throw new StarterRefusal('base_file_invalid', `${path} at the base is not valid JSON`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parsePin(value: unknown): Pin {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !== 'commit,schemaVersion,tag' ||
    value.schemaVersion !== 1 ||
    typeof value.tag !== 'string' ||
    !PIN_TAG.test(value.tag) ||
    typeof value.commit !== 'string' ||
    !OBJECT_ID.test(value.commit)
  )
    throw new StarterRefusal('pin_invalid', 'the pin record at the base has not the pin form');
  return { tag: value.tag, commit: value.commit };
}

// The role of the author and the stage of the router, from the base configuration. The full
// configuration check is the router's own loader; this only enforces the cross-family allow-list.
export function reviewRole(config: unknown, author: Author): string {
  const { role, reviewer } = AUTHORS[author];
  const records = isRecord(config) && isRecord(config.delivery) ? config.delivery.stages : null;
  const router = Array.isArray(records)
    ? records.filter((record) => isRecord(record) && record.component === 'router').at(-1)
    : undefined;
  if (!isRecord(router) || !ROUTER_IN_USE.includes(String(router.stage)))
    throw new StarterRefusal(
      'router_not_in_use',
      'the stage plan at the base does not use the router',
    );
  const assignments =
    isRecord(config) && isRecord(config.router) ? config.router.assignments : null;
  const assignment = Array.isArray(assignments)
    ? assignments.find((entry) => isRecord(entry) && entry.role === role)
    : undefined;
  const models = isRecord(config) && Array.isArray(config.models) ? config.models : [];
  if (
    !isRecord(assignment) ||
    !Array.isArray(assignment.profiles) ||
    assignment.profiles.length === 0
  )
    throw new StarterRefusal('reviewer_not_allowed', `the base configuration has no role ${role}`);
  for (const profile of assignment.profiles) {
    const model = models.find((entry) => isRecord(entry) && entry.id === profile);
    if (!isRecord(model) || model.provider !== reviewer)
      throw new StarterRefusal(
        'reviewer_not_allowed',
        `every profile of ${role} must be a ${reviewer} model`,
      );
  }
  return role;
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function realDirectory(path: string, code: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new StarterRefusal(code, 'the folder does not exist');
  }
}

// The tag's commit at `origin`: the peeled line of an annotated tag, else the tag's own line.
function remoteTagCommit(git: string, tool: string, tag: string): string | null {
  const listed = gitText(git, tool, ['ls-remote', '--tags', 'origin']);
  if (listed === null) throw new StarterRefusal('tag_unverified', 'origin could not be asked');
  const refs = new Map<string, string>();
  for (const line of listed.split('\n').filter(Boolean)) {
    const [id, ref] = line.split('\t');
    if (id !== undefined && ref !== undefined) refs.set(ref, id);
  }
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
}

// Every check before any model call. Returns the argument list of `temrax route`.
export function prepare(input: StarterInput, self: Buffer): Prepared {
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
  if (input.codex !== null) {
    if (!existsSync(input.codex.executable))
      throw new StarterRefusal('codex_missing', 'the Codex CLI is not at the given place');
    const codexHome = realDirectory(input.codex.home, 'codex_home_missing');
    if (
      [repository, tool].some(
        (checkout) => inside(checkout, codexHome) || inside(codexHome, checkout),
      )
    )
      throw new StarterRefusal(
        'codex_home_inside_checkout',
        'the Codex home must lie outside both checkouts',
      );
  }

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
  const role = reviewRole(jsonAtBase(git, repository, base, CONFIG_PATH), input.author);

  // The tool checkout is clean, at the pinned commit, and the tag peels to it here and at origin.
  const status = gitText(git, tool, ['status', '--porcelain=v1', '--untracked-files=all']);
  if (status === null || status !== '')
    throw new StarterRefusal('tool_dirty', 'the tool checkout has changes or untracked files');
  if (resolveCommit(git, tool, 'HEAD') !== pin.commit)
    throw new StarterRefusal(
      'tool_head_not_pinned',
      'the tool checkout is not at the pinned commit',
    );
  const local = resolveCommit(git, tool, `refs/tags/${pin.tag}`);
  if (local === null)
    throw new StarterRefusal('tag_missing_local', 'the pin tag is missing locally');
  if (local !== pin.commit)
    throw new StarterRefusal('tag_moved_local', 'the local pin tag names another commit');
  const remote = remoteTagCommit(git, tool, pin.tag);
  if (remote === null)
    throw new StarterRefusal('tag_missing_remote', 'the pin tag is missing at origin');
  if (remote !== pin.commit)
    throw new StarterRefusal('tag_moved_remote', 'the pin tag at origin names another commit');

  const argv = [
    join(tool, 'packages', 'cli', 'src', 'main.ts'),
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
    '--route',
    'api-first',
    '--caller-provider',
    AUTHORS[input.author].provider,
    '--git',
    git,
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
  return { pin, role, argv };
}

function line(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function main(args: readonly string[]): number {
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
  const record = {
    starter: STARTER_PATH,
    mode: input.check ? 'check' : 'review',
    pin: prepared.pin,
    base: input.base,
    candidate: input.candidate,
    author: input.author,
    role: prepared.role,
    argv: [process.execPath, ...prepared.argv],
    startedAt: new Date().toISOString(),
  };
  if (input.check) {
    writeFileSync(
      join(input.out, 'starter.json'),
      `${JSON.stringify({ ...record, exit: 0 }, null, 2)}\n`,
    );
    line({ starter: 'checked', pin: prepared.pin, role: prepared.role });
    return 0;
  }
  writeFileSync(join(input.out, 'starter.json'), `${JSON.stringify(record, null, 2)}\n`);
  const run = spawnSync(process.execPath, prepared.argv, {
    cwd: input.tool,
    stdio: 'inherit',
    windowsHide: true,
  });
  const exit = run.status ?? 4;
  writeFileSync(
    join(input.out, 'starter.json'),
    `${JSON.stringify({ ...record, endedAt: new Date().toISOString(), exit }, null, 2)}\n`,
  );
  return exit;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
