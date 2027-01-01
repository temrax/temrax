// `findingLines` lists the findings `countFindings` counts, and deriving the counts from it changes
// no count: a frozen copy of the counting rule as it stood before the list existed is the
// reference, run over every answer text of the router's and the CLI's tests.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { countFindings, findingLines, findingPlace } from '../src/index.ts';
import type { FindingCounts } from '../src/index.ts';

// ---- The reference: the counting rule before `findingLines`, copied unchanged ----
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
function proseLines(text: string): string[] {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/u)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    kept.push(line);
  }
  return kept;
}
const FIELD_FINDING =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?FINDING(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\[?(blocker|major|minor)\]?(?:\*\*|__)?\s*\|/iu;
const LOCATION =
  '(?:`[^\\s`]+(?::\\d+(?:-\\d+)?|\\.(?:png|jpe?g|webp))`|\\[[^\\s\\]]+(?::\\d+(?:-\\d+)?|\\.(?:png|jpe?g|webp))\\]\\([^\\s)]+\\)|[^\\s`]+(?::\\d+(?:-\\d+)?|\\.(?:png|jpe?g|webp),?))';
const FINDING = new RegExp(
  `^\\s*(?:(?:[-*+]|\\d{1,3}[.)])\\s+)?(?:\\*\\*|__)?\\[?(blocker|major|minor)\\]?(?:\\*\\*|__)?:?\\s+${LOCATION}(?=\\s|$)`,
  'iu',
);
function referenceCounts(text: string | null): FindingCounts {
  const counts = { blocker: 0, major: 0, minor: 0 };
  for (const line of proseLines(text ?? '')) {
    const severity = (FIELD_FINDING.exec(line) ?? FINDING.exec(line))?.[1]?.toLowerCase() as
      keyof FindingCounts | undefined;
    if (severity) counts[severity] += 1;
  }
  return counts;
}

// Every TypeScript file below a test folder: the answers the router's and the CLI's tests send.
function testTexts(): { readonly file: string; readonly text: string }[] {
  const roots = ['../../router/test', '../../cli/test'].map((part) =>
    join(import.meta.dirname, part),
  );
  const texts: { file: string; text: string }[] = [];
  for (const root of roots)
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }))
      if (entry.isFile() && entry.name.endsWith('.ts')) {
        const file = join(entry.parentPath, entry.name);
        texts.push({ file, text: readFileSync(file, 'utf8') });
      }
  return texts;
}

// The string literals of a source text with their common escapes read: the answers as the tests
// write them, one literal per line of a joined answer.
const LITERAL = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/gu;
const ESCAPE = /\\(.)/gu;
const unescape = (body: string) =>
  body.replace(ESCAPE, (_, char: string) => (char === 'n' ? '\n' : char === 'r' ? '\r' : char));
function literals(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .flatMap((line) => [...line.matchAll(LITERAL)].map((m) => unescape(m[2]!)));
}

const sum = (counts: FindingCounts) => counts.blocker + counts.major + counts.minor;

test('the counts derived from findingLines equal the earlier rule over every test answer text', () => {
  const texts = testTexts();
  assert.ok(texts.length > 20, 'the test folders were found');
  let findings = 0;
  for (const { file, text } of texts) {
    const strings = literals(text);
    // The whole source and the joined literals, with their fences, and each literal on its own.
    for (const sample of [text, strings.join('\n'), ...strings]) {
      const expected = referenceCounts(sample);
      assert.deepEqual(countFindings(sample), expected, file);
      const lines = findingLines(sample);
      assert.equal(lines.length, sum(expected), file);
      findings += lines.length;
    }
  }
  assert.ok(findings > 0, 'the texts hold findings');
  assert.deepEqual(countFindings(null), referenceCounts(null));
  assert.deepEqual(findingLines(null), []);
});

test('findingLines names each finding with its severity and line, in answer order', () => {
  const answer = [
    'VERDICT: REQUEST_CHANGES',
    'FINDING: major | in-scope | T3 | src/qa.ts:12 | evidence | change',
    '```',
    'FINDING: blocker | in-scope | quoted | src/x.ts:1 | inside a fence | none',
    '```',
    '- FINDING: **MINOR** | out-of-scope | other | README.md:3 | evidence | change',
    'FINDING: none',
    '**BLOCKER** src/a.ts:12 x - y',
  ].join('\r\n');
  assert.deepEqual(findingLines(answer), [
    {
      severity: 'major',
      line: 'FINDING: major | in-scope | T3 | src/qa.ts:12 | evidence | change',
    },
    {
      severity: 'minor',
      line: '- FINDING: **MINOR** | out-of-scope | other | README.md:3 | evidence | change',
    },
    { severity: 'blocker', line: '**BLOCKER** src/a.ts:12 x - y' },
  ]);
  assert.deepEqual(countFindings(answer), { blocker: 1, major: 1, minor: 1 });
});

test('every form of a finding names its place by the rule that recognizes the finding', () => {
  const places = [
    ['FINDING: major | example.ts:1 | reason | more', 'example.ts:1'],
    [
      '- **FINDING**: **[blocker]** | app/[id]/(shop)/page.ts:12 | reason',
      'app/[id]/(shop)/page.ts:12',
    ],
    ['__FINDING__: __minor__|`src/a b.ts:3`| reason', 'src/a b.ts:3'],
    ['FINDING: major | [src/a.ts:4](src/a.ts) | reason', 'src/a.ts:4'],
    ['finding: minor | the whole change | reason', 'the whole change'],
    ['FINDING: major |', null],
    ['major app/[id]/page.ts:3-9 reason | more', 'app/[id]/page.ts:3-9'],
    ['2. [major]: `src/b.ts:5` reason', 'src/b.ts:5'],
    ['* __minor__ [src/a.ts:4](src/a.ts) reason', 'src/a.ts:4'],
    ['minor shots/page.png, reason', 'shots/page.png'],
  ] as const;
  for (const [line, place] of places) {
    assert.equal(findingLines(line).length, 1, line);
    assert.equal(findingPlace(line), place, line);
  }
  assert.equal(findingPlace('Major: none'), null);
});
