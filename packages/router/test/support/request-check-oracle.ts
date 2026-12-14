// Independent examples for the release boundary. Only the caller supplies the quoted
// sentence. The adjacent canary belongs exclusively to an excluded blob.
import type { FileSpec } from './objects.ts';

export const REQUEST_CANARY = 'REQCANARY5VX8LQ2TM7HZ3NW9';
const quote = 'Round invoices after adding all items.';
const token = ['sk', 'x'.repeat(24)].join('-');
const custom = 'LEDGER_SECRET_12345678';
const notes = 'private-fixtures/notes.txt';

export const requestSecurity = {
  exclude: ['private-fixtures'],
  secretPatterns: ['LEDGER_SECRET_[0-9]{8}'],
  readProfile: { denyPaths: [], allowedTools: [] },
};

export const requestCommits: {
  base: Record<string, FileSpec>;
  candidate: Record<string, FileSpec>;
} = {
  base: { 'README.md': 'Ledger\n' },
  candidate: { 'README.md': 'Totals\n', [notes]: [quote, REQUEST_CANARY, ''].join('\n') },
};

export const requestRows: readonly {
  name: string;
  prompt: string;
  attachments?: readonly { name: string; text: string }[];
  expected: 'sent' | 'refused';
}[] = [
  { name: 'ordinary quotation', prompt: quote, expected: 'sent' },
  {
    name: 'quotation in an attachment',
    prompt: 'Review the change.',
    attachments: [{ name: 'notes.txt', text: quote }],
    expected: 'sent',
  },
  { name: 'built-in secret pattern', prompt: token, expected: 'refused' },
  { name: 'configured pattern in a quotation', prompt: quote + ' ' + custom, expected: 'refused' },
  {
    name: 'configured pattern in an attachment name',
    prompt: quote,
    attachments: [{ name: custom + '.txt', text: quote }],
    expected: 'refused',
  },
  {
    name: 'secret in an attachment',
    prompt: quote,
    attachments: [{ name: 'notes.txt', text: token }],
    expected: 'refused',
  },
  { name: 'patch with ordinary words', prompt: '@@ -2 +2 @@\n' + quote, expected: 'refused' },
];
