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
import { tmpdir } from 'node:os';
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
]);

// Short options of `gh api` that take a value and may carry it glued (`-XPOST`). Any other glued
// short option is a cluster such as `-iF`, whose value-taking option would be missed.
const API_VALUE_SHORT_OPTIONS: ReadonlySet<string> = new Set([
  '-f',
  '-F',
  '-X',
  '-H',
  '-q',
  '-t',
  '-p',
]);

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

/** `gh api`: the input file and file fields are checked; every other argument is text. */
function planApiCommand(args: readonly string[]): PlannedCall {
  const textFiles: TextFileArgument[] = [];
  const add = (file: TextFileArgument | undefined): void => {
    if (file) textFiles.push(file);
  };
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index] ?? '';
    if (argument === '--input') {
      textFiles.push({
        index: index + 1,
        prefix: '',
        file: requireFileValue(args[index + 1], '--input'),
      });
      index += 1;
    } else if (argument.startsWith('--input=')) {
      textFiles.push({
        index,
        prefix: '--input=',
        file: requireFileValue(argument.slice(8), '--input'),
      });
    } else if (argument === '-F' || argument === '--field') {
      add(fieldFile(index + 1, '', args[index + 1] ?? ''));
      index += 1;
    } else if (argument.startsWith('--field=')) {
      add(fieldFile(index, '--field=', argument.slice(8)));
    } else if (argument.startsWith('-F')) {
      // gh reads `-Fkey=@file` and `-F=key=@file` alike.
      const prefix = argument.startsWith('-F=') ? '-F=' : '-F';
      add(fieldFile(index, prefix, argument.slice(prefix.length)));
    } else if (/^-[^-]./.test(argument) && !API_VALUE_SHORT_OPTIONS.has(argument.slice(0, 2))) {
      throw new CommandRefused(
        `${printable(argument.slice(0, 2))}… refused: write short options separately`,
      );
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

/** Writes the checked bytes into a folder of this command and points the arguments at them. */
function sendCheckedCopies(plan: PlannedCall, contents: readonly Buffer[], seams: GhSeams): number {
  const folder = mkdtempSync(path.join(tmpdir(), 'temrax-checked-gh-'));
  try {
    const args = [...plan.args];
    plan.textFiles.forEach((file, index) => {
      const copy = path.join(folder, `text-${index}`);
      writeFileSync(copy, contents[index] ?? Buffer.alloc(0));
      args[file.index] = `${file.prefix}${copy}`;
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

/** Reads name and login of the logged-in account; the output is kept in memory, never printed. */
function readMergingAccount(): MergingAccount {
  const result = spawnSync('gh', ['api', 'user'], {
    encoding: 'utf8',
    env: GH_ENVIRONMENT,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new HookBlocked('merging account unknown (gh api user failed)');
  }
  try {
    const account = JSON.parse(result.stdout) as { name?: unknown; login?: unknown };
    const name = typeof account.name === 'string' ? account.name : '';
    if (typeof account.login !== 'string' || account.login === '') throw new Error('no login');
    return { name, login: account.login };
  } catch {
    throw new HookBlocked('merging account unknown (unexpected gh api user output)');
  }
}

function main(args: readonly string[]): number {
  requireGitleaks();
  return runCheckedGh(args, loadSearchListFromGit(), { runGh, readMergingAccount, say });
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
