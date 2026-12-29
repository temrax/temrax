// Checked platform texts: the only way agents write to GitHub. The command has its own small
// interface; it never passes `gh` arguments through. Each verb takes a few options, every text is
// checked with gitleaks and the search list of the Git hooks, and only then does the command build
// the `gh` call itself.
//
//   node scripts/checked-gh.ts pr create --title <title> --body-file <file> [--base <branch>]
//                                        [--head <branch>] [--draft]
//   node scripts/checked-gh.ts pr edit <number> [--title <title>] [--body-file <file>]
//   node scripts/checked-gh.ts pr comment <number> --body-file <file>
//   node scripts/checked-gh.ts pr review <number> --approve|--comment|--request-changes
//                                        [--body-file <file>]
//   node scripts/checked-gh.ts pr ready <number>
//   node scripts/checked-gh.ts pr close <number>
//   node scripts/checked-gh.ts issue create --title <title> --body-file <file>
//   node scripts/checked-gh.ts issue comment <number> --body-file <file>
//   node scripts/checked-gh.ts pr update-branch <number>
//   node scripts/checked-gh.ts ci run
//   node scripts/checked-gh.ts ci rerun <run-id>
//   node scripts/checked-gh.ts pr submit <number> --expected-head <sha>
//   node scripts/checked-gh.ts pr dequeue <number> --expected-head <sha>
//
// If the same pull request reenters the queue between the final read and the removal, its new
// entry may need resubmission, but this command cannot merge it.
//
// Append --github-app-id <id> --github-app-key <absolute-file> for pr create --draft
// --head <branch>, pr ready or pr submit on github.com. Without them only gh is used.
//
// `pr merge` is refused: a direct merge passes neither the merge queue nor the gate. `pr submit`
// queues; once the stage plan at the tip of the base branch names the gate, it is refused as well
// and `scripts/pinned-gate.ts` is the entrance, which runs the pinned gate inside the same submit.
//
// There is no generic API write: an endpoint can publish content in forms the text check does not
// decode (base64 file content) or merge without the account check. Each write agents need is a
// verb of its own.
//
// The command checks raw arguments and file contents before sending anything to GitHub.
// The checked copy goes to `gh` by a short relative path. This keeps the bytes unchanged and
// the host path private. Every call targets the repository of the checkout's `origin` by
// name (`GH_REPO` and `GH_HOST` are refused). `gh` runs without a terminal on standard input, so it
// never prompts; its output is passed on line by line, and a line that hits the search list is
// withheld.
// Before a submit, the display name of the merging account on the host of the target repository
// (its login when the name is empty: a squash merge then writes the login as author name) is
// checked against the search list in memory; it is never printed or written.
//
// Exit codes: the exit code of `gh` when it ran; 1 a text hit the search list or gitleaks, nothing
// was posted; 2 refused or blocked (unknown verb or option, a missing or malformed value, a failing
// precondition such as missing gitleaks or an unreadable list).
import { supportedVersion } from './queue-gate/v5/json.ts';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { GitHubAppOptions } from '../packages/vcs-github/src/installation.ts';
import { checkText } from '../.githooks/lib/checks.ts';
import { requireGitleaks } from '../.githooks/lib/gitleaks.ts';
import { HookBlocked } from '../.githooks/lib/process.ts';
import { NamePrinter, formatFinding, printable } from '../.githooks/lib/report.ts';
import {
  loadSearchListFromGit,
  scanText,
  type Finding,
  type SearchList,
} from '../.githooks/lib/search-list.ts';

import { parseExactJson } from './pinned-review.ts';

const TAG = 'checked-gh';
const EXIT_FINDINGS = 1;
const EXIT_REFUSED = 2;
// Name start of the short-lived folder of checked copies; Git ignores it.
const COPY_FOLDER_PREFIX = '.checked-gh-';
// Variables that would move the target away from the checkout's `origin`.
const TARGET_VARIABLES = ['GH_REPO', 'GH_HOST'] as const;
const ORIGIN_URL =
  /^(?:https:\/\/|ssh:\/\/git@|git@)([A-Za-z0-9.-]+)[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

const NUMBER = /^[1-9][0-9]{0,9}$/;
// The verb that would merge directly; it is refused before anything else is read.
const DIRECT_MERGE = 'pr merge';
const COMMIT = /^[0-9a-f]{40}$/;
const REVIEW_MODES = ['--approve', '--comment', '--request-changes'] as const;

/** A request this command will not send; the reason names the verb or option, never a text. */
export class CommandRefused extends Error {
  override readonly name = 'CommandRefused';
}

/** Host and `owner/name` of the repository every call targets. */
export interface Target {
  readonly host: string;
  readonly repository: string;
}

/**
 * The target from the URL of `origin`. `gh` itself would choose among remotes (an `upstream`
 * first) or follow `GH_REPO` and `GH_HOST`; the command names the target explicitly instead and
 * refuses while either variable is set.
 */
export function targetOfOrigin(url: string, environment: NodeJS.ProcessEnv): Target {
  const variable = TARGET_VARIABLES.find((name) => environment[name]);
  if (variable) throw new CommandRefused(`refused while ${variable} is set`);
  const parts = ORIGIN_URL.exec(url.trim());
  if (!parts) throw new CommandRefused('the URL of origin is not a GitHub repository URL');
  const [, host = '', owner = '', name = ''] = parts;
  return { host: host.toLowerCase(), repository: `${owner}/${name}` };
}

/** The account `gh` is logged in with; only read before a merge. */
export interface MergingAccount {
  readonly name: string;
  readonly login: string;
}

export interface AppCredentials {
  readonly appId: number;
  readonly privateKeyPath: string;
}

export function appCredentials(id?: string, key?: string): AppCredentials | undefined {
  if (id === undefined && key === undefined) return undefined;
  if (
    !id ||
    !/^[1-9][0-9]*$/u.test(id) ||
    !Number.isSafeInteger(Number(id)) ||
    !key ||
    !path.isAbsolute(key) ||
    key.includes('\0')
  )
    throw new CommandRefused('a GitHub App needs a positive ID and an absolute key file');
  return { appId: Number(id), privateKeyPath: key };
}

type Transport = NonNullable<GitHubAppOptions['transport']>;
const API = 'https://api.github.com';
const READY =
  'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id isDraft } } }';

function appFailure(): CommandRefused {
  return new CommandRefused('GitHub App request failed or returned an invalid answer');
}

/** Keep installation headers inside one client. Only the adapter authenticates and checks
 * the viewer. REST requests to the same origin share the headers of that verified session. */
export async function appClient(
  target: Target,
  credentials: AppCredentials,
  transport: Transport = fetch,
) {
  const [owner = '', name = ''] = target.repository.split('/');
  if (
    target.host !== 'github.com' ||
    !/^[\w.-]{1,100}\/[\w.-]{1,100}$/u.test(target.repository) ||
    [owner, name].some((part) => part === '.' || part === '..')
  )
    throw new CommandRefused('invalid GitHub App target');
  let defaults: Headers | undefined;
  const { openInstallation } = await import('../packages/vcs-github/src/installation.ts');
  const session = await openInstallation(
    { ...target, owner, name, target: QUEUE_BRANCH },
    {
      ...credentials,
      transport(url, init) {
        if (url === API + '/graphql') defaults = new Headers(init.headers);
        return transport(url, init);
      },
    },
  ).catch(() => {
    throw appFailure();
  });
  const repository = '/repos/' + target.repository;
  async function rest(endpoint: string, body?: object) {
    try {
      if (!defaults) throw appFailure();
      const response = await transport(API + endpoint, {
        method: body ? 'POST' : 'GET',
        headers: defaults,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status !== (body ? 201 : 200) || !response.body) throw appFailure();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > GH_OUTPUT_BYTES) throw appFailure();
        chunks.push(chunk);
      }
      return checkedFileText(Buffer.concat(chunks));
    } catch {
      throw appFailure();
    }
  }
  async function graphql(query: string, variables: Record<string, string | number>) {
    const { document } = await session.graphql(query, variables).catch(() => {
      throw appFailure();
    });
    if (!document) throw appFailure();
    return document;
  }
  const runs = (head: string) => `?event=pull_request&head_sha=${head}&per_page=${PAGE}`;
  return {
    currentAccount: () =>
      session.currentAccount().catch(() => {
        throw appFailure();
      }),
    async draft(plan: PlannedCall, body: string) {
      const response = await rest(repository + '/pulls', {
        base: QUEUE_BRANCH,
        ...plan.draftFields,
        body,
        draft: true,
      });
      const pull = parsed(response, 'draft');
      const number = field(pull, 'number');
      if (!Number.isSafeInteger(number) || Number(number) < 1 || field(pull, 'draft') !== true)
        throw appFailure();
      return String(number);
    },
    async ready(id: string) {
      const result = await graphql(READY, { id });
      const pull = field(field(result.data, 'markPullRequestReadyForReview'), 'pullRequest');
      if (
        result.errors !== undefined ||
        field(pull, 'id') !== id ||
        field(pull, 'isDraft') !== false
      )
        throw appFailure();
      return id;
    },
    async readSubmitState(number: string) {
      return JSON.stringify(await graphql(SUBMIT_QUERY, { owner, name, number: Number(number) }));
    },
    async enqueue(id: string, head: string) {
      return JSON.stringify(await graphql(ENQUEUE_MUTATION, { id, head }));
    },
    readAdmissionRuns: (head: string) =>
      rest(
        repository +
          '/actions/workflows/' +
          path.posix.basename(CI_WORKFLOW) +
          '/runs' +
          runs(head),
      ),
    readRunJobs: (id: number) =>
      rest(repository + `/actions/runs/${id}/jobs?filter=latest&per_page=${PAGE}`),
    readActiveRules: () => rest(repository + `/rules/branches/${QUEUE_BRANCH}?per_page=${PAGE}`),
    readRepository: () => rest(repository),
    readPullRequestRuns: (head: string) => rest(repository + '/actions/runs' + runs(head)),
  };
}

export type AppClient = Awaited<ReturnType<typeof appClient>>;

// The personal command stays synchronous. Only the installation yields network reads.
// Feed failures back into the same checks and the launcher's cleanup and reporting blocks.
export type Steps<T> = Generator<Promise<string>, T, string>;
export function personalResult<T>(steps: Steps<T>): T {
  const result = steps.next();
  if (!result.done) throw new HookBlocked('unexpected installation request');
  return result.value;
}

export async function appResult(steps: Steps<number>): Promise<number> {
  let step = steps.next();
  while (!step.done) {
    let answer: string;
    try {
      answer = await step.value;
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(answer);
  }
  return step.value;
}

export interface GhSeams {
  readonly transport?: Transport;
  /** Runs `gh` with these arguments in the working folder and returns its exit code. */
  runGh(args: readonly string[]): number;
  /**
   * Runs `gh` with these arguments and answers its exit code and standard output, which is read,
   * not passed on. Queue requests inspect the answer before reporting success.
   */
  runGhForAnswer(args: readonly string[]): { readonly status: number; readonly stdout: string };
  /** The repository of the checkout's `origin`, which every call targets. */
  readTarget(): Target;
  /** The GraphQL answer on the pull request and its merge queue entry (SUBMIT_QUERY), raw. */
  readSubmitState(number: string, target: Target): string;
  /** The `pull_request` runs of the CI workflow for one head commit (REST), raw. */
  readAdmissionRuns(head: string, target: Target): string;
  /** The jobs of the latest attempt of one workflow run (REST), raw. */
  readRunJobs(runId: number, target: Target): string;
  /** The active rules of `main` (REST `rules/branches/main`), raw. */
  readActiveRules(target: Target): string;
  /** The repository itself (REST `repos/{repository}`), raw; read only for its numeric ID. */
  readRepository(target: Target): string;
  /** Every workflow run on `pull_request` for one head commit (REST `actions/runs`), raw. */
  readPullRequestRuns(head: string, target: Target): string;
  /** Waits; only `pr submit` waits, for its admission run. */
  sleep(milliseconds: number): void;
  now(): number;
  readMergingAccount(host: string): MergingAccount;
  say(line: string): void;
  /** Folder that `gh` runs in; the checked copies are written below it. */
  readonly workingFolder: string;
}

type OptionKind = 'text' | 'file' | 'flag' | 'commit';

interface OptionSpec {
  readonly kind: OptionKind;
  /** The `gh` option it becomes. */
  readonly ghOption: string;
}

type PositionalKind = 'number' | 'run ID';

interface VerbSpec {
  readonly positionals: readonly PositionalKind[];
  readonly options: Readonly<Record<string, OptionSpec>>;
  readonly required: readonly string[];
  /** Builds the `gh` arguments before the options. */
  readonly command: (positionals: readonly string[]) => string[];
  readonly fixed?: readonly string[];
  readonly validate?: (given: ReadonlyMap<string, string | true>) => void;
}

const text = (ghOption: string): OptionSpec => ({ kind: 'text', ghOption });
const file = (ghOption: string): OptionSpec => ({ kind: 'file', ghOption });
const flag = (ghOption: string): OptionSpec => ({ kind: 'flag', ghOption });

/** These operations take only a pull request number, with no comment or branch flags. */
function numberedPull(action: 'ready' | 'close' | 'update-branch'): [string, VerbSpec] {
  return [
    'pr ' + action,
    {
      positionals: ['number'],
      options: {},
      required: [],
      command: ([number]) => ['pr', action, number ?? ''],
    },
  ];
}

function queueVerb(action: 'submit' | 'dequeue'): [string, VerbSpec] {
  return [
    'pr ' + action,
    {
      positionals: ['number'],
      options: { '--expected-head': { kind: 'commit', ghOption: '--expected-head' } },
      required: ['--expected-head'],
      command: ([number]) => ['pr', action, number ?? ''],
    },
  ];
}

const VERBS: ReadonlyMap<string, VerbSpec> = new Map<string, VerbSpec>([
  [
    'pr create',
    {
      positionals: [],
      options: {
        '--title': text('--title'),
        '--body-file': file('--body-file'),
        '--base': text('--base'),
        '--head': text('--head'),
        '--draft': flag('--draft'),
      },
      required: ['--title', '--body-file'],
      command: () => ['pr', 'create'],
    },
  ],
  [
    'pr edit',
    {
      positionals: ['number'],
      options: { '--title': text('--title'), '--body-file': file('--body-file') },
      required: [],
      command: ([number]) => ['pr', 'edit', number ?? ''],
      validate: (given) => {
        if (given.size === 0) throw new CommandRefused('pr edit needs --title or --body-file');
      },
    },
  ],
  [
    'pr comment',
    {
      positionals: ['number'],
      options: { '--body-file': file('--body-file') },
      required: ['--body-file'],
      command: ([number]) => ['pr', 'comment', number ?? ''],
    },
  ],
  [
    'pr review',
    {
      positionals: ['number'],
      options: {
        '--approve': flag('--approve'),
        '--comment': flag('--comment'),
        '--request-changes': flag('--request-changes'),
        '--body-file': file('--body-file'),
      },
      required: [],
      command: ([number]) => ['pr', 'review', number ?? ''],
      validate: (given) => {
        const modes = REVIEW_MODES.filter((mode) => given.has(mode));
        if (modes.length !== 1) {
          throw new CommandRefused(
            'pr review needs one of --approve, --comment, --request-changes',
          );
        }
        if (modes[0] !== '--approve' && !given.has('--body-file')) {
          throw new CommandRefused(`pr review ${modes[0]} needs --body-file`);
        }
      },
    },
  ],
  numberedPull('ready'),
  numberedPull('close'),
  [
    'issue create',
    {
      positionals: [],
      options: { '--title': text('--title'), '--body-file': file('--body-file') },
      required: ['--title', '--body-file'],
      command: () => ['issue', 'create'],
    },
  ],
  [
    'issue comment',
    {
      positionals: ['number'],
      options: { '--body-file': file('--body-file') },
      required: ['--body-file'],
      command: ([number]) => ['issue', 'comment', number ?? ''],
    },
  ],
  queueVerb('submit'),
  queueVerb('dequeue'),
  numberedPull('update-branch'),
  [
    'ci rerun',
    {
      positionals: ['run ID'],
      options: {},
      required: [],
      command: () => [],
    },
  ],
  [
    'ci run',
    {
      positionals: [],
      options: {},
      required: [],
      command: () => ['workflow', 'run', 'ci.yml', '--ref=main'],
    },
  ],
]);

/** The call to send: `gh` arguments with placeholders for the checked files. */
export interface PlannedCall {
  readonly app?: AppCredentials;
  readonly verb: string;
  /** Every value given as text (title, branch, number …), checked before sending. */
  readonly texts: readonly string[];
  readonly files: readonly { readonly option: string; readonly path: string }[];
  readonly ghArgs: readonly string[];
  readonly draftFields: Readonly<Record<string, string>>;
  readonly submit: Submit | undefined;
  readonly dequeue?: Submit;
}

/** A pull request and the head expected for a queue operation. */
export interface Submit {
  readonly number: string;
  readonly expectedHead: string;
}

function isValidPositional(kind: PositionalKind, value: string): boolean {
  switch (kind) {
    case 'number':
      return NUMBER.test(value);
    case 'run ID':
      return /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value));
  }
}

function splitVerb(args: readonly string[]): { verb: string; rest: readonly string[] } {
  return { verb: `${args[0] ?? ''} ${args[1] ?? ''}`, rest: args.slice(2) };
}

function readOptions(
  verb: string,
  spec: VerbSpec,
  words: readonly string[],
): Map<string, string | true> {
  const given = new Map<string, string | true>();
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? '';
    const separator = word.startsWith('--') ? word.indexOf('=') : -1;
    const name = separator > 0 ? word.slice(0, separator) : word;
    const option =
      name === '--github-app-id' || name === '--github-app-key'
        ? text(name)
        : Object.hasOwn(spec.options, name)
          ? spec.options[name]
          : undefined;
    if (!option) {
      // The argument itself is not printed: it may be a text.
      throw new CommandRefused(`${verb}: option word ${index + 1} is not one of its options`);
    }
    if (given.has(name)) throw new CommandRefused(`${name} given twice`);
    if (option.kind === 'flag') {
      if (separator > 0) throw new CommandRefused(`${name} takes no value`);
      given.set(name, true);
      continue;
    }
    const value = separator > 0 ? word.slice(separator + 1) : words[(index += 1)];
    if (
      value === undefined ||
      value === '' ||
      (separator < 0 && /^--github-app-(?:id|key)(?:=|$)/u.test(value))
    )
      throw new CommandRefused(`${name} needs a value`);
    if (separator < 0 && (value === '--admin' || value === '--auto' || value === '--gh'))
      throw new CommandRefused('unexpected option instead of a value');
    if (option.kind === 'file' && value === '-') {
      throw new CommandRefused(`${name} from standard input is not checked`);
    }
    if (option.kind === 'commit' && !COMMIT.test(value)) {
      throw new CommandRefused(`${name} needs a full commit id`);
    }
    given.set(name, value);
  }
  return given;
}

/** Reads the arguments of this command into the call it will make; refuses everything else. */
export function planCall(args: readonly string[]): PlannedCall {
  const { verb, rest } = splitVerb(args);
  if (verb === DIRECT_MERGE)
    throw new CommandRefused(
      'pr merge is refused: a direct merge passes neither the merge queue nor the gate; use pr submit',
    );
  const spec = VERBS.get(verb);
  if (!spec) {
    throw new CommandRefused(`unknown verb; use one of: ${[...VERBS.keys()].join(', ')}`);
  }
  const positionals = rest.slice(0, spec.positionals.length);
  spec.positionals.forEach((kind, index) => {
    if (!isValidPositional(kind, positionals[index] ?? '')) {
      throw new CommandRefused(`${verb} needs a valid ${kind} in place ${index + 1}`);
    }
  });
  const given = readOptions(verb, spec, rest.slice(spec.positionals.length));
  for (const name of spec.required) {
    if (!given.has(name)) throw new CommandRefused(`${verb} needs ${name}`);
  }
  const app = appCredentials(
    given.get('--github-app-id') as string | undefined,
    given.get('--github-app-key') as string | undefined,
  );
  given.delete('--github-app-id');
  given.delete('--github-app-key');
  if (
    app &&
    verb !== 'pr ready' &&
    verb !== 'pr submit' &&
    !(verb === 'pr create' && given.has('--draft') && given.has('--head'))
  )
    throw new CommandRefused('app mode supports pr create --draft --head, pr ready and pr submit');
  spec.validate?.(given);
  const texts = [...positionals];
  const files: { option: string; path: string }[] = [];
  const draftFields: Record<string, string> = {};
  const ghArgs = spec.command(positionals);
  for (const [name, value] of given) {
    const option = spec.options[name];
    if (!option) continue;
    if (value === true) ghArgs.push(option.ghOption);
    else if (option.kind === 'file') files.push({ option: option.ghOption, path: value });
    else {
      if (app && option.kind === 'text') draftFields[name.slice(2)] = value;
      texts.push(value);
      ghArgs.push(`${option.ghOption}=${value}`);
    }
  }
  ghArgs.push(...(spec.fixed ?? []));
  const request = {
    number: positionals[0] ?? '',
    expectedHead: String(given.get('--expected-head')),
  };

  return {
    verb,
    ...(app ? { app } : {}),
    texts,
    files,
    ghArgs,
    draftFields,
    submit: verb === 'pr submit' ? request : undefined,
    ...(verb === 'pr dequeue' ? { dequeue: request } : {}),
  };
}

function readTextFile(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (error) {
    throw new CommandRefused(
      `text file unreadable (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
}

function mergingAuthorName(account: MergingAccount): string {
  return account.name.trim() === '' ? account.login : account.name;
}

function checkedFileText(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CommandRefused('body file must contain UTF-8 text');
  }
}

function reportFindings(
  findings: Finding[],
  searchList: SearchList,
  seams: GhSeams,
  merge: boolean,
): number {
  const names = new NamePrinter(searchList);
  for (const finding of findings) seams.say(formatFinding(finding, names));
  seams.say(`${findings.length} finding(s), nothing posted${merge ? ', merge refused' : ''}`);
  return EXIT_FINDINGS;
}

/**
 * Writes the checked bytes into a folder of this command below the working folder and passes them
 * to `gh` by a short relative path, never a host path.
 */
function sendCheckedCopies(
  plan: PlannedCall,
  target: Target,
  contents: readonly Buffer[],
  seams: GhSeams,
): number {
  const folder = mkdtempSync(path.join(seams.workingFolder, COPY_FOLDER_PREFIX));
  try {
    const args = targetedArgs(plan, target);
    plan.files.forEach((entry, index) => {
      const copy = path.join(folder, `text-${index}`);
      writeFileSync(copy, contents[index] ?? Buffer.alloc(0));
      args.push(`${entry.option}=${path.relative(seams.workingFolder, copy)}`);
    });
    return seams.runGh(args);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The `gh` arguments with the explicit target as `--repo`. */
export function targetedArgs(plan: PlannedCall, target: Target): string[] {
  const [first = '', second = '', ...rest] = plan.ghArgs;
  return [first, second, `--repo=${target.host}/${target.repository}`, ...rest];
}

/** Checks every text of the call and runs `gh` only when all are clean. */
export function runCheckedGh(
  args: readonly string[],
  searchList: SearchList,
  seams: GhSeams,
): number {
  const plan = planCall(args);
  if (plan.app) throw new CommandRefused('an installation needs the app client');
  return runPersonal(plan, searchList, seams);
}

function runPersonal(plan: PlannedCall, searchList: SearchList, seams: GhSeams): number {
  const target = seams.readTarget();
  const checked = checkInputs(plan, searchList, seams);
  return typeof checked === 'number'
    ? checked
    : personalResult(checkedSteps(checked, searchList, seams, target));
}

export async function checkedCommand(
  args: readonly string[],
  searchList: SearchList,
  seams: GhSeams,
): Promise<number> {
  const plan = planCall(args);
  if (!plan.app) return runPersonal(plan, searchList, seams);
  const target = seams.readTarget();
  const checked = checkInputs(plan, searchList, seams);
  if (typeof checked === 'number') return checked;
  const app = await appClient(target, plan.app, seams.transport);
  return appResult(checkedSteps(checked, searchList, seams, target, app));
}

function checkInputs(plan: PlannedCall, searchList: SearchList, seams: GhSeams) {
  const key = plan.app?.privateKeyPath;
  if (key && plan.files.some((file) => path.resolve(file.path) === path.resolve(key)))
    throw new CommandRefused('a signing file cannot supply public text');
  const contents = plan.files.map((file) => readTextFile(file.path));
  const fields = plan.files.map((file, index) => ({
    text: checkedFileText(contents[index]!),
    name: path.basename(file.path),
  }));
  const argumentText = [plan.verb, ...plan.texts].join('\n');
  for (const text of [argumentText, ...fields.map((field) => field.text)]) {
    if (key && text.includes(key))
      throw new CommandRefused('a key path cannot appear in public text');
    if (/\[skip ci\]/iu.test(text))
      throw new CommandRefused('a CI skip directive is not permitted');
  }
  const findings = checkText(searchList, argumentText, 'arguments');
  for (const field of fields) findings.push(...checkText(searchList, field.text, field.name));
  if (findings.length) return reportFindings(findings, searchList, seams, false);

  return { plan, contents };
}

function* checkedSteps(
  { plan, contents }: Exclude<ReturnType<typeof checkInputs>, number>,
  searchList: SearchList,
  seams: GhSeams,
  target: Target,
  app?: AppClient,
): Steps<number> {
  if (plan.submit) return yield* submitSteps(plan.submit, target, searchList, seams, app);
  if (plan.dequeue) return dequeue(plan.dequeue, target, seams);
  if (plan.verb === 'ci rerun') return rerunCi(plan.texts[0]!, target, seams);
  if (app) {
    if (plan.verb === 'pr ready') {
      const state = readSubmitAnswer(yield app.readSubmitState(plan.texts[0]!));
      if (state.state !== 'OPEN' || !state.isDraft)
        throw new CommandRefused('expected an open draft');
      yield app.ready(state.id);
      seams.say('pull request ready');
    } else {
      const number = yield app.draft(plan, checkedFileText(contents[0]!));
      seams.say(`draft pull request ${number} created`);
    }
    return 0;
  }
  return sendCheckedCopies(plan, target, contents, seams);
}

function rerunCi(id: string, target: Target, seams: GhSeams): number {
  const api = ['api', `--hostname=${target.host}`, '-X'];
  const path = `repos/${target.repository}/actions/runs/${id}`;
  const reply = seams.runGhForAnswer([...api, 'GET', path]);
  if (reply.status !== 0) throw new HookBlocked('CI run unknown (gh failed)');
  const run = parsed(reply.stdout, 'CI run');
  const repository = field(run, 'repository');
  const repositoryId = field(repository, 'id');
  const event = field(run, 'event');
  const sha = field(run, 'head_sha');
  const conclusion = field(run, 'conclusion');
  if (
    field(run, 'id') !== Number(id) ||
    field(repository, 'full_name') !== target.repository ||
    !Number.isSafeInteger(repositoryId) ||
    Number(repositoryId) < 1 ||
    field(field(run, 'head_repository'), 'id') !== repositoryId ||
    field(run, 'path') !== CI_WORKFLOW ||
    field(run, 'head_branch') !== QUEUE_BRANCH ||
    typeof sha !== 'string' ||
    !COMMIT.test(sha) ||
    (event !== 'workflow_dispatch' && event !== 'schedule') ||
    field(run, 'status') !== 'completed' ||
    (conclusion !== 'failure' && conclusion !== 'cancelled' && conclusion !== 'timed_out')
  )
    throw new CommandRefused('expected a failed, cancelled or timed-out full CI run on main');
  return seams.runGh([...api, 'POST', path + '/rerun']);
}

/** The exit code of a refusal when the merging account's name hits a list, else undefined. */
function checkMergingAccount(
  account: string,
  searchList: SearchList,
  seams: GhSeams,
): number | undefined {
  const hits = scanText(searchList, account, 'merging account display name');
  return hits.length ? reportFindings(hits, searchList, seams, true) : undefined;
}

// ---- pr submit: ready and into the merge queue at exactly the expected head ------------------

const QUEUE_BRANCH = 'main';
const NODE_ID = /^PR_[A-Za-z0-9_-]{1,80}$/;

/** The configuration file whose stage plan decides whether the gate is the entrance. */
export const BASE_CONFIG_PATH = 'temrax.config.json';

export const SUBMIT_QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) ' +
  '{ pullRequest(number: $number) { id state isDraft headRefOid baseRefName headRefName ' +
  'headRepository { nameWithOwner } mergeQueueEntry { id } ' +
  'baseRef { target { oid ... on Commit { file(path: "' +
  BASE_CONFIG_PATH +
  '") { object { ... on Blob { text isTruncated } } } } } } } } }';

// A queue entry is read by its ID only. Its `headCommit` is the merge group's commit, the commit
// that lands, not the pull request's head: the pull request is queued at the expected head when it
// has an entry and its own head is the expected head, which `expectedHeadOid` binds and a head
// move ends. The enqueue selects the entry, which `enqueuedEntryOf` reads. It is the text of
// `@temrax/vcs-github`'s mutation; the personal path loads no workspace package, so a test holds the two
// equal and ties each query's selection to its reader.
export const ENQUEUE_MUTATION =
  'mutation($id: ID!, $head: GitObjectID!) { enqueuePullRequest(input: ' +
  '{ pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { id } } }';
const ENTRY_ID = /^[A-Za-z0-9_=-]{1,100}$/;

/** What GitHub says about the pull request to submit. */
export interface SubmitState {
  readonly id: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly head: string;
  readonly base: string;
  /** The branch of the head and its repository (`owner/name`); null when that is gone. */
  readonly headBranch: string;
  readonly headRepository: string | null;
  /** Whether it has a merge queue entry. */
  readonly queued: boolean;
  /** The tip of its base branch now; null when the branch is gone. */
  readonly baseTip: string | null;
  /** The text of the configuration at that tip; null when it has none. */
  readonly baseConfig: string | null;
}

function field(record: unknown, key: string): unknown {
  return typeof record === 'object' && record !== null && !Array.isArray(record)
    ? (record as Record<string, unknown>)[key]
    : undefined;
}

/** Where the submit query selects the configuration file at the tip of the base branch. */
const CONFIG_FIELD_PATH: readonly string[] = [
  'repository',
  'pullRequest',
  'baseRef',
  'target',
  'file',
];

/**
 * Whether the `errors` of a submit answer are exactly GitHub's answer to a base without the
 * configuration file: one entry, of type `NOT_FOUND`, at the path of the file field the query
 * selects. Any other list, an entry more included, is not.
 */
function configurationMissing(errors: unknown): boolean {
  if (!Array.isArray(errors) || errors.length !== 1) return false;
  const path = field(errors[0], 'path');
  return (
    field(errors[0], 'type') === 'NOT_FOUND' &&
    Array.isArray(path) &&
    path.length === CONFIG_FIELD_PATH.length &&
    path.every((part, index) => part === CONFIG_FIELD_PATH[index])
  );
}

/**
 * The submit answer that `gh` gave with its exit `status`. `gh` exits 1 on any answer with
 * `errors` and still prints it; the one such answer read on is a base without configuration, which
 * `readSubmitAnswer` then reads whole. Every other failure blocks.
 */
export function submitStateText(status: number, stdout: string): string {
  if (status === 0) return stdout;
  if (status === 1) {
    let value: unknown;
    try {
      value = parseExactJson(stdout);
    } catch {
      value = undefined;
    }
    if (configurationMissing(field(value, 'errors'))) return stdout;
  }
  throw new HookBlocked('pull request state unknown (gh failed)');
}

/**
 * Reads the GraphQL answer exactly; anything else blocks the submit. An answer with `errors` is
 * read only when they say that the base has no configuration file, and its data says so too.
 */
export function readSubmitAnswer(answer: string): SubmitState {
  let value: unknown;
  try {
    value = parseExactJson(answer);
  } catch {
    throw new HookBlocked('pull request state unknown (unexpected GraphQL answer)');
  }
  const errors = field(value, 'errors');
  const missing = errors !== undefined && configurationMissing(errors);
  if (errors !== undefined && !missing)
    throw new HookBlocked('pull request state unknown (GraphQL errors)');
  const pullRequest = field(field(field(value, 'data'), 'repository'), 'pullRequest');
  const id = field(pullRequest, 'id');
  const state = field(pullRequest, 'state');
  const isDraft = field(pullRequest, 'isDraft');
  const head = field(pullRequest, 'headRefOid');
  const base = field(pullRequest, 'baseRefName');
  const headBranch = field(pullRequest, 'headRefName');
  const repository = field(pullRequest, 'headRepository');
  const headRepository = repository === null ? null : field(repository, 'nameWithOwner');
  const entry = field(pullRequest, 'mergeQueueEntry');
  const entryId = entry === null ? null : field(entry, 'id');
  const baseRef = field(pullRequest, 'baseRef');
  const tip = baseRef === null ? null : field(baseRef, 'target');
  const baseTip = tip === null ? null : field(tip, 'oid');
  const file = tip === null ? null : field(tip, 'file');
  // A file that exists is a blob with its whole text; none at all is `null`.
  const blob = file === null ? null : field(file, 'object');
  const baseConfig = blob === null ? null : field(blob, 'text');
  if (
    typeof id !== 'string' ||
    !NODE_ID.test(id) ||
    typeof state !== 'string' ||
    typeof isDraft !== 'boolean' ||
    typeof head !== 'string' ||
    !COMMIT.test(head) ||
    typeof base !== 'string' ||
    typeof headBranch !== 'string' ||
    (headRepository !== null && typeof headRepository !== 'string') ||
    // The entry holds exactly the field selected: its group commit, or any other, is not read.
    (entry !== null &&
      (typeof entryId !== 'string' ||
        !ENTRY_ID.test(entryId) ||
        Object.keys(entry as object).join() !== 'id')) ||
    (baseRef !== null && (typeof baseTip !== 'string' || !COMMIT.test(baseTip))) ||
    (file !== null && (typeof baseConfig !== 'string' || field(blob, 'isTruncated') !== false)) ||
    // The missing file is a base tip whose file is `null`, nothing else.
    (missing && (baseRef === null || file !== null))
  )
    throw new HookBlocked('pull request state unknown (unexpected GraphQL answer)');
  return {
    id,
    state,
    isDraft,
    head,
    base,
    headBranch,
    headRepository,
    queued: entry !== null,
    baseTip: baseTip as string | null,
    baseConfig: baseConfig as string | null,
  };
}

// GitHub accepts the pull request ID only. It cannot compare a head or an entry ID
// atomically. Recheck immediately before the single write and verify what it removed.
// Never retry a write, even if the result of the first attempt is unknown.
const DEQUEUE_QUERY =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) ' +
  '{ nameWithOwner mergeQueue(branch: "main") { id } pullRequest(number: $number) ' +
  '{ id number state isDraft baseRefName headRefOid isInMergeQueue mergeQueueEntry { id mergeQueue { id } } } } }';
const DEQUEUE_MUTATION =
  'mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) ' +
  '{ mergeQueueEntry { id pullRequest { id headRefOid } } } }';

function dequeueTarget(request: Submit, target: Target, seams: GhSeams) {
  const [owner, name] = target.repository.split('/');
  const answer = seams.runGhForAnswer([
    'api',
    'graphql',
    `--hostname=${target.host}`,
    '-f',
    `query=${DEQUEUE_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${request.number}`,
  ]);
  if (answer.status !== 0) throw new CommandRefused('could not read the queue');
  let value: unknown;
  try {
    value = parseExactJson(answer.stdout);
  } catch {
    throw new CommandRefused('unreadable queue answer');
  }
  const repository = field(field(value, 'data'), 'repository');
  const pull = field(repository, 'pullRequest');
  const id = field(pull, 'id');
  const queueId = field(field(repository, 'mergeQueue'), 'id');
  const entry = field(pull, 'mergeQueueEntry');
  const entryId = entry === null ? null : field(entry, 'id');
  if (
    typeof id !== 'string' ||
    !NODE_ID.test(id) ||
    typeof queueId !== 'string' ||
    !/^MQ_[A-Za-z0-9_-]{1,80}$/u.test(queueId) ||
    (entryId !== null &&
      (typeof entryId !== 'string' || !/^MQE_[A-Za-z0-9_-]{1,80}$/u.test(entryId)))
  )
    throw new CommandRefused('could not identify the pull request and its queue');
  const mergeQueue = { id: queueId };
  const pullRequest = {
    id,
    number: Number(request.number),
    state: 'OPEN',
    isDraft: false,
    baseRefName: QUEUE_BRANCH,
    headRefOid: request.expectedHead,
    isInMergeQueue: entryId !== null,
    mergeQueueEntry: entryId === null ? null : { id: entryId, mergeQueue },
  };
  const expected = { nameWithOwner: target.repository, mergeQueue, pullRequest };
  if (!isDeepStrictEqual(value, { data: { repository: expected } }))
    throw new CommandRefused('cannot confirm the requested pull and expected head on main');
  return { id, queueId, entryId };
}

function dequeue(request: Submit, target: Target, seams: GhSeams): number {
  const first = dequeueTarget(request, target, seams);
  if (first.entryId === null) throw new CommandRefused('pull request is not queued');
  if (!isDeepStrictEqual(dequeueTarget(request, target, seams), first))
    throw new CommandRefused('the queue entry changed before removal');

  const unconfirmed = new HookBlocked(
    'dequeue unconfirmed. Inspect the queue before taking further action',
  );
  try {
    const answer = seams.runGhForAnswer([
      'api',
      'graphql',
      `--hostname=${target.host}`,
      '-f',
      `query=${DEQUEUE_MUTATION}`,
      '-f',
      `id=${first.id}`,
    ]);
    const pullRequest = { id: first.id, headRefOid: request.expectedHead };
    const mergeQueueEntry = { id: first.entryId, pullRequest };
    const expected = { data: { dequeuePullRequest: { mergeQueueEntry } } };
    if (answer.status !== 0 || !isDeepStrictEqual(parseExactJson(answer.stdout), expected))
      throw unconfirmed;
    const after = dequeueTarget(request, target, seams);
    if (!isDeepStrictEqual(after, { ...first, entryId: null })) throw unconfirmed;
  } catch {
    throw unconfirmed;
  }
  seams.say(`dequeued pull request ${request.number} from main at the expected head`);
  return 0;
}

// ---- pr submit: the admission run of the expected head ---------------------------------------

/** The workflow whose `ci-gate` admits a pull request to the queue. */
export const CI_WORKFLOW = '.github/workflows/ci.yml';
const GATE_JOB = 'ci-gate';
/** How long `pr submit` waits for a running or not yet started admission run, and how often it looks. */
export const ADMISSION_WAIT_MS = 5 * 60_000;
export const ADMISSION_POLL_MS = 10_000;
const PAGE = 100;

/** What the newest admission run of the expected head says. */
export type AdmissionResult =
  | { readonly kind: 'green'; readonly url: string }
  | { readonly kind: 'red'; readonly url: string; readonly reason: string }
  | { readonly kind: 'pending'; readonly reason: string; readonly url: string | undefined };

interface AdmissionRun {
  readonly id: number;
  readonly runNumber: number;
  readonly status: string;
  readonly url: string;
}

function unexpected(what: string): HookBlocked {
  return new HookBlocked(`admission unknown (unexpected ${what} answer)`);
}

function parsed(answer: string, what: string): unknown {
  try {
    return parseExactJson(answer);
  } catch {
    throw unexpected(what);
  }
}

/** A complete page of a REST list: `{ total_count, <key>: [...] }` with every item on it. */
function completeList(answer: string, key: string, what: string): unknown[] {
  const value = parsed(answer, what);
  const items = field(value, key);
  const total = field(value, 'total_count');
  if (!Array.isArray(items) || typeof total !== 'number') throw unexpected(what);
  if (total !== items.length || items.length >= PAGE)
    throw new HookBlocked(`admission unknown (the ${what} list is not complete on one page)`);
  return items;
}

/**
 * The runs of the CI workflow that admit exactly this pull request at the expected head: event
 * `pull_request`, the workflow file, the head commit, the head branch and repository, and, where
 * GitHub names pull requests on the run, this one. Every run is read exactly.
 */
export function admissionRuns(
  answer: string,
  submit: Submit,
  state: SubmitState,
): readonly AdmissionRun[] {
  const runs: AdmissionRun[] = [];
  for (const run of completeList(answer, 'workflow_runs', 'workflow run')) {
    const id = field(run, 'id');
    const runNumber = field(run, 'run_number');
    const status = field(run, 'status');
    const url = field(run, 'html_url');
    const pullRequests = field(run, 'pull_requests');
    // Every field that binds a run is read before any filter: a run with a missing or malformed
    // binding blocks, it is never set aside, so it cannot leave an older green run as the newest.
    const event = field(run, 'event');
    const workflow = field(run, 'path');
    const head = field(run, 'head_sha');
    const branch = field(run, 'head_branch');
    const repository = field(run, 'head_repository');
    // Only the repository itself may be null (a deleted fork); an object names it as a string.
    const repositoryName = repository === null ? null : field(repository, 'full_name');
    if (repository !== null && typeof repositoryName !== 'string') throw unexpected('workflow run');
    const numbers = Array.isArray(pullRequests)
      ? pullRequests.map((pullRequest) => field(pullRequest, 'number'))
      : [];
    if (
      !Number.isSafeInteger(id) ||
      !Number.isSafeInteger(runNumber) ||
      typeof status !== 'string' ||
      typeof url !== 'string' ||
      !url.startsWith('https://') ||
      !Array.isArray(pullRequests) ||
      !numbers.every((number) => Number.isSafeInteger(number)) ||
      typeof event !== 'string' ||
      typeof workflow !== 'string' ||
      typeof head !== 'string' ||
      !COMMIT.test(head) ||
      (branch !== null && typeof branch !== 'string') ||
      (repositoryName !== null && typeof repositoryName !== 'string')
    )
      throw unexpected('workflow run');
    if (
      event === 'pull_request' &&
      workflow === CI_WORKFLOW &&
      head === submit.expectedHead &&
      branch === state.headBranch &&
      state.headRepository !== null &&
      repositoryName === state.headRepository &&
      (numbers.length === 0 || numbers.includes(Number(submit.number)))
    )
      runs.push({ id: id as number, runNumber: runNumber as number, status, url });
  }
  return runs;
}

/**
 * The admission of the newest matching run, in its latest attempt: green only when its one
 * `ci-gate` job completed with success. An older run never decides: a newer red or running one
 * wins. A skipped `ci-gate` belongs to a draft run; the run of the ready pull request comes later.
 */
export function admissionOf(
  runs: readonly AdmissionRun[],
  readJobs: (runId: number) => string,
): AdmissionResult {
  return personalResult(admissionOfSteps(runs, readJobs));
}

function* admissionOfSteps(
  runs: readonly AdmissionRun[],
  readJobs: (runId: number) => string | Promise<string>,
): Steps<AdmissionResult> {
  const newest = [...runs].sort((a, b) => b.runNumber - a.runNumber)[0];
  if (newest === undefined)
    return { kind: 'pending', reason: 'no CI run for the expected head yet', url: undefined };
  const jobs = completeList(yield* readAnswer(readJobs(newest.id)), 'jobs', 'workflow job');
  // Every job is read before the gate job is chosen: a malformed one blocks, never set aside.
  for (const job of jobs) {
    const conclusion = field(job, 'conclusion');
    if (
      typeof field(job, 'name') !== 'string' ||
      typeof field(job, 'status') !== 'string' ||
      (conclusion !== null && typeof conclusion !== 'string')
    )
      throw unexpected('workflow job');
  }
  const gates = jobs.filter((job) => field(job, 'name') === GATE_JOB);
  if (gates.length > 1) throw unexpected('workflow job');
  const gate = gates[0];
  if (gate === undefined)
    return newest.status === 'completed'
      ? { kind: 'red', url: newest.url, reason: `the run ended without ${GATE_JOB}` }
      : { kind: 'pending', reason: `${GATE_JOB} has not started`, url: newest.url };
  const status = field(gate, 'status');
  const conclusion = field(gate, 'conclusion');
  if (typeof status !== 'string') throw unexpected('workflow job');
  if (status !== 'completed')
    return { kind: 'pending', reason: `${GATE_JOB} is ${status}`, url: newest.url };
  if (conclusion === 'success') return { kind: 'green', url: newest.url };
  if (conclusion === 'skipped')
    return {
      kind: 'pending',
      reason: `the newest run skipped ${GATE_JOB} (a draft run)`,
      url: newest.url,
    };
  return { kind: 'red', url: newest.url, reason: `${GATE_JOB} ended ${String(conclusion)}` };
}

/**
 * Waits, at most ADMISSION_WAIT_MS, until the admission `ci-gate` of the expected head is green.
 * A red one, or none green in time, refuses the submit and names the run.
 */
function* awaitAdmission(
  submit: Submit,
  state: SubmitState,
  target: Target,
  seams: GhSeams,
  client: GhSeams | AppClient,
): Steps<void> {
  const deadline = seams.now() + ADMISSION_WAIT_MS;
  for (let first = true; ; first = false) {
    const runs = admissionRuns(
      yield* readAnswer(client.readAdmissionRuns(submit.expectedHead, target)),
      submit,
      state,
    );
    const admission = yield* admissionOfSteps(runs, (runId) => client.readRunJobs(runId, target));
    if (admission.kind === 'green') {
      seams.say(`admission ${GATE_JOB} green at the expected head: ${admission.url}`);
      return;
    }
    if (admission.kind === 'red')
      throw new CommandRefused(
        `the admission ${GATE_JOB} of the expected head is red (${admission.reason}): ${admission.url}; nothing enqueued`,
      );
    if (seams.now() >= deadline)
      throw new CommandRefused(
        `no green admission ${GATE_JOB} of the expected head within ${ADMISSION_WAIT_MS / 1000} s (${admission.reason})${admission.url ? `: ${admission.url}` : ''}; nothing enqueued`,
      );
    if (first) seams.say(`waiting for the admission ${GATE_JOB} (${admission.reason})`);
    seams.sleep(ADMISSION_POLL_MS);
  }
}

// ---- pr submit: the pull request stage of the required workflows ---------------------------
//
// A workflow that an organisation ruleset requires also runs on the pull request, from its pinned
// source, and GitHub refuses the enqueue while that run is red or still running. Such a run carries
// a workflow ID of its own below `actions/required_workflows/`, which `/actions/workflows/<id>` does
// not answer, so it is found in the repository's run list by that URL and its path, and judged by
// its jobs. A rule change does not run the workflow for a head pushed before it: such a head finds
// no run, and the submit refuses until a new push.

/** One `workflows` entry of the active rules of `main`. */
export interface RequiredWorkflowEntry {
  readonly path: string;
  readonly repositoryId: number;
  readonly ref: string;
}

const WORKFLOW_ENTRY_KEYS = ['path', 'ref', 'repository_id', 'sha'];
const QUEUE_GATE_JOB = 'queue-gate';

/**
 * The `workflows` entries of the active rules of `main`, read exactly: a list on one page, every
 * rule with a type and each workflow taken from the protected main branch.
 */
export function requiredWorkflowEntries(answer: string): RequiredWorkflowEntry[] {
  const rules = parsed(answer, 'rules');
  if (!Array.isArray(rules) || rules.length >= PAGE) throw unexpected('rules');
  const entries: RequiredWorkflowEntry[] = [];
  for (const rule of rules) {
    const type = field(rule, 'type');
    if (typeof type !== 'string') throw unexpected('rules');
    if (type !== 'workflows') continue;
    const list = field(field(rule, 'parameters'), 'workflows');
    if (!Array.isArray(list)) throw unexpected('rules');
    for (const entry of list) {
      const path = field(entry, 'path');
      const repositoryId = field(entry, 'repository_id');
      const ref = field(entry, 'ref');
      const sha = field(entry, 'sha') ?? null;
      if (
        typeof entry !== 'object' ||
        entry === null ||
        !Object.keys(entry).every((key) => WORKFLOW_ENTRY_KEYS.includes(key)) ||
        typeof path !== 'string' ||
        typeof repositoryId !== 'number' ||
        !Number.isSafeInteger(repositoryId) ||
        ref !== 'refs/heads/main' ||
        sha !== null
      )
        throw unexpected('rules');
      entries.push({ path, repositoryId, ref });
    }
  }
  return entries;
}

/** The numeric ID of the repository answer, read exactly. */
export function repositoryIdOf(answer: string): number {
  const id = field(parsed(answer, 'repository'), 'id');
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw unexpected('repository');
  return id;
}

interface RequiredRun {
  readonly id: number;
  readonly url: string;
}

/** The REST API address of a GitHub host: `api.github.com`, or a server's `/api/v3`. */
export function apiUrlOf(host: string): string {
  return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
}

/**
 * The pull request stage runs of one required workflow at the expected head: event `pull_request`,
 * the entry's path, a workflow URL below `actions/required_workflows/` of this repository (a
 * repository workflow at the same path is not the required one), the head commit, branch and
 * repository, and, where GitHub names pull requests on the run, this one. Every run is read
 * exactly before any filter.
 */
export function requiredRuns(
  answer: string,
  entry: RequiredWorkflowEntry,
  submit: Submit,
  state: SubmitState,
  target: Target,
): readonly RequiredRun[] {
  const requiredWorkflows = `${apiUrlOf(target.host)}/repos/${target.repository}/actions/required_workflows/`;
  const runs: RequiredRun[] = [];
  for (const run of completeList(answer, 'workflow_runs', 'workflow run')) {
    const id = field(run, 'id');
    const url = field(run, 'html_url');
    const workflowId = field(run, 'workflow_id');
    const workflowUrl = field(run, 'workflow_url');
    const pullRequests = field(run, 'pull_requests');
    const event = field(run, 'event');
    const path = field(run, 'path');
    const head = field(run, 'head_sha');
    const branch = field(run, 'head_branch');
    const headRepository = field(run, 'head_repository');
    const repositoryName = headRepository === null ? null : field(headRepository, 'full_name');
    const numbers = Array.isArray(pullRequests)
      ? pullRequests.map((pullRequest) => field(pullRequest, 'number'))
      : [];
    if (
      !Number.isSafeInteger(id) ||
      typeof url !== 'string' ||
      !url.startsWith('https://') ||
      !Number.isSafeInteger(workflowId) ||
      typeof workflowUrl !== 'string' ||
      !Array.isArray(pullRequests) ||
      !numbers.every((number) => Number.isSafeInteger(number)) ||
      typeof event !== 'string' ||
      typeof path !== 'string' ||
      typeof head !== 'string' ||
      !COMMIT.test(head) ||
      (branch !== null && typeof branch !== 'string') ||
      (repositoryName !== null && typeof repositoryName !== 'string')
    )
      throw unexpected('workflow run');
    if (
      event === 'pull_request' &&
      path === entry.path &&
      workflowUrl === `${requiredWorkflows}${String(workflowId)}` &&
      head === submit.expectedHead &&
      branch === state.headBranch &&
      state.headRepository !== null &&
      repositoryName === state.headRepository &&
      (numbers.length === 0 || numbers.includes(Number(submit.number)))
    )
      runs.push({ id: id as number, url });
  }
  return runs;
}

/**
 * In the latest attempt of the newest matching run, the launcher must succeed. Version 4 skips
 * plan and verify on pull requests. A draft skips every job and waits for the ready run.
 */
export function requiredRunOf(
  runs: readonly RequiredRun[],
  readJobs: (runId: number) => string,
): AdmissionResult {
  return personalResult(requiredRunOfSteps(runs, readJobs));
}

function* requiredRunOfSteps(
  runs: readonly RequiredRun[],
  readJobs: (runId: number) => string | Promise<string>,
): Steps<AdmissionResult> {
  const newest = [...runs].sort((a, b) => b.id - a.id)[0];
  if (newest === undefined)
    return { kind: 'pending', reason: 'no run of it for the expected head yet', url: undefined };
  const jobs = completeList(yield* readAnswer(readJobs(newest.id)), 'jobs', 'workflow job');
  for (const job of jobs) {
    const conclusion = field(job, 'conclusion');
    if (
      typeof field(job, 'name') !== 'string' ||
      typeof field(job, 'status') !== 'string' ||
      (conclusion !== null && typeof conclusion !== 'string')
    )
      throw unexpected('workflow job');
  }
  if (jobs.length === 0)
    return { kind: 'pending', reason: 'its run has no job yet', url: newest.url };
  const running = jobs.find((job) => field(job, 'status') !== 'completed');
  if (running !== undefined)
    return {
      kind: 'pending',
      reason: `job ${String(field(running, 'name'))} is ${String(field(running, 'status'))}`,
      url: newest.url,
    };
  if (jobs.every((job) => field(job, 'conclusion') === 'skipped'))
    return {
      kind: 'pending',
      reason: 'the newest run skipped every job (a draft run)',
      url: newest.url,
    };
  const launchers = jobs.filter((job) => field(job, 'name') === QUEUE_GATE_JOB);
  if (launchers.length !== 1)
    return { kind: 'red', url: newest.url, reason: `expected exactly one ${QUEUE_GATE_JOB} job` };
  const failed = jobs.find((job) => {
    const conclusion = field(job, 'conclusion');
    if (conclusion === 'skipped') return job === launchers[0];
    return conclusion !== 'success';
  });
  if (failed !== undefined)
    return {
      kind: 'red',
      url: newest.url,
      reason: `job ${String(field(failed, 'name'))} ended ${String(field(failed, 'conclusion'))}`,
    };
  return { kind: 'green', url: newest.url };
}

/**
 * Waits, at most ADMISSION_WAIT_MS, until the pull request stage run of every workflow the active
 * rules of `main` require is green at the expected head. Without such a workflow it reads nothing
 * more. An entry of another repository, a red run, or none green in time refuses the submit.
 */
function* awaitRequiredWorkflows(
  submit: Submit,
  state: SubmitState,
  target: Target,
  seams: GhSeams,
  client: GhSeams | AppClient,
): Steps<void> {
  const entries = requiredWorkflowEntries(yield* readAnswer(client.readActiveRules(target)));
  if (entries.length === 0) return;
  const repositoryId = repositoryIdOf(yield* readAnswer(client.readRepository(target)));
  const foreign = entries.find((entry) => entry.repositoryId !== repositoryId);
  if (foreign !== undefined)
    throw new CommandRefused(
      `the active rules of ${QUEUE_BRANCH} require ${foreign.path} of another repository; nothing enqueued`,
    );
  const deadline = seams.now() + ADMISSION_WAIT_MS;
  for (let first = true; ; first = false) {
    const answer = yield* readAnswer(client.readPullRequestRuns(submit.expectedHead, target));
    const results = [];
    for (const entry of entries) {
      const result = yield* requiredRunOfSteps(
        requiredRuns(answer, entry, submit, state, target),
        (runId) => client.readRunJobs(runId, target),
      );
      results.push({ entry, result });
    }
    const red = results.find(({ result }) => result.kind === 'red');
    if (red !== undefined && red.result.kind === 'red')
      throw new CommandRefused(
        `the required workflow ${red.entry.path} is red at the expected head (${red.result.reason}): ${red.result.url}; nothing enqueued`,
      );
    const waiting = results.find(({ result }) => result.kind === 'pending');
    if (waiting === undefined) {
      for (const { entry, result } of results)
        if (result.kind === 'green')
          seams.say(`required workflow ${entry.path} green at the expected head: ${result.url}`);
      return;
    }
    const reason = waiting.result.kind === 'pending' ? waiting.result.reason : '';
    if (seams.now() >= deadline)
      throw new CommandRefused(
        `no green run of the required workflow ${waiting.entry.path} at the expected head within ${ADMISSION_WAIT_MS / 1000} s (${reason}); a head pushed before the rules changed needs a new push; nothing enqueued`,
      );
    if (first) seams.say(`waiting for the required workflow ${waiting.entry.path} (${reason})`);
    seams.sleep(ADMISSION_POLL_MS);
  }
}

// ---- pr submit: the gate as the entrance ---------------------------------------------------

/** The stages in which the gate is the merge entrance. */
export const GATE_IN_USE: readonly string[] = ['observing', 'required'];

/**
 * The stage of the last `gate` record in the stage plan of a configuration text, or null when it
 * has none (or there is no configuration). A text that is no JSON object, or a stage plan of
 * another form, blocks: the entrance cannot be decided.
 */
export function gateStageOf(configuration: string | null): string | null {
  if (configuration === null) return null;
  let document: unknown;
  try {
    document = parseExactJson(configuration);
  } catch {
    throw new HookBlocked('the base configuration is no JSON read exactly');
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document))
    throw new HookBlocked('the base configuration is no JSON object');
  if (!supportedVersion(field(document, 'schemaVersion')))
    throw new HookBlocked('unsupported project configuration version');
  // A team project can omit the local gate record. Its required server gate still
  // needs the launcher's preliminary judgement and publication before enqueue.
  if (field(field(document, 'operation'), 'mode') === 'team') return 'required';
  const delivery = field(document, 'delivery');
  if (delivery === undefined) return null;
  const stages = field(delivery, 'stages');
  if (stages === undefined) return null;
  if (!Array.isArray(stages)) throw new HookBlocked('the stage plan at the base is no list');
  const records = stages.filter((record) => field(record, 'component') === 'gate');
  if (records.length === 0) return null;
  const stage = field(records.at(-1), 'stage');
  if (typeof stage !== 'string') throw new HookBlocked('the gate record at the base has no stage');
  return stage;
}

/**
 * The gate launcher's part of a submit: the base it checked the pin and the stage at, and the
 * pinned gate's run, which comes after today's checks and the admission and before the enqueue.
 * Its answer is recorded by the launcher; it never decides the enqueue.
 */
export interface GatedSubmit {
  readonly base: string;
  run(state: SubmitState): void;
}

/**
 * Marks the pull request ready when it is a draft, waits a bounded time for its admission run and
 * for the pull request stage run of every workflow the active rules of `main` require, and puts
 * exactly the expected head into the merge queue (`enqueuePullRequest` with `expectedHeadOid`, so
 * GitHub refuses any other head), only when the admission `ci-gate` and those runs of the expected
 * head are green. Submitting a head that is already queued, or a merged pull request, changes nothing.
 * Another head than the expected one, on the pull request or in the queue, is refused, and so is a
 * red, running, missing or only older green admission once the wait is over. While the stage plan
 * at the tip of the base branch names the gate, only the gate launcher submits (`gated`), at the
 * base it checked; its gate runs right before the enqueue.
 */
export function submitToQueue(
  submit: Submit,
  target: Target,
  searchList: SearchList,
  seams: GhSeams,
  gated?: GatedSubmit,
): number {
  return personalResult(submitSteps(submit, target, searchList, seams, undefined, gated));
}

function* readAnswer(answer: string | Promise<string>): Steps<string> {
  return typeof answer === 'string' ? answer : yield answer;
}

export function* submitSteps(
  submit: Submit,
  target: Target,
  searchList: SearchList,
  seams: GhSeams,
  app?: AppClient,
  gated?: GatedSubmit,
): Steps<number> {
  const client = app ?? seams;
  const state = readSubmitAnswer(yield* readAnswer(client.readSubmitState(submit.number, target)));
  if (state.state === 'MERGED') {
    seams.say('pull request already merged');
    return 0;
  }
  if (state.state !== 'OPEN') throw new CommandRefused('cannot confirm an open pull request');
  if (state.base !== QUEUE_BRANCH)
    throw new CommandRefused(`pr submit queues pull requests into ${QUEUE_BRANCH} only`);
  if (gated === undefined && GATE_IN_USE.includes(gateStageOf(state.baseConfig) ?? ''))
    throw new CommandRefused(
      'the stage plan at the base names the gate: submit through scripts/pinned-gate.ts',
    );
  if (gated !== undefined && state.baseTip !== gated.base)
    throw new CommandRefused(
      'the base moved since the launcher checked it; run the launcher again',
    );
  if (state.head !== submit.expectedHead)
    throw new CommandRefused('the head of the pull request is not the expected head');
  // The head is the expected head (checked above), so an entry is the entry of that head.
  if (state.queued) {
    seams.say('already in the merge queue at the expected head; nothing changed');
    return 0;
  }
  const account = app
    ? yield app.currentAccount()
    : mergingAuthorName(seams.readMergingAccount(target.host));
  const refused = checkMergingAccount(account, searchList, seams);
  if (refused !== undefined) return refused;
  const repository = `--repo=${target.host}/${target.repository}`;
  if (state.isDraft) {
    if (app) yield app.ready(state.id);
    else {
      const status = seams.runGh(['pr', 'ready', submit.number, repository]);
      if (status !== 0) return status;
    }
  }
  // Admission responses can include arbitrary URLs, job names and reasons. Never echo
  // remote text on the installation path, even when an otherwise valid answer quotes a header.
  const progress = app ? { ...seams, say: () => {} } : seams;
  try {
    yield* awaitAdmission(submit, state, target, progress, client);
    yield* awaitRequiredWorkflows(submit, state, target, progress, client);
  } catch (error) {
    if (!app) throw error;
    throw new CommandRefused('GitHub App could not confirm green admission at the expected head');
  }
  gated?.run(state);
  const answer = app
    ? { status: 0, stdout: yield app.enqueue(state.id, submit.expectedHead) }
    : seams.runGhForAnswer([
        'api',
        'graphql',
        `--hostname=${target.host}`,
        '-f',
        `query=${ENQUEUE_MUTATION}`,
        '-f',
        `id=${state.id}`,
        '-f',
        `head=${submit.expectedHead}`,
      ]);
  if (answer.status !== 0) return answer.status;
  // `expectedHeadOid` binds the enqueue to the expected head: an entry in the answer is its entry.
  if (!enqueuedEntryOf(answer.stdout))
    throw new HookBlocked(
      'the enqueue answer names no queue entry; read the queue before any retry',
    );
  seams.say('enqueued at the expected head');
  return 0;
}

/**
 * Whether the enqueue answer, read exactly, names a queue entry: exactly the fields selected, and
 * an entry ID of its form. Any other answer, `null` entry included, names none.
 */
export function enqueuedEntryOf(answer: string): boolean {
  const only = (value: unknown, key: string): unknown =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).join() === key
      ? (value as Record<string, unknown>)[key]
      : undefined;
  let value: unknown;
  try {
    value = parseExactJson(answer);
  } catch {
    return false;
  }
  const id = only(only(only(only(value, 'data'), 'enqueuePullRequest'), 'mergeQueueEntry'), 'id');
  return typeof id === 'string' && ENTRY_ID.test(id);
}

function say(line: string): void {
  process.stderr.write(`${TAG}: ${line}\n`);
}

// No terminal on standard input: `gh` never prompts for text that would bypass the check.
const GH_ENVIRONMENT: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1' };

const GH_OUTPUT_BYTES = 64 * 1024 * 1024;
const WITHHELD_LINE = '[output line withheld: it hits the search list]';

/**
 * Passes on what `gh` printed, line by line, and withholds every line that hits the search list
 * (checked in memory): a response may echo a text or show an account name.
 */
function relayOutput(output: string, stream: NodeJS.WriteStream, searchList: SearchList): void {
  if (output === '') return;
  const lines = output.replace(/\r?\n$/, '').split(/\r?\n/);
  for (const line of lines) {
    const shown = scanText(searchList, line, '').length === 0 ? printable(line) : WITHHELD_LINE;
    stream.write(`${shown}\n`);
  }
}

function runGh(args: readonly string[], searchList: SearchList): number {
  const result = spawnSync('gh', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: GH_ENVIRONMENT,
    maxBuffer: GH_OUTPUT_BYTES,
    windowsHide: true,
  });
  if (result.error) {
    throw new HookBlocked(
      `gh could not run (${(result.error as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
  relayOutput(result.stdout, process.stdout, searchList);
  relayOutput(result.stderr, process.stderr, searchList);
  return result.status ?? EXIT_REFUSED;
}

function runGhForAnswer(args: readonly string[]): { status: number; stdout: string } {
  const result = spawnSync('gh', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: GH_ENVIRONMENT,
    maxBuffer: GH_OUTPUT_BYTES,
    windowsHide: true,
  });
  if (result.error) {
    throw new HookBlocked(
      `gh could not run (${(result.error as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
  return { status: result.status ?? EXIT_REFUSED, stdout: result.stdout };
}

function readGh(args: readonly string[], what: string): string {
  const result = spawnSync('gh', args, {
    maxBuffer: GH_OUTPUT_BYTES,
    encoding: 'utf8',
    env: GH_ENVIRONMENT,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new HookBlocked(`${what} unknown (gh failed)`);
  return result.stdout;
}

function readSubmitState(number: string, target: Target): string {
  const [owner = '', name = ''] = target.repository.split('/');
  const answer = runGhForAnswer([
    'api',
    'graphql',
    `--hostname=${target.host}`,
    '-f',
    `query=${SUBMIT_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${number}`,
  ]);
  return submitStateText(answer.status, answer.stdout);
}

function readAdmissionRuns(head: string, target: Target): string {
  return readGh(
    [
      'api',
      `--hostname=${target.host}`,
      '-X',
      'GET',
      `repos/${target.repository}/actions/workflows/${path.posix.basename(CI_WORKFLOW)}/runs`,
      '-f',
      'event=pull_request',
      '-f',
      `head_sha=${head}`,
      '-F',
      `per_page=${PAGE}`,
    ],
    'admission runs',
  );
}

function readRunJobs(runId: number, target: Target): string {
  return readGh(
    [
      'api',
      `--hostname=${target.host}`,
      '-X',
      'GET',
      `repos/${target.repository}/actions/runs/${runId}/jobs`,
      '-f',
      'filter=latest',
      '-F',
      `per_page=${PAGE}`,
    ],
    'admission jobs',
  );
}

function readActiveRules(target: Target): string {
  return readGh(
    [
      'api',
      `--hostname=${target.host}`,
      '-X',
      'GET',
      `repos/${target.repository}/rules/branches/${QUEUE_BRANCH}`,
      '-F',
      `per_page=${PAGE}`,
    ],
    'active rules',
  );
}

function readRepository(target: Target): string {
  return readGh(
    ['api', `--hostname=${target.host}`, '-X', 'GET', `repos/${target.repository}`],
    'repository',
  );
}

function readPullRequestRuns(head: string, target: Target): string {
  return readGh(
    [
      'api',
      `--hostname=${target.host}`,
      '-X',
      'GET',
      `repos/${target.repository}/actions/runs`,
      '-f',
      'event=pull_request',
      '-f',
      `head_sha=${head}`,
      '-F',
      `per_page=${PAGE}`,
    ],
    'pull request runs',
  );
}

function sleep(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function readTarget(): Target {
  const result = spawnSync('git', ['remote', 'get-url', 'origin'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new HookBlocked('the checkout has no origin');
  return targetOfOrigin(result.stdout, process.env);
}

/**
 * Reads name and login of the account on the target host; the output is kept in memory, never
 * printed.
 */
function readMergingAccount(host: string): MergingAccount {
  const output = readGh(['api', `--hostname=${host}`, 'user'], 'merging account');
  try {
    const account = JSON.parse(output) as { name?: unknown; login?: unknown };
    const name = typeof account.name === 'string' ? account.name : '';
    if (typeof account.login !== 'string' || account.login === '') throw new Error('no login');
    return { name, login: account.login };
  } catch {
    throw new HookBlocked('merging account unknown (unexpected gh api user output)');
  }
}

/** The seams of this host: `gh` on the search path, run in the working folder. */
export function hostSeams(searchList: SearchList): GhSeams {
  return {
    runGh: (ghArgs) => runGh(ghArgs, searchList),
    runGhForAnswer,
    readTarget,
    readMergingAccount,
    readSubmitState,
    readAdmissionRuns,
    readRunJobs,
    readActiveRules,
    readRepository,
    readPullRequestRuns,
    sleep,
    now: () => Date.now(),
    say,
    workingFolder: process.cwd(),
  };
}

async function main(args: readonly string[]): Promise<number> {
  requireGitleaks();
  const searchList = loadSearchListFromGit();
  return checkedCommand(args, searchList, hostSeams(searchList));
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CommandRefused) say(`refused: ${error.message}`);
    else if (error instanceof HookBlocked)
      say(`blocked (fail closed): ${printable(error.message)}`);
    else
      say(
        `blocked (fail closed): internal error ${error instanceof Error ? error.name : 'unknown'}`,
      );
    process.exitCode = EXIT_REFUSED;
  }
}
