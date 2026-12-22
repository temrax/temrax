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
  BENCH: [17, 14],
  CLIENT: [12, 11],
  CONFIG: [9],
  CORE: [13],
  DEFINE: [7],
  DIST: [14, 9, 10],
  GATE: [19],
  NFR: [9, 5, 6],
  OBS: [20],
  PRICE: [3],
  PROC: [16],
  PROD: [21, 6, 7, 8, 9],
  REVIEW: [14, 12],
  ROUTER: [20],
  SEC: [8],
  SHIP: [5],
  SLOTS: [5],
  SPEC: [19],
  STACK: [10],
  SUP: [5],
  TEAM: [6],
  VCS: [8],
  VERIFY: [24],
};

// Withdrawals keep their row and must not silently become active again.
const withdrawn = new Set([
  'REQ-BENCH-008',
  'REQ-CLIENT-003',
  'REQ-CLIENT-012',
  'REQ-CORE-006',
  'REQ-DEFINE-001',
  'REQ-DEFINE-003',
  'REQ-DEFINE-004',
  'REQ-DEFINE-006',
  'REQ-GATE-018',
  'REQ-PROC-005',
  'REQ-PROC-006',
  'REQ-PROC-011',
  'REQ-PROC-013',
  'REQ-SEC-007',
  'REQ-SPEC-003',
  'REQ-SPEC-006',
  'REQ-SPEC-007',
  'REQ-SPEC-012',
]);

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
      .filter((name) => name !== 'README.md' && name !== 'claims.md')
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
      if (withdrawn.has(id)) {
        assert.equal(priority, 'Withdrawn', id);
        assert.equal(row[3], 'Withdrawn', id);
      } else {
        assert.ok(['Must', 'Should', 'May'].includes(priority), id);
        assert.notEqual(row[3], 'Withdrawn', id);
      }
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

test('the claims table defines each claim and the four guarantee case pairs', () => {
  const claims = readFileSync(new URL('claims.md', register), 'utf8');
  const index = readFileSync(new URL('README.md', register), 'utf8');
  assert.ok(index.includes('](claims.md)'));
  const [claimTable, pairs] = claims.split('## Guarantee case pairs');
  const claimsRows = claimTable
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|'))
    .map(cells);
  const [head, , ...cases] = claimsRows;
  assert.deepEqual(head, [
    'Claim',
    'Promise',
    'Kind',
    'Level',
    'First due',
    'Independent oracle',
    'Cases or evidence',
  ]);
  assert.deepEqual(
    cases.map(([number]) => number),
    Array.from({ length: 21 }, (_, i) => String(i + 1)),
  );
  for (const row of cases) {
    assert.equal(row.length, head.length);
    assert.ok(row.every(Boolean));
  }
  // These are acceptance cases in the register. Each implementation must count actual starts.
  for (const claim of ['1', '2', '6', '12']) {
    const evidence = cases.find(([id]) => id === claim).at(-1);
    assert.match(evidence, /new head and unchanged inputs,[^.]+zero new starts/, claim);
  }
  assert.match(claimTable, /empty commit, a rebase and a disjoint base change/);
  const [pairHead, , ...pairRows] = pairs
    .split(/\r?\n/)
    .filter((line) => line.startsWith('|'))
    .map(cells);
  assert.deepEqual(pairHead, [
    'Guarantee',
    'Claim and first due',
    'Refusal or objection',
    'Permitted twin',
  ]);
  assert.deepEqual(
    pairRows.map(([name]) => name),
    [
      'G2 Order fidelity (text rule)',
      'G3 Surface guarantee',
      'G4 Risk guarantee',
      'Single-family merge',
    ],
  );
  for (const row of pairRows) {
    assert.equal(row.length, pairHead.length);
    assert.ok(row.every(Boolean));
  }
});
