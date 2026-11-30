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
//   node scripts/checked-gh.ts pr merge <number> --match-head-commit <sha> [--delete-branch]
//   node scripts/checked-gh.ts issue create --title <title> --body-file <file>
//   node scripts/checked-gh.ts issue comment <number> --body-file <file>
//   node scripts/checked-gh.ts api <POST|PATCH|PUT|DELETE> <endpoint> [--body-file <json file>]
//
// Options take their value as the next argument or after `=`. Every value and every file content
// is checked twice: as written, and as GitHub renders it (JSON escapes of an API body, numeric
// character references and invisible characters decoded). The checked bytes are copied below the
// working folder and `gh` gets that copy by a short relative path, so it sends exactly what was
// checked and never a host path. Every call targets the repository of the checkout's `origin` by
// name (`GH_REPO` and `GH_HOST` are refused). `gh` runs without a terminal on standard input, so it
// never prompts; its output is passed on line by line, and a line that hits the search list is
// withheld.
// A merge is always a squash merge. Before it, the display name of the merging account on the host
// of the target repository (its login when the name is empty: a squash merge then writes the login
// as author name) is checked against the search list in memory; it is never printed or written.
//
// Exit codes: the exit code of `gh` when it ran; 1 a text hit the search list or gitleaks, nothing
// was sent; 2 refused or blocked (unknown verb or option, a missing or malformed value, a failing
// precondition such as missing gitleaks or an unreadable list).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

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
const COMMIT = /^[0-9a-f]{40}$/;
const ENDPOINT = /^[A-Za-z0-9][A-Za-z0-9._~/-]*(?:\?[A-Za-z0-9._~=&%-]*)?$/;
const API_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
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

export interface GhSeams {
  /** Runs `gh` with these arguments in the working folder and returns its exit code. */
  runGh(args: readonly string[]): number;
  /** The repository of the checkout's `origin`, which every call targets. */
  readTarget(): Target;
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

type PositionalKind = 'number' | 'method' | 'endpoint';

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
  [
    'pr ready',
    {
      positionals: ['number'],
      options: {},
      required: [],
      command: ([number]) => ['pr', 'ready', number ?? ''],
    },
  ],
  [
    'pr merge',
    {
      positionals: ['number'],
      options: {
        '--match-head-commit': { kind: 'commit', ghOption: '--match-head-commit' },
        '--delete-branch': flag('--delete-branch'),
      },
      required: ['--match-head-commit'],
      command: ([number]) => ['pr', 'merge', number ?? ''],
      fixed: ['--squash'],
    },
  ],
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
  [
    'api',
    {
      positionals: ['method', 'endpoint'],
      options: { '--body-file': file('--input') },
      required: [],
      command: ([method, endpoint]) => ['api', `--method=${method ?? ''}`, endpoint ?? ''],
    },
  ],
]);

/** The call to send: `gh` arguments with placeholders for the checked files. */
export interface PlannedCall {
  readonly verb: string;
  /** Every value given as text (title, branch, number, endpoint …), checked before sending. */
  readonly texts: readonly string[];
  readonly files: readonly { readonly option: string; readonly path: string }[];
  readonly ghArgs: readonly string[];
  readonly isMerge: boolean;
}

function isValidPositional(kind: PositionalKind, value: string): boolean {
  switch (kind) {
    case 'number':
      return NUMBER.test(value);
    case 'method':
      return API_METHODS.has(value);
    case 'endpoint':
      return ENDPOINT.test(value);
  }
}

function splitVerb(args: readonly string[]): { verb: string; rest: readonly string[] } {
  if (args[0] === 'api') return { verb: 'api', rest: args.slice(1) };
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
    const option = spec.options[name];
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
    if (value === undefined || value === '') throw new CommandRefused(`${name} needs a value`);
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
  spec.validate?.(given);
  const texts = [...positionals];
  const files: { option: string; path: string }[] = [];
  const ghArgs = spec.command(positionals);
  for (const [name, value] of given) {
    const option = spec.options[name];
    if (!option) continue;
    if (value === true) ghArgs.push(option.ghOption);
    else if (option.kind === 'file') files.push({ option: option.ghOption, path: value });
    else {
      texts.push(value);
      ghArgs.push(`${option.ghOption}=${value}`);
    }
  }
  ghArgs.push(...(spec.fixed ?? []));
  return { verb, texts, files, ghArgs, isMerge: verb === 'pr merge' };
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

// Characters that render as nothing, so they can split a word without being seen.
const INVISIBLE_CHARACTERS = /[\u00AD\u180E\u200B-\u200F\u2060-\u2064\uFEFF]/g;
const NUMERIC_ENTITY = /&#(?:x([0-9a-f]{1,6})|([0-9]{1,7}));?/gi;

function decodeEntity(match: string, hex: string | undefined, decimal: string | undefined): string {
  const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
  return code <= 0x10ffff ? String.fromCodePoint(code) : match;
}

/** Every string key and value of a JSON document, as GitHub reads them after decoding. */
function jsonStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) => [key, ...jsonStrings(entry)]);
  }
  return [];
}

/**
 * The text as GitHub shows it: JSON string escapes of an API body decoded, numeric character
 * references decoded, invisible characters removed. It is checked next to the raw text,
 * so an encoded name cannot pass.
 */
export function renderedText(raw: string, isJson: boolean): string {
  let text = raw;
  if (isJson) {
    try {
      text = jsonStrings(JSON.parse(raw)).join('\n');
    } catch {
      throw new CommandRefused('the API body file is not valid JSON');
    }
  }
  return text.replace(NUMERIC_ENTITY, decodeEntity).replace(INVISIBLE_CHARACTERS, '');
}

function mergingAuthorName(account: MergingAccount): string {
  return account.name.trim() === '' ? account.login : account.name;
}

interface CheckedTexts {
  readonly findings: Finding[];
  readonly contents: readonly Buffer[];
}

function checkPlannedTexts(
  searchList: SearchList,
  plan: PlannedCall,
  target: Target,
  seams: GhSeams,
): CheckedTexts {
  const contents = plan.files.map((entry) => readTextFile(entry.path));
  const argumentText = [plan.verb, ...plan.texts].join('\n');
  const findings = checkText(searchList, argumentText, 'arguments');
  findings.push(
    ...checkText(searchList, renderedText(argumentText, false), 'arguments (rendered)'),
  );
  plan.files.forEach((entry, index) => {
    const content = contents[index]?.toString('utf8') ?? '';
    const name = path.basename(entry.path);
    findings.push(...checkText(searchList, content, name));
    const rendered = renderedText(content, entry.option === '--input');
    findings.push(...checkText(searchList, rendered, `${name} (rendered)`));
  });
  if (plan.isMerge) {
    const name = mergingAuthorName(seams.readMergingAccount(target.host));
    // In memory only: the name is never written to a file, not even a temporary one for gitleaks.
    findings.push(
      ...scanText(searchList, name, '').map((finding) => ({
        ...finding,
        place: 'merging account display name',
        name: undefined,
      })),
    );
  }
  return { findings, contents };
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

/** The `gh` arguments with the explicit target: `--repo` for pull requests and issues. */
export function targetedArgs(plan: PlannedCall, target: Target): string[] {
  const [first = '', second = '', ...rest] = plan.ghArgs;
  if (first === 'api') return ['api', `--hostname=${target.host}`, ...plan.ghArgs.slice(1)];
  return [first, second, `--repo=${target.host}/${target.repository}`, ...rest];
}

/** Checks every text of the call and runs `gh` only when all are clean. */
export function runCheckedGh(
  args: readonly string[],
  searchList: SearchList,
  seams: GhSeams,
): number {
  const plan = planCall(args);
  const target = seams.readTarget();
  const { findings, contents } = checkPlannedTexts(searchList, plan, target, seams);
  if (findings.length > 0) {
    const names = new NamePrinter(searchList);
    for (const finding of findings) seams.say(formatFinding(finding, names));
    seams.say(
      `${findings.length} finding(s), nothing sent${plan.isMerge ? ', merge refused' : ''}`,
    );
    return EXIT_FINDINGS;
  }
  return sendCheckedCopies(plan, target, contents, seams);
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

function readGh(args: readonly string[], what: string): string {
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    env: GH_ENVIRONMENT,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new HookBlocked(`${what} unknown (gh failed)`);
  return result.stdout;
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

function main(args: readonly string[]): number {
  requireGitleaks();
  const searchList = loadSearchListFromGit();
  return runCheckedGh(args, searchList, {
    runGh: (ghArgs) => runGh(ghArgs, searchList),
    readTarget,
    readMergingAccount,
    say,
    workingFolder: process.cwd(),
  });
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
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
