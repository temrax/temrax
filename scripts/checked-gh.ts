// Checked platform texts: the way to write pull request, issue, comment and review texts, and to
// merge. Every text is checked with gitleaks and the search list of the Git hooks before `gh` runs.
//
//   node scripts/checked-gh.ts pr create --title <title> --body-file <file> [gh options]
//   node scripts/checked-gh.ts pr edit <number> --body-file <file>
//   node scripts/checked-gh.ts pr comment <number> --body-file <file>
//   node scripts/checked-gh.ts pr review <number> --approve --body-file <file>
//   node scripts/checked-gh.ts pr merge <number> --squash --match-head-commit <sha>
//   node scripts/checked-gh.ts issue create --title <title> --body-file <file>
//   node scripts/checked-gh.ts api --method <method> <endpoint> [-f key=value] [--input <file>]
//
// The arguments are the arguments of `gh`. Every argument is checked as text, and so is the content
// of every file whose content `gh` sends (`--body-file`, `api --input`, `api -F key=@file`). The
// checked bytes are copied into a folder of this command, so `gh` sends exactly what was checked.
// Options that let text bypass the check (inline bodies, editor, browser, fill from commits,
// templates, standard input) are refused, and the subcommand of `pr` and `issue` must come first.
// `gh` runs without a terminal on standard input, so it never prompts for text. Before a merge the
// merging account's display name (or its login when the name is empty: a squash merge then writes
// the login as author name) is checked against the search list in memory; it is never printed or
// written to a file.
//
// Exit codes: the exit code of `gh` when it ran; 1 a text hit the search list or gitleaks, nothing
// was sent; 2 refused or blocked (an option that bypasses the check, a missing file, a failing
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
// Name start of the short-lived folder of checked copies; Git ignores it.
const COPY_FOLDER_PREFIX = '.checked-gh-';
const EXIT_FINDINGS = 1;
const EXIT_REFUSED = 2;

const TEXT_GROUPS = ['pr', 'issue', 'api'] as const;
type TextGroup = (typeof TEXT_GROUPS)[number];

// Options of `gh pr` and `gh issue` that take text from somewhere this command cannot check first.
const UNCHECKED_TEXT_OPTIONS: ReadonlyMap<string, string> = new Map([
  ['-b', 'an inline body; write the body to a file and pass --body-file'],
  ['--body', 'an inline body; write the body to a file and pass --body-file'],
  ['-e', 'the editor writes text after the check'],
  ['--editor', 'the editor writes text after the check'],
  ['-w', 'the browser writes text after the check'],
  ['--web', 'the browser writes text after the check'],
  ['-f', 'fill takes text from commits; pass --title and --body-file'],
  ['--fill', 'fill takes text from commits; pass --title and --body-file'],
  ['--fill-first', 'fill takes text from commits; pass --title and --body-file'],
  ['--fill-verbose', 'fill takes text from commits; pass --title and --body-file'],
  ['-T', 'a template is text that was not checked; pass --body-file'],
  ['--template', 'a template is text that was not checked; pass --body-file'],
  ['--recover', 'recovered input was not checked; pass --title and --body-file'],
]);
// The start rule merges without either.
const REFUSED_MERGE_OPTIONS: ReadonlyMap<string, string> = new Map([
  ['--admin', 'merging past the required checks is not allowed'],
  ['--auto', 'auto-merge is not allowed; merge when the checks are green'],
  ['--repo', 'merge from a checkout of the repository, so the account is read on its host'],
  ['-R', 'merge from a checkout of the repository, so the account is read on its host'],
]);
// Variables that move the merge target away from the checkout's repository.
const MERGE_TARGET_VARIABLES = ['GH_REPO', 'GH_HOST'] as const;

/** A request this command will not send; the reason names the argument, never a text. */
export class CommandRefused extends Error {
  override readonly name = 'CommandRefused';
}

/** The account `gh` is logged in with; only read before a merge. */
export interface MergingAccount {
  readonly name: string;
  readonly login: string;
}

export interface GhSeams {
  /** Runs `gh` with these arguments and returns its exit code. */
  runGh(args: readonly string[]): number;
  readMergingAccount(): MergingAccount;
  say(line: string): void;
  /** Folder that `gh` runs in; the checked copies are written below it. */
  readonly workingFolder: string;
}

/** An argument whose content is a file `gh` reads and sends. */
interface TextFileArgument {
  readonly index: number;
  readonly prefix: string;
  readonly file: string;
}

interface PlannedCall {
  readonly args: readonly string[];
  readonly textFiles: readonly TextFileArgument[];
  readonly isMerge: boolean;
}

function isTextGroup(value: string | undefined): value is TextGroup {
  return TEXT_GROUPS.some((group) => group === value);
}

function requireFileValue(file: string | undefined, option: string): string {
  if (file === undefined || file === '') throw new CommandRefused(`${option} needs a file`);
  if (file === '-') throw new CommandRefused(`${option} from standard input is not checked`);
  return file;
}

/** `gh pr` and `gh issue`: bodies only through --body-file, nothing that bypasses the check. */
function planTextCommand(args: readonly string[]): PlannedCall {
  // gh also accepts options before the subcommand (`pr --repo o/r merge`); requiring the
  // subcommand in second place keeps the merge restrictions from being skipped.
  if (args[1] === undefined || args[1].startsWith('-')) {
    throw new CommandRefused('put the subcommand directly after pr or issue, options after it');
  }
  const isMerge = args[0] === 'pr' && args[1] === 'merge';
  const textFiles: TextFileArgument[] = [];
  for (let index = 2; index < args.length; index += 1) {
    const argument = args[index] ?? '';
    const option = argument.split('=')[0] ?? '';
    const refusal =
      UNCHECKED_TEXT_OPTIONS.get(option) ??
      (isMerge ? REFUSED_MERGE_OPTIONS.get(option) : undefined);
    if (refusal) throw new CommandRefused(`${option} refused: ${refusal}`);
    if (argument === '--body-file' || argument === '-F') {
      textFiles.push({
        index: index + 1,
        prefix: '',
        file: requireFileValue(args[index + 1], argument),
      });
      index += 1;
    } else if (argument.startsWith('--body-file=')) {
      const prefix = '--body-file=';
      textFiles.push({
        index,
        prefix,
        file: requireFileValue(argument.slice(prefix.length), '--body-file'),
      });
    } else if (/^-[^-]./.test(argument)) {
      throw new CommandRefused(
        `${printable(argument.slice(0, 2))}… refused: write short options separately`,
      );
    }
  }
  return { args, textFiles, isMerge };
}

/** `-F key=@file` and `--field key=@file` send the file's content; `@-` is standard input. */
function fieldFile(index: number, prefix: string, field: string): TextFileArgument | undefined {
  const separator = field.indexOf('=');
  if (separator < 0 || field[separator + 1] !== '@') return undefined;
  const filePrefix = `${prefix}${field.slice(0, separator + 2)}`;
  return {
    index,
    prefix: filePrefix,
    file: requireFileValue(field.slice(separator + 2), 'a field from @'),
  };
}

// The options of `gh api`. Every option is known: an unknown one could take the next argument as
// its value and so hide a file argument from this command, or the other way round.
const API_SHORT_OPTIONS: ReadonlyMap<string, string> = new Map([
  ['-X', '--method'],
  ['-H', '--header'],
  ['-q', '--jq'],
  ['-t', '--template'],
  ['-p', '--preview'],
  ['-f', '--raw-field'],
  ['-F', '--field'],
  ['-i', '--include'],
]);
const API_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  '--method',
  '--header',
  '--jq',
  '--template',
  '--preview',
  '--raw-field',
  '--field',
  '--input',
  '--hostname',
  '--cache',
]);
const API_FLAG_OPTIONS: ReadonlySet<string> = new Set([
  '--include',
  '--paginate',
  '--silent',
  '--slurp',
  '--verbose',
]);

/** One option of `gh api` with its value and where the value stands. */
interface ApiOption {
  readonly name: string;
  readonly value: string | undefined;
  readonly valueIndex: number;
  readonly prefix: string;
  readonly consumesNext: boolean;
}

function refuseOption(argument: string): never {
  throw new CommandRefused(
    `${printable(argument.slice(0, 2))}… refused: not a known gh api option, or short options written together`,
  );
}

/** Reads the option at `index`: long with or without `=`, short with a glued or separate value. */
function readApiOption(args: readonly string[], index: number): ApiOption {
  const argument = args[index] ?? '';
  if (argument.startsWith('--')) {
    const separator = argument.indexOf('=');
    const name = separator < 0 ? argument : argument.slice(0, separator);
    if (!API_VALUE_OPTIONS.has(name) && !API_FLAG_OPTIONS.has(name)) refuseOption(argument);
    if (separator >= 0) {
      const prefix = argument.slice(0, separator + 1);
      return {
        name,
        value: argument.slice(separator + 1),
        valueIndex: index,
        prefix,
        consumesNext: false,
      };
    }
    return API_VALUE_OPTIONS.has(name)
      ? { name, value: args[index + 1], valueIndex: index + 1, prefix: '', consumesNext: true }
      : { name, value: undefined, valueIndex: index, prefix: '', consumesNext: false };
  }
  const short = argument.slice(0, 2);
  const name = API_SHORT_OPTIONS.get(short);
  if (name === undefined) refuseOption(argument);
  if (API_FLAG_OPTIONS.has(name)) {
    if (argument.length > 2) refuseOption(argument);
    return { name, value: undefined, valueIndex: index, prefix: '', consumesNext: false };
  }
  if (argument.length === 2) {
    return { name, value: args[index + 1], valueIndex: index + 1, prefix: '', consumesNext: true };
  }
  // gh reads `-Fkey=@file` and `-F=key=@file` alike.
  const prefix = argument.startsWith(`${short}=`) ? `${short}=` : short;
  return {
    name,
    value: argument.slice(prefix.length),
    valueIndex: index,
    prefix,
    consumesNext: false,
  };
}

/** `gh api`: the input file and file fields are checked; every other argument is text. */
function planApiCommand(args: readonly string[]): PlannedCall {
  const textFiles: TextFileArgument[] = [];
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index] ?? '';
    if (argument === '--')
      throw new CommandRefused('-- refused: write the endpoint before options');
    if (!argument.startsWith('-') || argument === '-') continue;
    const option = readApiOption(args, index);
    if (option.consumesNext) {
      if (option.value === undefined || option.value.startsWith('-')) {
        throw new CommandRefused(`${option.name} needs a value that is not an option`);
      }
      index += 1;
    }
    if (option.name === '--input') {
      textFiles.push({
        index: option.valueIndex,
        prefix: option.prefix,
        file: requireFileValue(option.value, '--input'),
      });
    } else if (option.name === '--field') {
      const file = fieldFile(option.valueIndex, option.prefix, option.value ?? '');
      if (file) textFiles.push(file);
    }
  }
  return { args, textFiles, isMerge: false };
}

/** Decides what is sent and which files are text; refuses what this command cannot check. */
export function planCall(args: readonly string[]): PlannedCall {
  const group = args[0];
  if (!isTextGroup(group)) {
    throw new CommandRefused(
      'the first argument must be pr, issue or api: this command sends pull request, issue and API calls only',
    );
  }
  return group === 'api' ? planApiCommand(args) : planTextCommand(args);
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

/** The arguments as `gh` sends them, without the paths of text files (they are not sent). */
function argumentText(plan: PlannedCall): string {
  const fileArguments = new Set(plan.textFiles.map((file) => file.index));
  return plan.args
    .map((argument, index) => {
      if (!fileArguments.has(index)) return argument;
      return plan.textFiles.find((file) => file.index === index)?.prefix ?? '';
    })
    .join('\n');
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
  seams: GhSeams,
): CheckedTexts {
  const contents = plan.textFiles.map((file) => readTextFile(file.file));
  const findings = checkText(searchList, argumentText(plan), 'gh arguments');
  plan.textFiles.forEach((file, index) => {
    const content = contents[index]?.toString('utf8') ?? '';
    findings.push(...checkText(searchList, content, path.basename(file.file)));
  });
  if (plan.isMerge) {
    const name = mergingAuthorName(seams.readMergingAccount());
    // In memory only: the name is never written to a file, not even a temporary one for gitleaks.
    const nameFindings = scanText(searchList, name, '');
    findings.push(
      ...nameFindings.map((finding) => ({
        ...finding,
        place: 'merging account display name',
        name: undefined,
      })),
    );
  }
  return { findings, contents };
}

/**
 * Writes the checked bytes into a folder of this command below the working folder and points the
 * arguments at them with a relative path. Should `gh` ever read such an argument as text rather
 * than as a file name, it carries only this short relative path, never a host path.
 */
function sendCheckedCopies(plan: PlannedCall, contents: readonly Buffer[], seams: GhSeams): number {
  const folder = mkdtempSync(path.join(seams.workingFolder, COPY_FOLDER_PREFIX));
  try {
    const args = [...plan.args];
    plan.textFiles.forEach((file, index) => {
      const copy = path.join(folder, `text-${index}`);
      writeFileSync(copy, contents[index] ?? Buffer.alloc(0));
      args[file.index] = `${file.prefix}${path.relative(seams.workingFolder, copy)}`;
    });
    return seams.runGh(args);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Checks every text of the call and runs `gh` only when all are clean. */
export function runCheckedGh(
  args: readonly string[],
  searchList: SearchList,
  seams: GhSeams,
): number {
  const plan = planCall(args);
  const { findings, contents } = checkPlannedTexts(searchList, plan, seams);
  if (findings.length > 0) {
    const names = new NamePrinter(searchList);
    for (const finding of findings) seams.say(formatFinding(finding, names));
    seams.say(
      `${findings.length} finding(s), nothing sent${plan.isMerge ? ', merge refused' : ''}`,
    );
    return EXIT_FINDINGS;
  }
  return sendCheckedCopies(plan, contents, seams);
}

function say(line: string): void {
  process.stderr.write(`${TAG}: ${line}\n`);
}

// No terminal on standard input: `gh` never prompts for text that would bypass the check.
const GH_ENVIRONMENT: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1' };

function runGh(args: readonly string[]): number {
  const result = spawnSync('gh', args, {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: GH_ENVIRONMENT,
    windowsHide: true,
  });
  if (result.error) {
    throw new HookBlocked(
      `gh could not run (${(result.error as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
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

/** The host of the repository `gh pr merge` targets from this checkout. */
function readMergeHost(): string {
  const variable = MERGE_TARGET_VARIABLES.find((name) => process.env[name]);
  if (variable) throw new CommandRefused(`merge refused while ${variable} is set`);
  try {
    return new URL(readGh(['repo', 'view', '--json', 'url', '--jq', '.url'], 'merge target').trim())
      .hostname;
  } catch (error) {
    if (error instanceof HookBlocked) throw error;
    throw new HookBlocked('merge target unknown (unexpected gh repo view output)');
  }
}

/**
 * Reads name and login of the account on the merge target's host; the output is kept in memory,
 * never printed.
 */
function readMergingAccount(): MergingAccount {
  const output = readGh(['api', '--hostname', readMergeHost(), 'user'], 'merging account');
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
  return runCheckedGh(args, loadSearchListFromGit(), {
    runGh,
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
