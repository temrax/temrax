// Counter-test for the squash suffix with an oracle written from the package text alone, without
// regular expressions: "the subject line's trailing GitHub squash suffix ` (#<digits>)` is not
// checked against the pull request number class; exactly that form, at the end of line 1 only,
// once; everything else stays checked." The class itself reads `#` and three or four digits that
// end at a word boundary. Rules read the unchanged line, and only a match wholly inside the suffix
// is exempt; a context rule (five digits before a space) checks that the suffix changes nothing
// around other matches. Messages are generated from a fixed seed, so a failure repeats.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { scanCommitMessage } from '../lib/checks.ts';
import { PUBLIC_LIST_FOLDER, loadSearchList, parseRules } from '../lib/search-list.ts';

const HASH = String.fromCharCode(35);

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9';
}

function isWordChar(char: string | undefined): boolean {
  if (char === undefined) return false;
  return (
    isDigit(char) || (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '_'
  );
}

/** Where a rule matches in one line: the start of each match. */
type Matcher = (line: string) => number[];

/** The public class: `#`, then three or four digits, then no word char. */
const publicNumber: Matcher = (line) => {
  const starts: number[] = [];
  for (let start = 0; start < line.length; start += 1) {
    if (line[start] !== HASH) continue;
    let end = start + 1;
    while (isDigit(line[end])) end += 1;
    const count = end - start - 1;
    // A run of three or four digits ends at a boundary; a longer run has none after digit 3 or 4.
    if ((count === 3 || count === 4) && !isWordChar(line[end])) starts.push(start);
  }
  return starts;
};

/** A context rule as a private list may hold one: `#`, exactly five digits, then a space. */
const fiveDigitsBeforeSpace: Matcher = (line) => {
  const starts: number[] = [];
  for (let start = 0; start + 6 < line.length; start += 1) {
    if (line[start] !== HASH) continue;
    let digits = 0;
    while (digits < 5 && isDigit(line[start + 1 + digits])) digits += 1;
    if (digits === 5 && line[start + 6] === ' ') starts.push(start);
  }
  return starts;
};

/** Where one trailing ` (#<digits>)` starts on line 1 (digits without a leading zero), or -1. */
function suffixStart(subject: string): number {
  if (!subject.endsWith(')')) return -1;
  const open = subject.lastIndexOf(` (${HASH}`);
  if (open === -1) return -1;
  const digits = subject.slice(open + 3, subject.length - 1);
  if (digits.length === 0 || digits.startsWith('0')) return -1;
  for (const char of digits) if (!isDigit(char)) return -1;
  return open;
}

/** Lines with a match of the rule that does not lie wholly inside the suffix of line 1. */
function oracleLines(message: string, matcher: Matcher = publicNumber): number[] {
  const lines = message.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const exemptFrom = suffixStart(lines[0] ?? '');
  return lines.flatMap((line, index) => {
    const starts = matcher(line).filter(
      (start) => index > 0 || exemptFrom < 0 || start < exemptFrom,
    );
    return starts.length > 0 ? [index + 1] : [];
  });
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'Fix',
  ' the scan',
  ' ',
  '  ',
  '(',
  ')',
  HASH,
  '1',
  '10',
  '100',
  '0100',
  '1000',
  '12345',
  `${HASH}12345`,
  '7',
  ' (',
  ') ',
  '.',
  'a',
  '_',
  String.fromCharCode(233),
  ' again',
];

function generate(random: () => number): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const piece = (): string => pick(PIECES);
  const digits = (): string => pick(['1', '99', '100', '101', '1234', '9999', '10000', '0100']);
  const suffix = (): string => ` (${HASH}${digits()})`;
  const text = (length: number): string => Array.from({ length }, piece).join('');
  let subject = text(Math.floor(random() * 5));
  const suffixes = Math.floor(random() * 3);
  for (let count = 0; count < suffixes; count += 1) subject += suffix();
  if (random() < 0.3) subject += text(1 + Math.floor(random() * 2));
  const newline = random() < 0.2 ? '\r\n' : '\n';
  const body: string[] = [];
  const bodyLines = Math.floor(random() * 3);
  for (let count = 0; count < bodyLines; count += 1) {
    body.push(random() < 0.4 ? text(1 + Math.floor(random() * 3)) + suffix() : text(3));
  }
  return [subject, ...(body.length > 0 ? ['', ...body] : [])].join(newline) + newline;
}

test('the scan agrees with the oracle on generated messages', () => {
  const publicList = loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile: undefined });
  const list = {
    ...publicList,
    rules: [
      ...publicList.rules,
      ...parseRules('Z10 - #[0-9]{5}(?= )\n', 'private list', 'private'),
    ],
  };
  const random = seededRandom(20261206);
  let accepted = 0;
  let refused = 0;
  let contextHits = 0;
  for (let round = 0; round < 3000; round += 1) {
    const message = generate(random);
    const findings = scanCommitMessage(list, message, 'message');
    const linesOf = (listName: string) =>
      findings
        .filter((finding) => finding.ruleClass === 'Z10' && finding.list === listName)
        .map((finding) => finding.line);
    const expected = oracleLines(message);
    const expectedContext = oracleLines(message, fiveDigitsBeforeSpace);
    assert.deepEqual(linesOf('general.txt'), expected, JSON.stringify(message));
    assert.deepEqual(linesOf('private list'), expectedContext, JSON.stringify(message));
    if (expected.length === 0) accepted += 1;
    else refused += 1;
    if (expectedContext.includes(1) && suffixStart(message.split('\n')[0] ?? '') >= 0) {
      contextHits += 1;
    }
  }
  // Both outcomes are well represented, and the context rule meets a suffix often enough.
  assert.ok(accepted > 300, `accepted ${accepted}`);
  assert.ok(refused > 300, `refused ${refused}`);
  assert.ok(contextHits > 20, `context hits beside a suffix ${contextHits}`);
});

test('the oracle reads the package text: hand-picked pairs', () => {
  const suffix = ` (${HASH}100)`;
  assert.deepEqual(oracleLines(`Subject${suffix}`), []);
  assert.deepEqual(oracleLines(`Subject${suffix}${suffix}`), [1]);
  assert.deepEqual(oracleLines(`Subject${suffix} more`), [1]);
  assert.deepEqual(oracleLines(`Sub${suffix}ject`), [1]);
  assert.deepEqual(oracleLines(`Subject\n\nBody${suffix}`), [3]);
});
