// Temrax Git hooks. Node only, no dependencies; the entry files next to this one call it.
//
//   temrax-hook.ts pre-commit | pre-merge-commit
//   temrax-hook.ts commit-msg <message file>
//   temrax-hook.ts pre-push <remote name> <destination>        (ref updates on standard input)
//   temrax-hook.ts check-text <file>
//   temrax-hook.ts scan-history <revision>...
//
// Checks: gitleaks (Z0) and the search list (lists/general.txt, lists/exceptions.txt, plus the
// private part named by the Git key `temrax.privateCheck`). Exit codes: 0 clean, 1 findings,
// 2 blocked because a precondition failed (missing gitleaks, list or private part, unreadable
// input, failing git) or because of an internal error. The path closes in every doubtful case.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  bringsJobIdRecords,
  checkHistory,
  checkMessageText,
  checkPush,
  checkStagedChanges,
  checkText,
  loadRecordReader,
} from './lib/checks.ts';
import { requireGitleaks } from './lib/gitleaks.ts';
import { HookBlocked } from './lib/process.ts';
import { NamePrinter, formatFinding, printable, say } from './lib/report.ts';
import { loadSearchListFromGit, type Finding, type SearchList } from './lib/search-list.ts';

const EXIT_CLEAN = 0;
const EXIT_FINDINGS = 1;
const EXIT_BLOCKED = 2;

const COMMANDS = [
  'pre-commit',
  'pre-merge-commit',
  'commit-msg',
  'pre-push',
  'check-text',
  'scan-history',
] as const;
type Command = (typeof COMMANDS)[number];

function isCommand(value: string | undefined): value is Command {
  return COMMANDS.some((command) => command === value);
}

function readInputFile(file: string | undefined, what: string): string {
  if (!file) throw new HookBlocked(`${what} file missing from the arguments`);
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw new HookBlocked(
      `${what} unreadable (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
}

function readStandardInput(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch (error) {
    throw new HookBlocked(
      `pre-push input unreadable (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
}

async function runCommand(
  command: Command,
  args: readonly string[],
  searchList: SearchList,
): Promise<Finding[]> {
  switch (command) {
    case 'pre-commit':
    case 'pre-merge-commit':
      return checkStagedChanges(searchList);
    case 'commit-msg':
      return checkMessageText(searchList, readInputFile(args[0], 'commit message'));
    case 'pre-push': {
      const input = readStandardInput();
      // The record reader is loaded only for a push that brings verdicts or role results; without
      // it nothing is exempt.
      const reader = bringsJobIdRecords(input) ? await loadRecordReader() : null;
      return checkPush(searchList, args[1] ?? '', input, reader);
    }
    case 'check-text':
      return checkText(searchList, readInputFile(args[0], 'text'), path.basename(args[0] ?? ''));
    case 'scan-history':
      return checkHistory(searchList, args);
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!isCommand(command)) throw new HookBlocked(`unknown command ${command ?? '(none)'}`);
  requireGitleaks();
  const searchList = loadSearchListFromGit();
  const findings = await runCommand(command, args, searchList);
  if (findings.length > 0) {
    const names = new NamePrinter(searchList);
    for (const finding of findings) say(formatFinding(finding, names));
    say(`${command}: ${findings.length} finding(s), blocked`);
    return EXIT_FINDINGS;
  }
  if (command === 'check-text' || command === 'scan-history') {
    const part = searchList.privatePartActive ? 'general and private part' : 'general part only';
    say(`${command}: clean (${part})`);
  }
  return EXIT_CLEAN;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof HookBlocked) {
    say(`blocked (fail closed): ${printable(error.message)}`);
  } else {
    say(`blocked (fail closed): internal error ${error instanceof Error ? error.name : 'unknown'}`);
  }
  process.exitCode = EXIT_BLOCKED;
}
