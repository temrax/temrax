import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../docs/architecture/', import.meta.url);
const directory = new URL('adr/', root);
// The accepted number sequence for each record, including its final decision.
const decisionCounts = [9, 14, 10, 11, 8, 12, 9, 9, 11, 21, 10, 8, 12, 11, 16, 8, 18, 4];

test('the architecture index links every numbered record exactly once', () => {
  const files = readdirSync(directory).sort();
  const index = readFileSync(new URL('README.md', root), 'utf8');
  const links = [...index.matchAll(/^\|\s*(\d{4})\s*\|[^\n]*?\]\(adr\/([^)]+)\)/gm)];

  assert.deepEqual(links.map((link) => link[2]).sort(), files);
  assert.equal(files.length, decisionCounts.length);
  for (const [i, file] of files.entries()) {
    const id = String(i + 1).padStart(4, '0');
    assert.match(file, new RegExp(`^${id}-[a-z0-9-]+\\.md$`));
    assert.equal(links.find((link) => link[2] === file)?.[1], id);
  }
});

test('each architecture record contains its complete ordered decision sequence', () => {
  for (const [i, file] of readdirSync(directory).sort().entries()) {
    const contents = readFileSync(new URL(file, directory), 'utf8').replaceAll('\r\n', '\n');
    const headings = [...contents.matchAll(/^# (.+)$/gm)].map((match) => match[1]);
    assert.equal(headings.length, 1, file);
    assert.ok(headings[0].startsWith(file.slice(0, 4) + ' '), file);
    const fields = [...contents.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    assert.deepEqual(fields, ['Status', 'Context', 'Decision', 'Consequences'], file);
    const decisions = contents.split('\n## Decision\n')[1].split('\n## Consequences\n')[0];
    const actual = [...decisions.matchAll(/^(\d+)\.\s+/gm)].map((match) => Number(match[1]));
    const expected = Array.from({ length: decisionCounts[i] }, (_, j) => j + 1);
    assert.deepEqual(actual, expected, file);
  }
});
