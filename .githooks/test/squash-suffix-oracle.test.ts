// Counter-test for the squash suffix with an oracle written from the package text alone, without
// regular expressions: "the subject line's trailing GitHub squash suffix ` (#<digits>)` is not
// checked against the pull request number class; exactly that form, at the end of line 1 only,
// once; everything else stays checked." The class itself reads `#` and three or four digits that
// end at a word boundary. Messages are generated from a fixed seed, so a failure repeats.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { scanCommitMessage } from '../lib/checks.ts';
import { PUBLIC_LIST_FOLDER, loadSearchList } from '../lib/search-list.ts';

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

/** The pull request number class on one line: `#`, then three or four digits, then no word char. */
function lineHasNumber(line: string): boolean {
  for (let start = 0; start < line.length; start += 1) {
    if (line[start] !== HASH) continue;
    let end = start + 1;
    while (isDigit(line[end])) end += 1;
    const count = end - start - 1;
    // A run of three or four digits ends at a boundary; a longer run has none after digit 3 or 4.
    if ((count === 3 || count === 4) && !isWordChar(line[end])) return true;
  }
  return false;
}

/** Line 1 without one trailing ` (#<digits>)`, digits as GitHub numbers them (no leading zero). */
function withoutOneSuffix(subject: string): string {
  if (!subject.endsWith(')')) return subject;
  const open = subject.lastIndexOf(` (${HASH}`);
  if (open === -1) return subject;
  const digits = subject.slice(open + 3, subject.length - 1);
  if (digits.length === 0 || digits.startsWith('0')) return subject;
  for (const char of digits) if (!isDigit(char)) return subject;
  return subject.slice(0, open);
}

function oracleLines(message: string): number[] {
  const lines = message.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  lines[0] = withoutOneSuffix(lines[0] ?? '');
  return lines.flatMap((line, index) => (lineHasNumber(line) ? [index + 1] : []));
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
  const list = loadSearchList({ publicFolder: PUBLIC_LIST_FOLDER, privateFile: undefined });
  const random = seededRandom(20261206);
  let accepted = 0;
  let refused = 0;
  for (let round = 0; round < 3000; round += 1) {
    const message = generate(random);
    const actual = scanCommitMessage(list, message, 'message')
      .filter((finding) => finding.ruleClass === 'Z10')
      .map((finding) => finding.line);
    const expected = oracleLines(message);
    assert.deepEqual(actual, expected, JSON.stringify(message));
    if (expected.length === 0) accepted += 1;
    else refused += 1;
  }
  // Both outcomes are well represented, so the agreement is not trivial.
  assert.ok(accepted > 300, `accepted ${accepted}`);
  assert.ok(refused > 300, `refused ${refused}`);
});

test('the oracle reads the package text: hand-picked pairs', () => {
  const suffix = ` (${HASH}100)`;
  assert.deepEqual(oracleLines(`Subject${suffix}`), []);
  assert.deepEqual(oracleLines(`Subject${suffix}${suffix}`), [1]);
  assert.deepEqual(oracleLines(`Subject${suffix} more`), [1]);
  assert.deepEqual(oracleLines(`Sub${suffix}ject`), [1]);
  assert.deepEqual(oracleLines(`Subject\n\nBody${suffix}`), [3]);
});
