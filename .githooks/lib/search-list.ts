// The search list: a general part that lives in this repository and an optional private part on
// the author's host. The private part is named by the local Git key `temrax.privateCheck`; its
// folder may also hold a `general.txt` and an `exceptions.txt` in the same format.
//
// Rule format, one per line: `<class> <flags> <pattern>`; flags `i` (case-insensitive) or `-`;
// the pattern is a JavaScript regular expression matched per line. `#` starts a comment line.
// Exception format: `<word> <reason>`; the word must equal the full text of a general match.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { HookBlocked, gitConfigValue } from './process.ts';

export const PRIVATE_CHECK_KEY = 'temrax.privateCheck';
export const PUBLIC_LIST_FOLDER = path.join(import.meta.dirname, '..', 'lists');

const GENERAL_FILE = 'general.txt';
const EXCEPTIONS_FILE = 'exceptions.txt';
const RULE_LINE = /^(\S+)\s+([i-])\s+(.+)$/;
const EXCEPTION_LINE = /^(\S+)\s+\S.*$/;

/** Private rules never take exceptions; general rules do. */
export type RuleKind = 'private' | 'general';

export interface SearchRule {
  readonly list: string;
  readonly line: number;
  readonly ruleClass: string;
  readonly kind: RuleKind;
  readonly pattern: RegExp;
}

export interface SearchList {
  readonly rules: readonly SearchRule[];
  readonly exceptions: ReadonlySet<string>;
  readonly privatePartActive: boolean;
}

/** A hit names list, rule and place, never the matched text. */
export interface Finding {
  readonly list: string;
  readonly rule: string;
  readonly ruleClass: string;
  readonly place: string;
  readonly name?: string;
  readonly line?: number;
}

export interface SearchListSources {
  readonly publicFolder: string;
  /** Path named by `temrax.privateCheck`; undefined when the key is not set. */
  readonly privateFile: string | undefined;
}

function isMeaningful(line: string): boolean {
  return line !== '' && !line.startsWith('#');
}

// Private lists are reported under fixed labels: a file name may itself be a private word.
const PRIVATE_LIST = 'private list';
const PRIVATE_GENERAL_LIST = 'private general list';
const PRIVATE_EXCEPTIONS = 'private exceptions';

/** Reads a list; `label` is what messages show, never the file name of a private list. */
function readListFile(file: string, label: string, required: boolean): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    if (!required && code === 'ENOENT') return undefined;
    throw new HookBlocked(`${label} missing or unreadable (${code})`);
  }
}

export function parseRules(text: string, list: string, kind: RuleKind): SearchRule[] {
  const rules: SearchRule[] = [];
  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!isMeaningful(line)) return;
    const parts = RULE_LINE.exec(line);
    if (!parts) throw new HookBlocked(`${list} line ${index + 1} is malformed`);
    const [, ruleClass = '', flags, source = ''] = parts;
    let pattern: RegExp;
    try {
      pattern = new RegExp(source, flags === 'i' ? 'gi' : 'g');
    } catch {
      throw new HookBlocked(`${list} line ${index + 1} is not a valid pattern`);
    }
    rules.push({ list, line: index + 1, ruleClass, kind, pattern });
  });
  if (rules.length === 0) throw new HookBlocked(`${list} has no rules`);
  return rules;
}

/** Every exception carries a reason; a line without one is malformed. */
export function parseExceptions(text: string, list: string): Set<string> {
  const words = new Set<string>();
  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!isMeaningful(line)) return;
    const parts = EXCEPTION_LINE.exec(line);
    if (!parts || parts[1] === undefined) {
      throw new HookBlocked(`${list} line ${index + 1} has no reason`);
    }
    words.add(parts[1]);
  });
  return words;
}

function readOptionalExceptions(file: string, label: string): Set<string> {
  const text = readListFile(file, label, false);
  return text === undefined ? new Set() : parseExceptions(text, label);
}

/** A configured private list is required. Its two sibling files are optional. */
export function loadSearchList(sources: SearchListSources): SearchList {
  const generalFile = path.join(sources.publicFolder, GENERAL_FILE);
  const rules = parseRules(
    readListFile(generalFile, GENERAL_FILE, true) ?? '',
    GENERAL_FILE,
    'general',
  );
  if (sources.privateFile === undefined) {
    return { rules, exceptions: new Set(), privatePartActive: false };
  }
  if (sources.privateFile === '') {
    throw new HookBlocked(`${PRIVATE_CHECK_KEY} is set but empty`);
  }
  const privateFolder = path.dirname(sources.privateFile);
  const privateRules = readListFile(sources.privateFile, PRIVATE_LIST, true) ?? '';
  rules.push(...parseRules(privateRules, PRIVATE_LIST, 'private'));
  const generalSibling = path.join(privateFolder, GENERAL_FILE);
  const privateGeneral = readListFile(generalSibling, PRIVATE_GENERAL_LIST, false);
  if (privateGeneral !== undefined) {
    rules.push(...parseRules(privateGeneral, PRIVATE_GENERAL_LIST, 'general'));
  }
  const exceptions = readOptionalExceptions(
    path.join(privateFolder, EXCEPTIONS_FILE),
    PRIVATE_EXCEPTIONS,
  );
  return { rules, exceptions, privatePartActive: true };
}

/** The search list for the repository at `cwd`: the general part plus the private part if named. */
export function loadSearchListFromGit(cwd?: string): SearchList {
  return loadSearchList({
    publicFolder: PUBLIC_LIST_FOLDER,
    privateFile: gitConfigValue(PRIVATE_CHECK_KEY, cwd),
  });
}

interface PublicField {
  line: number;
  start: number;
  end: number;
}

/** Locate only the literal public login in the root approver field. Replacing that token
 * must change the parsed field, so a nested value or ignored duplicate cannot stand in for it. */
function ownApprover(text: string): PublicField | undefined {
  const address = gitConfigValue('user.email') ?? '';
  const login = /^(?:[0-9]+\+)?([a-z0-9][a-z0-9-]{0,38})@users\.noreply\.github\.com$/iu.exec(
    address,
  )?.[1];
  if (!login) return undefined;
  const sole = (raw: string): unknown => {
    const list: unknown = JSON.parse(raw)?.mergeGovernance?.approvers;
    return Array.isArray(list) && list.length === 1 ? list[0] : undefined;
  };
  try {
    const account = sole(text);
    if (
      typeof account !== 'string' ||
      !/^[a-zA-Z0-9-]+$/u.test(account) ||
      account.toLowerCase() !== login.toLowerCase()
    )
      return undefined;
    const token = JSON.stringify(account);
    const at = text.indexOf(token);
    if (
      at < 0 ||
      at !== text.lastIndexOf(token) ||
      sole(text.slice(0, at) + 'null' + text.slice(at + token.length)) !== null
    )
      return undefined;
    const start = at - text.lastIndexOf('\n', at);
    return { line: text.slice(0, at).split('\n').length - 1, start, end: start + account.length };
  } catch {
    return undefined;
  }
}

function ruleHitsLine(
  rule: SearchRule,
  line: string,
  exceptions: ReadonlySet<string>,
  field?: PublicField,
): boolean {
  rule.pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = rule.pattern.exec(line)) !== null) {
    const word = match[0];
    if (
      rule.kind === 'private' &&
      field &&
      word &&
      match.index >= field.start &&
      match.index + word.length <= field.end
    )
      continue;
    if (rule.kind === 'private' || !word || !exceptions.has(word)) return true;
  }
  return false;
}

/** Scans text line by line; returns one finding per rule and line. */
export function scanText(
  searchList: SearchList,
  text: string,
  place: string,
  name?: string,
): Finding[] {
  return scanLines(searchList, text, place, name);
}

/** Only Git blobs can use the public field. Text supplied to a platform command never qualifies. */
export function scanBlob(
  searchList: SearchList,
  text: string,
  place: string,
  name: string,
  mode: string,
): Finding[] {
  const field =
    searchList.privatePartActive && mode === '100644' && name === 'temrax.config.json'
      ? ownApprover(text)
      : undefined;
  return scanLines(searchList, text, place, name, field);
}

function scanLines(
  searchList: SearchList,
  text: string,
  place: string,
  name?: string,
  field?: PublicField,
): Finding[] {
  const findings: Finding[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const rule of searchList.rules) {
      if (
        !ruleHitsLine(rule, line, searchList.exceptions, field?.line === index ? field : undefined)
      )
        continue;
      findings.push({
        list: rule.list,
        rule: `rule line ${rule.line}`,
        ruleClass: rule.ruleClass,
        place,
        name,
        line: index + 1,
      });
    }
  });
  return findings;
}
