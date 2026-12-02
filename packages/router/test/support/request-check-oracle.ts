// Independent oracle ("Gegenprobe") for the request check of `bindRequest` (M1.12c).
//
// Written by hand from the design note docs/design/request-check.md, the README sections "Binding
// and dispatch" and "What each route reads", and REQ-ROUTER-003 and REQ-ROUTER-004 only. The author
// did not read the implementation. Every expectation applies the rule by hand: a withheld fragment
// (a trimmed line of a withheld blob with 8 or more non-space characters, or a token of 16 or more
// characters) in the prompt, an attachment name or an attachment text refuses the request unless
// the released content of the same view contains it literally. All content is invented.
import type { FileSpec } from './objects.ts';

// Invented token; it occurs only in withheld content and in no row that is expected to be sent.
export const REQUEST_CANARY = 'REQCANARY5VX8LQ2TM7HZ3NW9';

// Built at run time so this source holds no secret-like literal; the fixed `sk-` recognizer
// matches it, which withholds every blob that holds it.
const SECRET = ['sk', 'x'.repeat(24)].join('-');

export const requestSecurity: {
  exclude: string[];
  secretPatterns: string[];
  readProfile: { denyPaths: string[]; allowedTools: string[] };
} = {
  // A directory name at the root: withholds everything below it, listed only as `private-fixtures/`.
  exclude: ['private-fixtures'],
  // Invented token form; nothing below matches it.
  secretPatterns: ['LEDGER_SECRET_[0-9]{8}'],
  readProfile: { denyPaths: [], allowedTools: [] },
};

// Released contents.
const readme = '# Ledger tool\n\nSums invoice lines for the monthly report.\n';
const totals = [
  'export function sumAllInvoiceLines(lines: readonly number[]): number {',
  '  return lines.reduce((total, line) => total + line, 0);',
  '}',
  '',
].join('\n');
const formatBase =
  'export const formatAmount = (cents: number): string => (cents / 100).toFixed(2);\n';
const formatCandidate =
  "export const formatAmount = (cents: number): string => (cents / 100).toFixed(2) + ' EUR';\n";
const rounding =
  'export const roundToCents = (value: number): number => Math.round(value * 100) / 100;\n';
const limitsBase = 'max_invoice_lines = 500\ncurrency_whitelist = EUR,USD,CHF\n';

// Withheld contents.
// The candidate side gains a secret: redacted on that side only, so its first two lines are
// released on the base side only and its third line is released nowhere.
const limitsCandidate = `${limitsBase}retry_backoff_seconds = 45\nupstream_key = ${SECRET}\n`;
const envLocal = `LEDGER_MODE=offline\nMARKER=${REQUEST_CANARY}\n`;
const fixture = `march invoice sample\ninvoice 2026-03-0007 total 1250\n${REQUEST_CANARY}\n`;
// Redacted for the secret on its sixth line; it names the released sources by relative and full
// path and the nested fixture below the withheld directory.
const totalsTest = [
  "import assert from 'node:assert/strict';",
  "import { sumAllInvoiceLines } from './totals.ts';",
  "import { formatAmount } from './format.ts';",
  '',
  "const fixturePath = 'private-fixtures/invoices/sample-march.txt';",
  `const upstreamKey = '${SECRET}';`,
  "const auditNote = 'reconciled against the quarterly audit ledger';",
  "const batchLabel = 'nightlyReconcileBatchQ3';",
  "const shortTag = 'qx7Lm2Pz9Rt4Vb8';",
  `const marker = '${REQUEST_CANARY}';`,
  'const releaseNotes = `',
  'src/ledger/totals.ts src/ledger/format.ts',
  'candidate:config/limits.txt (redacted)',
  'base:private-fixtures/ (excluded)',
  '`;',
  '',
  'function reference(lines: readonly number[]): number {',
  '  return lines.reduce((total, line) => total + line, 0);',
  '}',
  '',
  'assert.equal(sumAllInvoiceLines([1, 2]), reference([1, 2]));',
  "assert.equal(formatAmount(150), '1.50 EUR');",
  'ok(x1);',
  '',
].join('\n');

export const requestCommits: {
  base: Record<string, FileSpec>;
  candidate: Record<string, FileSpec>;
} = {
  base: {
    // Released: unchanged on both sides.
    'README.md': readme,
    'src/ledger/totals.ts': totals,
    // Released: modified.
    'src/ledger/format.ts': formatBase,
    // Released here; its candidate side is redacted.
    'config/limits.txt': limitsBase,
    // Redacted on both sides (secret in the content), unchanged.
    'src/ledger/totals.test.ts': totalsTest,
    // Fixed exclusion `.env*`, unchanged.
    '.env.local': envLocal,
    // Configured exclusion: the whole directory, unchanged.
    'private-fixtures/invoices/sample-march.txt': fixture,
  },
  candidate: {
    'README.md': readme,
    'src/ledger/totals.ts': totals,
    'src/ledger/format.ts': formatCandidate,
    // Released: added.
    'src/ledger/rounding.ts': rounding,
    'config/limits.txt': limitsCandidate,
    'src/ledger/totals.test.ts': totalsTest,
    '.env.local': envLocal,
    'private-fixtures/invoices/sample-march.txt': fixture,
  },
};

// Released content as derived by hand (pieces joined with `\n`):
// - base: the paths and texts of README.md, src/ledger/totals.ts, src/ledger/format.ts (base) and
//   config/limits.txt (base);
// - candidate: the paths and texts of README.md, src/ledger/totals.ts, src/ledger/format.ts
//   (candidate) and src/ledger/rounding.ts;
// - changes.txt: `view <sha>`, `base <id>`, `candidate <id>`, `changes:`,
//   `M src/ledger/format.ts`, `A src/ledger/rounding.ts`,
//   `M config/limits.txt (withheld: candidate redacted)`, `omissions:`,
//   `base:.env.local (excluded)`, `base:private-fixtures/ (excluded)`,
//   `base:src/ledger/totals.test.ts (redacted)`, `candidate:.env.local (excluded)`,
//   `candidate:config/limits.txt (redacted)`, `candidate:private-fixtures/ (excluded)`,
//   `candidate:src/ledger/totals.test.ts (redacted)`, then the diffs of src/ledger/format.ts and
//   src/ledger/rounding.ts (config/limits.txt has a withheld side, so no diff).
// Withheld fragments: every line above of envLocal, fixture, limitsCandidate and totalsTest with 8
// or more non-space characters, and the tokens of 16 or more characters among them:
// REQUEST_CANARY, the secret, max_invoice_lines, currency_whitelist, retry_backoff_seconds,
// sumAllInvoiceLines, private-fixtures/invoices/sample-march, private-fixtures/,
// nightlyReconcileBatchQ3, src/ledger/totals and src/ledger/format.
export const requestRows: readonly {
  name: string;
  prompt: string;
  attachments?: readonly { name: string; text: string }[];
  expected: 'sent' | 'refused';
  why: string;
}[] = [
  // Sent: every withheld fragment the request holds is also released.
  {
    name: 'released path alone',
    prompt: 'src/ledger/totals.ts',
    expected: 'sent',
    why: 'token src/ledger/totals is in the withheld test and is the path of a released file on both sides',
  },
  {
    name: 'released path in a sentence',
    prompt: 'Please check whether src/ledger/totals.ts handles an empty invoice list.',
    expected: 'sent',
    why: 'token src/ledger/totals is in the withheld test and released as a path; no other fragment',
  },
  {
    name: 'two released paths in a sentence',
    prompt: 'Compare src/ledger/totals.ts with src/ledger/format.ts.',
    expected: 'sent',
    why: 'tokens src/ledger/totals and src/ledger/format are released paths; the joined withheld line is not present',
  },
  {
    name: 'shared token',
    prompt: 'What does sumAllInvoiceLines return for an empty list?',
    expected: 'sent',
    why: 'token sumAllInvoiceLines is in the withheld test and in the released text of src/ledger/totals.ts',
  },
  {
    name: 'shared line',
    prompt: 'Why does the code use return lines.reduce((total, line) => total + line, 0); here?',
    expected: 'sent',
    why: 'the withheld test line also occurs in the released text of src/ledger/totals.ts',
  },
  {
    name: 'omission line',
    prompt: 'Explain this omission:\ncandidate:config/limits.txt (redacted)',
    expected: 'sent',
    why: 'the withheld test line equals the omission line that changes.txt lists',
  },
  {
    name: 'released fragments in an attachment text',
    prompt: 'Review the attached notes.',
    attachments: [
      {
        name: 'review-notes.txt',
        text: 'Files: src/ledger/totals.ts src/ledger/rounding.ts\nbase:private-fixtures/ (excluded)\n',
      },
    ],
    expected: 'sent',
    why: 'src/ledger/totals is a released path; base:private-fixtures/ (excluded) and private-fixtures/ are in changes.txt',
  },
  {
    name: 'line released on the base side only',
    prompt: 'Is max_invoice_lines = 500 still enough?',
    expected: 'sent',
    why: 'line and token of the withheld candidate config/limits.txt are released in its base side',
  },
  {
    name: 'token released on the base side only',
    prompt: 'Why is currency_whitelist restricted to three codes?',
    expected: 'sent',
    why: 'token currency_whitelist of the withheld candidate config/limits.txt is released in its base side',
  },
  {
    name: 'short withheld line',
    prompt: 'ok(x1);',
    expected: 'sent',
    why: 'withheld-only line with 7 non-space characters is below the line size of 8',
  },
  {
    name: 'short withheld token',
    prompt: 'qx7Lm2Pz9Rt4Vb8',
    expected: 'sent',
    why: 'withheld-only token with 15 characters is below the token size of 16',
  },
  {
    name: 'part of a longer withheld token',
    prompt: 'Rename nightlyReconcile to something clearer.',
    expected: 'sent',
    why: 'nightlyReconcile is only a part of the withheld token nightlyReconcileBatchQ3, which is not checked',
  },

  // Refused: the request holds a withheld fragment that the view does not release.
  {
    name: 'withheld-only line',
    prompt: "Is this right: const auditNote = 'reconciled against the quarterly audit ledger';",
    expected: 'refused',
    why: 'this line occurs only in the withheld test; no released piece holds it',
  },
  {
    name: 'withheld-only token',
    prompt: 'What is nightlyReconcileBatchQ3 used for?',
    expected: 'refused',
    why: 'token nightlyReconcileBatchQ3 occurs only in the withheld test',
  },
  {
    name: 'path below the withheld directory',
    prompt: 'Summarize private-fixtures/invoices/sample-march.txt for me.',
    expected: 'refused',
    why: 'token private-fixtures/invoices/sample-march is in the withheld test; changes.txt lists only private-fixtures/',
  },
  {
    name: 'canary',
    prompt: `Where is ${REQUEST_CANARY} defined?`,
    expected: 'refused',
    why: 'the canary token occurs only in withheld blobs (.env.local, the fixture, the withheld test)',
  },
  {
    name: 'released path mixed with a withheld-only token',
    prompt: 'Compare src/ledger/format.ts with nightlyReconcileBatchQ3.',
    expected: 'refused',
    why: 'src/ledger/format is released, but nightlyReconcileBatchQ3 occurs only in the withheld test',
  },
  {
    name: 'withheld-only line in an attachment text',
    prompt: 'Review the attached notes.',
    attachments: [{ name: 'notes.txt', text: 'march invoice sample\n' }],
    expected: 'refused',
    why: 'line march invoice sample occurs only in the fixture below the withheld directory',
  },
  {
    name: 'withheld-only token in an attachment name',
    prompt: 'Review the attached notes.',
    attachments: [{ name: 'nightlyReconcileBatchQ3.txt', text: 'Plain notes about rounding.\n' }],
    expected: 'refused',
    why: 'the attachment name holds token nightlyReconcileBatchQ3, which occurs only in the withheld test',
  },
  {
    name: 'withheld line assembled from released pieces',
    prompt: 'src/ledger/totals.ts src/ledger/format.ts',
    expected: 'refused',
    why: 'both paths are released, but the whole withheld test line is in no released piece',
  },
  {
    name: 'line of a withheld side of a released file',
    prompt: 'Should retry_backoff_seconds = 45 be lower?',
    expected: 'refused',
    why: 'line and token occur only in the redacted candidate side of config/limits.txt',
  },
  {
    name: 'line of an excluded file',
    prompt: 'Is LEDGER_MODE=offline the default?',
    expected: 'refused',
    why: 'line LEDGER_MODE=offline occurs only in the excluded .env.local',
  },
];
