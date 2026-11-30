import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const register = new URL('../docs/requirements/', import.meta.url);
const columns = [
  'ID',
  'Requirement',
  'Priority',
  'Release and phase',
  'Acceptance',
  'Architecture',
];

// Identifiers stay reserved when rows are retired. Each entry lists the last number and any gaps.
const inventory = {
  CLIENT: [12, 11],
  CONFIG: [9],
  CORE: [13],
  GATE: [19],
  OBS: [13],
  PRICE: [3],
  REVIEW: [14, 12],
  ROUTER: [20],
  SLOTS: [5],
  STACK: [10],
  SUP: [5],
  VCS: [8],
  VERIFY: [24],
};

function cells(line) {
  return line
    .trim()
    .slice(1, -1)
    .split('|')
    .map((cell) => cell.trim());
}

test('the requirements index links each prefix table once', () => {
  const files = Object.keys(inventory)
    .map((prefix) => prefix.toLowerCase() + '.md')
    .sort();
  const index = readFileSync(new URL('README.md', register), 'utf8');
  const links = Array.from(
    index.matchAll(/^[-*] \[[^\]]+\]\(([a-z]+\.md)\)$/gm),
    (match) => match[1],
  );
  assert.deepEqual(links.sort(), files);
  assert.deepEqual(
    readdirSync(register)
      .filter((name) => name !== 'README.md')
      .sort(),
    files,
  );
});

test('each prefix defines its complete stable ID set and populated columns', () => {
  for (const [prefix, [last, ...retired]] of Object.entries(inventory)) {
    const file = new URL(prefix.toLowerCase() + '.md', register);
    const lines = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.startsWith('|'));
    const [header, divider, ...rows] = lines.map(cells);
    assert.deepEqual(header, columns, prefix);
    assert.equal(divider.length, columns.length, prefix);
    assert.ok(
      divider.every((cell) => /^-+$/.test(cell)),
      prefix,
    );
    const expected = Array.from({ length: last }, (_, i) => i + 1)
      .filter((number) => !retired.includes(number))
      .map((number) => 'REQ-' + prefix + '-' + String(number).padStart(3, '0'));
    assert.deepEqual(rows.map(([id]) => id).sort(), expected, prefix);
    for (const row of rows) {
      const [id, , priority, , , architecture] = row;
      assert.equal(row.length, columns.length, id);
      assert.ok(
        row.every((cell) => cell.length > 0),
        id,
      );
      assert.ok(['Must', 'Should', 'May'].includes(priority), id);
      for (const link of architecture.split(', ')) {
        const match = /^\[(\d{4})\]\(\.\.\/architecture\/adr\/((\d{4})-[a-z0-9-]+\.md)\)$/.exec(
          link,
        );
        assert.ok(match, id);
        assert.equal(match[1], match[3], id);
        assert.ok(existsSync(new URL('../architecture/adr/' + match[2], register)), id);
      }
    }
  }
});
