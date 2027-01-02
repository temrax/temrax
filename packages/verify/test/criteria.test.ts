import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as verify from '../src/index.ts';
import type { Reported, Criterion } from '../src/index.ts';
import { runGit } from '../src/git.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { toyRepository } from './support/world.ts';

const { readCriteria, criteriaDigest, judgeValue, lineIsNew, reportsName } = verify;

const ask = 'Criterion amount: order total => 2';
const update = 'Criterion amount: order total => 3';
const drop = 'Criterion amount dropped: removed from order';
const open = 'Criterion amount open: awaiting sales';
const invalid = 'Criterion Total: 2';
const lineId = 'line-' + createHash('sha256').update(invalid).digest('hex').slice(0, 8);
const settle = 'Criterion ' + lineId + ' dropped: fixed spelling';

function history(t: TestContext) {
  const repo = toyRepository(t, { 'guide.txt': 'already here\n' });
  const base = repo.run('rev-parse', 'HEAD');
  const tree = repo.run('rev-parse', 'HEAD^{tree}');
  const add = (parents: string[], message: string, snapshot = tree) =>
    repo.feed(message + '\n', 'commit-tree', snapshot, ...parents.flatMap((id) => ['-p', id]));
  const read = (head: string, main = base) => readCriteria(repo, main, head);
  return { repo, base, tree, add, read };
}

test('the reader separates prose, attempts, and exact lines without exposing hidden values', async (t) => {
  const { base, add, read } = history(t);
  const secret = ['ghp', 'A'.repeat(36)].join('_');
  const head = add(
    [base],
    [
      'Criterion validation now handles umlauts.',
      'The criterion name: a word',
      invalid,
      'Criterion amount: lacks an arrow',
      'Criterion none: forged => 0',
      'Criterion x: text => ' + 'a'.repeat(201),
      'criterion x: reason => 2',
      'Criterion s: value => ' + secret,
      'Criterion right: hidden => a\u202eb',
      'Criterion c: embedded => 1\t2',
      '  * Criterion doc in docs/how to.md: text => a => b\r',
      ' - Criterion due open: missing receipt',
      'Criterion lost dropped: unknown',
      'Criterion limit: long value => ' + 'z'.repeat(200),
    ].join('\n'),
  );
  const r = await read(head);
  assert.deepEqual(
    r.criteria.map((c) => c.id),
    ['doc', 'due', 'limit'],
  );
  assert.deepEqual(r.criteria[0], {
    id: 'doc',
    in: 'docs/how to.md',
    text: 'text',
    expected: 'a => b',
    state: 'asked',
    named: 'before',
    reason: null,
    changed: null,
  });
  assert.equal(r.criteria[1]!.reason, 'missing receipt');
  assert.equal(r.criteria[2]!.expected?.length, 200);
  assert.equal(r.unreadable.length, 8);
  assert.deepEqual(r.unreadable[0], { id: lineId, line: invalid });
  assert.ok(!JSON.stringify(r).includes(secret));
});

test('a package before Criterion cannot hide a malformed request on the subject line', async (t) => {
  const { base, add, read } = history(t);
  const bad = 'Criterion SUMMER10: 10 % off the total => 90.00';
  const r = await read(
    add([base], 'cart-discount ' + bad + '\nCriterion readme: named => SUMMER10'),
  );
  assert.deepEqual(
    r.criteria.map((c) => [c.id, c.state]),
    [['readme', 'asked']],
  );
  assert.deepEqual(
    r.unreadable.map((u) => u.line),
    [bad],
  );
});

test('subjects and squash bullets may put a prefix before a clear declaration', async (t) => {
  const { base, add, read } = history(t);
  const line = 'Criterion total: a => 5';
  for (const prefix of [
    'SHIP-1 ',
    'SHIP-1: ',
    '[SHIP-1] ',
    'Fix the ',
    'feat: SHIP-1 ',
    'SHIP-1 - ',
    'SHIP-1 Shipping. ',
    'Merge\n* feat: SHIP-1 ',
    'Merge\n\n* SHIP-1 ',
    'Merge\n  - SHIP-1 ',
  ]) {
    const r = await read(add([base], prefix + line));
    assert.deepEqual(
      r.criteria.map((c) => [c.id, c.expected]),
      [['total', '5']],
      prefix,
    );
    assert.deepEqual(r.unreadable, []);
  }
  assert.equal((await read(add([base], 'SHIP-1 Criterion none: only words'))).none, 'only words');
  const r = await read(
    add(
      [base],
      [
        'Merge',
        '* SHIP-1 Criterion due open: by hand',
        '- SHIP-1 Criterion doc in docs/a b.md: title => title',
      ].join('\n'),
    ),
  );
  assert.deepEqual(
    r.criteria.map((c) => [c.id, c.state]),
    [
      ['due', 'open'],
      ['doc', 'asked'],
    ],
  );
});

test('a declaration keeps the rest of its line even when it mentions Criterion again', async (t) => {
  const { base, add, read } = history(t);
  for (const prefix of ['', 'SHIP-1 ']) {
    const r = await read(add([base], prefix + 'Criterion count: previous Criterion total: a => 5'));
    assert.deepEqual(
      r.criteria.map((c) => [c.id, c.text]),
      [['count', 'previous Criterion total: a']],
    );
  }
});

test('embedded separators after a prefix are unreadable on subjects and squash bullets', async (t) => {
  const { base, add, read } = history(t);
  for (const separator of ['\u2028', '\u2029', '\r']) {
    const line = 'Criterion total: a' + separator + 'b => 5';
    const plain = await read(add([base], line));
    assert.equal(plain.unreadable[0]?.line, 'Criterion total: a�b => 5');
    for (const prefix of ['SHIP-1 ', 'Merge\n* SHIP-1 ']) {
      const result = await read(add([base], prefix + line));
      assert.deepEqual(result, plain);
    }
  }
  const clean = await read(add([base], 'SHIP-1 Criterion total: ab => 5\r'));
  assert.equal(clean.criteria[0]?.expected, '5');
  assert.deepEqual(clean.unreadable, []);
});

test('ordinary subjects and quoted prose still name no criterion', async (t) => {
  const { base, add, read } = history(t);
  for (const message of [
    'Update Criterion benchmarks: faster',
    'V1.332c Criterion reader: keep the order',
    'SHIP-1 Criterion total: 5',
    'Revert "SHIP-1 Criterion total: a => 5"',
    'Explain `Criterion total: a => 5`',
    'V1.332c Criterion reader keeps the order',
    'V1.332c Read criterion lines: a => b',
    'Docs\n\nWrite Criterion total: a => 5 into the commit.',
    '> Criterion total: a => 5',
    'Docs\n\n> Criterion total: a => 5',
  ]) {
    const r = await read(add([base], message));
    assert.deepEqual([r.criteria, r.unreadable], [[], []], message);
  }
});

test('a UTF-8 mark and indented bullets keep their names, but an empty first field is invalid', async (t) => {
  const { base, add, read } = history(t);
  const malformed = ['Criterion empty:  => not the description => 2', 'Criterion empty: => x => 2'];
  const head = add(
    [base],
    '\ufeff' + ask + '\r\n\u00a0* Criterion name: client => X\r\n' + malformed.join('\n'),
  );
  const r = await read(head);
  assert.deepEqual(
    r.criteria.map((c) => c.id),
    ['amount', 'name'],
  );
  assert.deepEqual(
    r.unreadable.map((item) => item.line),
    malformed,
  );
});

test('only a withdrawal carries the unreadable text of an attempt without an expectation', async (t) => {
  const { base, add, read } = history(t);
  const bad = add([base], invalid);
  const settled = add([bad], settle);
  assert.equal((await read(settled)).criteria[0]?.text, invalid);
  const reopened = add([settled], 'Criterion ' + lineId + ' open: review later');
  const r = await read(reopened);
  assert.deepEqual(r.unreadable, []);
  assert.deepEqual(
    r.criteria.map((c) => [c.state, c.text, c.expected]),
    [['open', null, null]],
  );
});

test('diagnostics can quote the first surviving line without changing the reading', async (t) => {
  const { base, repo, add, read } = history(t);
  const earlier = add([base], ask);
  const audit = '  * Criterion audit: verify totals => 1  ';
  const current = '\t- ' + update;
  const secret = ['ghp', 'A'.repeat(36)].join('_');
  const head = add(
    [earlier],
    [current, drop, audit, invalid, 'Criterion x: token => ' + secret].join('\r\n'),
  );
  const lines: [string, string][] = [];
  const r = await readCriteria(repo, base, head, (id, line) => lines.push([id, line]));
  assert.deepEqual(lines, [
    ['amount', current],
    ['audit', audit],
  ]);
  assert.equal(r.criteria[0]?.reason, 'named_twice');
  assert.deepEqual(r, await read(head));
  assert.equal(r.unreadable[1]?.line, '[hidden]');
});

test('the 51st active name stays visible and a later withdrawal can settle it', async (t) => {
  const { base, read, add } = history(t);
  const lines = Array.from({ length: 51 }, (_, i) => 'Criterion item' + i + ' open: pending');
  const full = add([base], lines.join('\n'));
  const r = await read(full);
  assert.equal(r.criteria.length, 50);
  assert.deepEqual(r.unreadable, [{ id: 'item50', line: lines[50] }]);
  const fixed = await read(add([full], 'Criterion item50 dropped: surplus'));
  assert.deepEqual(fixed.unreadable, []);
  assert.equal(fixed.criteria.find((c) => c.id === 'item50')?.state, 'dropped');
});

test('use the first expectation and time through edits, withdrawal and reopening', async (t) => {
  const { base, add, read, repo } = history(t);
  const start = add([base], 'Criterion none: bookkeeping\n' + ask);
  const work = repo.commit({ 'guide.txt': 'new\n' }, 'work');
  const tree = repo.run('rev-parse', work + '^{tree}');
  const words = add(
    [start],
    'Criterion amount: updated wording => 2\nCriterion late: after => 1',
    tree,
  );
  const r = await read(words);
  assert.deepEqual(
    r.criteria.map((c) => [c.id, c.named, c.changed]),
    [
      ['amount', 'before', null],
      ['late', 'after', null],
    ],
  );
  assert.equal(r.none, null);
  const gone = add([start], drop);
  assert.equal((await read(gone)).none, 'bookkeeping');
  const back = add([gone], open);
  const c = (await read(back)).criteria[0]!;
  assert.deepEqual(
    [c.state, c.reason, c.expected, c.text],
    ['open', 'awaiting sales', '2', 'order total'],
  );
  const again = add([back], update);
  const first = await read(again);
  assert.deepEqual(first.criteria[0]!.changed, { in: null, expected: '2' });
  assert.equal(first.criteria[0]!.state, 'asked');
  const moved = await read(add([start], 'Criterion amount in guide.txt: order total => 2'));
  assert.deepEqual(moved.criteria[0]!.changed, { in: null, expected: '2' });
  assert.equal(
    (await read(add([words], 'Criterion later: late => 1', tree))).criteria.at(-1)!.named,
    'after',
  );
});

test('a base merge is not work, and a feature merge retains both sides in three Git starts', async (t) => {
  const { base, add, read, repo } = history(t);
  const main = repo.commit({ 'main.txt': 'hello' }, 'Criterion foreign: base => no');
  const mainTree = repo.run('rev-parse', main + '^{tree}');
  const tip = add([add([base], ask), main], 'Merge base', mainTree);
  const done = add([tip], 'Criterion second: word => yes', mainTree);
  const { result, starts } = await countGitStarts(repo.git, () => read(done, main));
  assert.deepEqual(subcommands(starts), ['rev-parse', 'rev-list', 'cat-file']);
  assert.ok(starts[0]!.args.includes('--is-shallow-repository'));
  assert.ok(starts[2]!.args.includes('--batch'));
  assert.deepEqual(
    result.criteria.map((c) => [c.id, c.named]),
    [
      ['amount', 'before'],
      ['second', 'before'],
    ],
  );
  const left = add([base], ask + '\nCriterion same: visible => 1');
  const right = add([base], update + '\nCriterion same: visible => 1\nCriterion right: other => 2');
  for (const parents of [
    [left, right],
    [right, left],
  ]) {
    const merge = add(parents, 'Merge work');
    const byName = new Map((await read(merge)).criteria.map((c) => [c.id, c]));
    assert.equal(byName.get('amount')?.reason, 'named_twice');
    assert.equal(byName.get('same')?.state, 'asked');
    assert.equal(byName.get('right')?.state, 'asked');
    assert.equal(
      (await read(add([merge], update))).criteria.find((c) => c.id === 'amount')?.state,
      'asked',
    );
  }
});
test('a short branch reads the same two commits above a short and a long full history', async (t) => {
  const { repo, base, add, read } = history(t);
  const messages = Array.from({ length: 1500 }, (_, i) =>
    [
      'commit refs/heads/long',
      'mark :' + (i + 1),
      'committer Example <example@example.invalid> 1700000000 +0000',
      'data 3',
      'old',
      'from ' + (i ? ':' + i : base),
      '',
    ].join('\n'),
  );
  repo.feed(messages.join('\n') + '\ndone\n', 'fast-import', '--quiet');
  const long = repo.run('rev-parse', 'long');
  assert.equal(repo.run('rev-list', '--count', base + '..' + long), '1500');
  for (const main of [base, long]) {
    const head = add([main], ask);
    const { result, starts } = await countGitStarts(repo.git, () => read(head, main));
    assert.equal(result.complete, true);
    assert.deepEqual(
      result.criteria.map((c) => c.id),
      ['amount'],
    );
    assert.deepEqual(starts.find((s) => s.args[0] === 'cat-file')?.asked, [head, main]);
    assert.ok(starts.find((s) => s.args[0] === 'rev-list')?.args.includes(main + '..' + head));
  }
});

test('reasons written by the author cannot masquerade as automatic open reasons', async (t) => {
  const { base, add, read } = history(t);
  const codes = [
    'not_reported',
    'line_not_added',
    'named_twice',
    'reserved_name',
    'too_long',
    'not_plain',
    'secret',
    'too_many',
    'unreadable_values',
  ];
  const lines = codes.map((code, i) => 'Criterion c' + i + ' open: ' + code);
  const head = add([base], [...lines, ask, update, 'Criterion spare open: no paper'].join('\n'));
  const { criteria } = await read(head);
  assert.deepEqual(
    criteria.slice(0, codes.length).map((c) => c.reason),
    codes.map((code) => '"' + code + '"'),
  );
  assert.equal(criteria.find((c) => c.id === 'amount')?.reason, 'named_twice');
  assert.equal(criteria.find((c) => c.id === 'spare')?.reason, 'no paper');
  const dropped = await read(add([head], 'Criterion spare dropped: not_reported'));
  assert.equal(dropped.criteria.find((c) => c.id === 'spare')?.reason, '"not_reported"');
});

test('squash order cannot resolve a disagreement, but a new statement can', async (t) => {
  const { repo, base, add, read } = history(t);
  const changed = repo.commit({ 'guide.txt': 'written\n' }, 'work');
  const tree = repo.run('rev-parse', changed + '^{tree}');
  for (const other of [update, drop]) {
    const squash = add(
      [base],
      ['Squashed commit', other, settle, ask, invalid].join('\n    '),
      tree,
    );
    const r = await read(squash);
    assert.deepEqual(r.unreadable, []);
    const c = r.criteria.find((item) => item.id === 'amount')!;
    assert.deepEqual([c.state, c.named, c.reason], ['open', 'after', 'named_twice']);
    assert.equal(r.criteria.find((item) => item.id === lineId)?.state, 'dropped');
    const fixed = (await read(add([squash], other, tree))).criteria.find(
      (item) => item.id === 'amount',
    )!;
    assert.equal(fixed.state, other === drop ? 'dropped' : 'asked');
    if (other === update) assert.deepEqual(fixed.changed, { in: null, expected: '2' });
  }
  const bad = add([base], invalid);
  assert.equal((await read(add([bad], settle))).unreadable.length, 0);
  assert.equal((await read(add([base], ask + '\n' + ask))).criteria[0]!.state, 'asked');
});

test('replaying an empty order on a new base still names the work before it begins', async (t) => {
  const { base, repo, read } = history(t);
  repo.run('branch', 'orders', base);
  const main = repo.commit(
    { news: 'base update' },
    'Criterion elsewhere: not part of the order => 1',
  );
  repo.run('switch', '--quiet', 'orders');
  repo.commit({}, ask);
  repo.commit({ branch: 'done' });
  repo.run('rebase', '--quiet', main);
  const r = await read(repo.run('rev-parse', 'HEAD'), main);
  assert.deepEqual(
    r.criteria.map((c) => [c.id, c.named]),
    [['amount', 'before']],
  );
});

test('a history boundary or another encoding is visible beside readable commits', async (t) => {
  const { base, add, repo, read, tree } = history(t);
  const other = repo.feed(
    'encoding\n',
    '-c',
    'i18n.commitEncoding=ISO-8859-1',
    'commit-tree',
    tree,
    '-p',
    base,
  );
  const r = await read(add([other], ask));
  assert.equal(r.unreadable.length, 1);
  assert.equal(r.criteria[0]!.expected, '2');
  const head = add([base], ask);
  assert.deepEqual((await read(head)).unreadable, []);
  writeFileSync(join(repo.repository, '.git', 'shallow'), head + '\n');
  const shallow = await read(head);
  assert.equal(shallow.complete, false);
  assert.deepEqual(shallow.unreadable, []);
  assert.equal(r.complete, true);
});

test('withdrawing a synthetic name cannot hide a cut inside a merged branch', async (t) => {
  const { repo, base, add, read } = history(t);
  const original = add([base], 'Criterion refused: reject the request => yes');
  const boundary = add([original], ask);
  const main = add([base], 'base change');
  const merged = add([boundary, main], 'join main');
  const oldLine = 'Criterion: incomplete history at ' + boundary;
  const oldId = 'line-' + createHash('sha256').update(oldLine).digest('hex').slice(0, 8);
  const head = add([merged], 'Criterion ' + oldId + ' dropped: written again');
  const full = await read(head, main);
  assert.deepEqual(
    full.criteria.map((c) => c.id),
    ['refused', 'amount'],
  );
  writeFileSync(join(repo.repository, '.git', 'shallow'), boundary + '\n');
  const cut = await read(head, main);
  assert.deepEqual(
    cut.criteria.map((c) => c.id),
    ['amount'],
  );
  assert.deepEqual(cut.unreadable, []);
  assert.deepEqual([full.complete, cut.complete], [true, false]);
});

test('agreeing on an outcome keeps the same wording across peer orders and branches', async (t) => {
  const { base, add, read } = history(t);
  const words = 'Criterion amount: better wording => 2';
  const squash = add([base], [ask, words].join('\n'));
  const join = add([add([base], ask), add([base], words)], 'merge');
  for (const head of [squash, join, add([base], [words, ask].join('\n'))]) {
    const c = (await read(head)).criteria[0]!;
    assert.deepEqual([c.state, c.expected, c.changed], ['asked', '2', null]);
    assert.equal(c.text, 'better wording');
  }
  const reasons = add([base], open + '\nCriterion amount open: waiting again');
  const reversed = add([base], 'Criterion amount open: waiting again\n' + open);
  for (const head of [reasons, reversed])
    assert.equal((await read(head)).criteria[0]?.reason, 'awaiting sales');
  const conflict = add([base], [ask, update].join('\n'));
  assert.equal((await read(conflict)).criteria[0]?.reason, 'named_twice');
});

test('a compound word is prose and a missing name is an attempt', async (t) => {
  const { base, add, read } = history(t);
  const bad = 'Criterion: missing => 1';
  const r = await read(add([base], 'Criterion-based: a new idea\n' + bad));
  assert.deepEqual(
    r.unreadable.map((item) => item.line),
    [bad],
  );
});

test('a cut on main also makes history incomplete without a cut on the head', async (t) => {
  const { repo, base, add, read } = history(t);
  const common = add([base], 'Criterion earlier: already on base => yes');
  const main = add([common], 'main only');
  const head = add([common], ask);
  const full = await read(head, main);
  assert.equal(full.complete, true);
  assert.deepEqual(
    full.criteria.map((c) => c.id),
    ['amount'],
  );
  writeFileSync(join(repo.repository, '.git', 'shallow'), main + '\n');
  assert.equal((await read(head, main)).complete, false);
});

test('the main boundary cannot disappear when its tip has already been joined', async (t) => {
  const { repo, base, add, read } = history(t);
  const old = add([base], 'Criterion frommain: on main => 8');
  const cut = add([old], 'cut');
  const later = add([cut], 'later');
  const work = add([old], ask);
  const joins = [cut, later].map((main) => ({ main, head: add([work, main], 'joined') }));
  for (const { main, head } of joins) {
    const full = await read(head, main);
    assert.equal(full.complete, true);
    assert.deepEqual(
      full.criteria.map((c) => c.id),
      ['amount'],
    );
  }
  writeFileSync(join(repo.repository, '.git', 'shallow'), cut + '\n');
  for (const { main, head } of joins) {
    const r = await read(head, main);
    assert.equal(r.complete, false);
    assert.deepEqual(r.unreadable, []);
  }
});

test('invalid UTF-8 bytes are unreadable even without an encoding header', async (t) => {
  const { repo, base, tree, read } = history(t);
  const who = 'Name <test@example.invalid> 1000000000 +0000';
  const header =
    'tree ' + tree + '\nparent ' + base + '\nauthor ' + who + '\ncommitter ' + who + '\n\n';
  writeFileSync(
    join(repo.repository, 'message'),
    Buffer.concat([Buffer.from(header + ask), Buffer.of(255, 10)]),
  );
  const bad = repo.run('hash-object', '-t', 'commit', '-w', 'message');
  const r = await read(bad);
  assert.equal(r.complete, true);
  assert.equal(r.unreadable.length, 1);
  assert.deepEqual(r.criteria, []);
});

test('an empty or padded path is unreadable but internal spaces are valid', async (t) => {
  const { base, add, read } = history(t);
  const lines = [' ', ' a.txt ', 'dir/../a.txt', 'docs/how to.md'].map(
    (path, i) => 'Criterion doc' + i + ' in ' + path + ': note => yes',
  );
  const r = await read(add([base], lines.join('\n')));
  assert.deepEqual(
    r.unreadable.map((item) => item.line),
    lines.slice(0, 3),
  );
  assert.deepEqual(
    r.criteria.map((c) => c.in),
    ['docs/how to.md'],
  );
});

test('both squash orders disclose a differing first expectation even after settlement', async (t) => {
  const { base, add, read } = history(t);
  const a = add([base], ask + '\n' + update);
  const b = add([base], update + '\n' + ask);
  for (const next of [update, 'Criterion amount: total => 4', open, drop, null]) {
    const settled = (head: string) => read(next ? add([head], next) : head);
    const first = await settled(a);
    const second = await settled(b);
    if (next === update) {
      for (const reading of [first, second])
        assert.deepEqual(reading.criteria[0]!.changed, { in: null, expected: '2' });
    }
    assert.deepEqual(first, second);
    assert.equal(criteriaDigest(first), criteriaDigest(second));
  }
});

test('all orders of three peer statements agree on content and disclosures', async (t) => {
  const { base, add, read } = history(t);
  const all = [ask, update, 'Criterion amount in doc.txt: grand total => 4'];
  const reference = await read(add([base], all.join('\n')));
  for (const a of all) {
    for (const b of all) {
      if (a === b) continue;
      const c = all.find((x) => x !== a && x !== b)!;
      const result = await read(add([base], [a, b, c].join('\n')));
      assert.deepEqual(result, reference);
      assert.equal(criteriaDigest(result), criteriaDigest(reference));
    }
  }
});

test('naming time cannot choose a wording on joined branches or after withdrawal', async (t) => {
  const { base, add, read, repo } = history(t);
  const earlier = add([base], ask);
  const words = 'Criterion amount: better wording => 2';
  const work = repo.commit({ 'guide.txt': 'changed' });
  const before = add([earlier, add([base], words)], 'join');
  const after = add([earlier, add([work], words)], 'join');
  for (const state of [null, drop, open]) {
    const a = await read(state ? add([before], state) : before);
    const b = await read(state ? add([after], state) : after);
    assert.equal(criteriaDigest(a), criteriaDigest(b));
    assert.equal(a.criteria[0]!.text, b.criteria[0]!.text);
  }
});

test('a placeholder before work does not backdate a later expectation', async (t) => {
  const { base, add, read, repo } = history(t);
  const work = repo.commit({ 'guide.txt': 'changed' });
  const tree = repo.run('rev-parse', work + '^{tree}');
  const initial = add([base], open);
  assert.equal((await read(initial)).criteria[0]?.named, 'before');
  assert.equal((await read(add([initial], ask, tree))).criteria[0]?.named, 'after');
  assert.equal((await read(add([add([base], ask)], open, tree))).criteria[0]?.named, 'before');
});

test('diagnostics clean a prefix even on a valid line and over the limit', async (t) => {
  const { repo, base, add } = history(t);
  const secret = ['ghp', 'A'.repeat(36)].join('_');
  const head = add(
    [base],
    [
      secret + ' ' + ask,
      '* prefix\u202e Criterion due open: pending',
      ...Array.from({ length: 48 }, (_, i) => 'Criterion c' + i + ' open: pending'),
      '- ' + secret + ' Criterion extra: value => 1',
      '- a\u202eb Criterion late open: pending',
    ].join('\n'),
  );
  const lines = new Map<string, string>();
  const r = await readCriteria(repo, base, head, (id, line) => lines.set(id, line));
  assert.equal(lines.get('amount'), '[hidden]');
  assert.equal(lines.get('due'), '* prefix� Criterion due open: pending');
  assert.deepEqual(r.unreadable, [
    { id: 'extra', line: '[hidden]' },
    { id: 'late', line: '- a�b Criterion late open: pending' },
  ]);
});

test('a nonregular base entry cannot prove a new line in its replacement', async (t) => {
  const { repo, base, add } = history(t);
  const blob = repo.run('rev-parse', base + ':guide.txt');
  const head = repo.commit({ 'guide.txt': 'delivered\n' });
  for (const entry of ['120000 blob ' + blob, '160000 commit ' + base]) {
    const tree = repo.feed(entry + '\tguide.txt\n', 'mktree');
    assert.equal(
      await lineIsNew(repo, add([base], 'old', tree), head, 'guide.txt', 'delivered'),
      false,
    );
  }
});

test('a missing base blob is not proof of a new line', async (t) => {
  const { repo, base } = history(t);
  const head = repo.commit({ 'guide.txt': 'already here\nnew\n' });
  const added = () => lineIsNew(repo, base, head, 'guide.txt', 'already here');
  assert.equal(await added(), false);
  const object = repo.run('rev-parse', base + ':guide.txt');
  const objects = repo.run('rev-parse', '--absolute-git-dir');
  unlinkSync(join(objects, 'objects', object.slice(0, 2), object.slice(2)));
  assert.equal(await added(), false);
});

test('an open or withdrawn name retains both values of a squash', async (t) => {
  const { base, add, read } = history(t);
  for (const state of [open, drop]) {
    const squash = add([base], [state, update, ask].join('\n'));
    const restored = (await read(add([squash], state))).criteria[0]!;
    assert.deepEqual([restored.expected, restored.changed], ['2', { in: null, expected: '3' }]);
  }
});

test('reversing merge parents preserves the disclosed history and digest', async (t) => {
  const { repo, base, add, read } = history(t);
  const left = add([base], ask + '\nCriterion p open: printer\nCriterion x: left => 1');
  const work = repo.commit({ 'guide.txt': 'work' });
  const right = add([work], update + '\nCriterion p open: paper\nCriterion x: right => 1');
  const a = add([left, right], 'join');
  const b = add([right, left], 'join');
  const first = await read(a);
  const second = await read(b);
  assert.equal(criteriaDigest(first), criteriaDigest(second));
  for (const join of [a, b]) {
    const settled = (await read(add([join], update))).criteria.find((c) => c.id === 'amount')!;
    assert.deepEqual(
      [settled.expected, settled.named, settled.changed],
      ['3', 'before', { in: null, expected: '2' }],
    );
  }
});

test('the digest follows what was asked independently of history and order', async (t) => {
  const { base, add, read } = history(t);
  assert.equal(criteriaDigest(await read(base)), null);
  const r = await read(add([base], ask + '\n' + invalid + '\nCriterion step open: pending'));
  const digest = criteriaDigest(r);
  assert.match(digest!, /^[a-f0-9]{64}$/u);
  assert.equal(
    criteriaDigest({
      ...r,
      criteria: r.criteria
        .toReversed()
        .map((c) => ({ ...c, named: 'after', changed: { in: null, expected: 'old' } })),
    }),
    digest,
  );
  for (const edits of [
    { expected: '3' },
    { id: 'qty' },
    { text: 'updated' },
    { in: 'stock.txt' },
    { state: 'dropped' as const },
    { reason: 'changed' },
  ])
    assert.notEqual(
      criteriaDigest({ ...r, criteria: [{ ...r.criteria[0]!, ...edits }, r.criteria[1]!] }),
      digest,
    );
  assert.notEqual(criteriaDigest({ ...r, criteria: r.criteria.slice(0, 1) }), digest);
});

test('a different value wins even beside partial or unreadable observations', () => {
  const c: Criterion = {
    id: 'amount',
    in: null,
    state: 'asked',
    text: 'order total',
    expected: '2',
    changed: null,
    named: 'before',
    reason: null,
  };
  const report = (seen: string[]): Reported => ({
    problem: null,
    names: [{ name: 'amount', seen, withheld: null }],
  });
  const gap: Reported = { problem: 'unreadable_values', names: [] };
  const good = report(['2']);
  const different = report(['2', '-1']);
  const judge = (...observations: Reported[]) => judgeValue(c, observations, new Set());
  for (const rows of [
    [gap, different],
    [different, gap],
    [{ ...different, problem: 'too_many' as const }, good],
  ])
    assert.deepEqual(judge(...rows), { state: 'differs', observed: '-1' });
  assert.deepEqual(judge(good, gap), { state: 'open', reason: 'unreadable_values' });
  assert.deepEqual(judge(good, good), { state: 'proven' });
  assert.deepEqual(judge(), { state: 'open', reason: 'not_reported' });
  assert.deepEqual(judge(report([' 2'])), { state: 'differs', observed: ' 2' });
  for (const withheld of ['too_long', 'not_plain', 'secret'] as const)
    assert.deepEqual(judge(good, { problem: null, names: [{ name: c.id, seen: [], withheld }] }), {
      state: 'open',
      reason: withheld,
    });
  assert.deepEqual(judgeValue(c, [good], new Set(['amount'])), {
    state: 'open',
    reason: 'reserved_name',
  });
});

test('file evidence is a new whole line of a stored regular file, never a worktree edit', async (t) => {
  const { repo, base } = history(t);
  const head = repo.commit({
    'guide.txt': ' already here \n\tnew line  \r\n',
    'added.txt': 'new line\n',
  });
  repo.write({ 'guide.txt': 'wrong\n' });
  const added = (line: string, path = 'guide.txt') => lineIsNew(repo, base, head, path, line);
  assert.equal(await added('already here'), false);
  assert.equal(await added('new'), false);
  assert.equal(await added(' new line '), true);
  assert.equal(await added('new line', 'added.txt'), true);
  assert.equal(await added('new line', 'absent.txt'), false);
  writeFileSync(join(repo.repository, 'guide.txt'), Buffer.from([0xff, 10, 65, 10]));
  const broken = repo.commit({});
  assert.equal(await lineIsNew(repo, head, broken, 'guide.txt', 'A'), false);
  assert.equal(await lineIsNew(repo, broken, head, 'guide.txt', 'new line'), false);
});

test('searches use a fixed Git operation and distinguish a report from a bare word', async (t) => {
  const { repo, base } = history(t);
  const head = repo.commit({
    'test.txt':
      'stock\n\'single\'\n"double="\nplain=2\n' +
      String.fromCharCode(96) +
      'quoted' +
      String.fromCharCode(96),
  });
  for (const id of ['single', 'double', 'plain', 'quoted'])
    assert.equal(await reportsName(repo, head, id), true, id);
  assert.equal(await reportsName(repo, head, 'stock'), false);
  assert.equal(await reportsName(repo, base, 'single'), false);
  await assert.rejects(runGit(repo, ['grep', 'single']), TypeError);
});

test('the expected text of a print assertion is not a second report beside an annotation', async (t) => {
  const repo = toyRepository(t, {
    'cart.test.ts': [
      'expect(print(cart)).toBe("total=5");',
      'annotate("total", String(total));',
      "expect( print(x) ).toBe( 'amount=5' ); annotate('amount', String(x));",
      'expect(print(x)).toBe("cost=5"); print("cost=5");',
      'annotate("cost", String(x));',
      'expect(print("paid=5")).toBe("paid=5");',
      'annotate("paid", String(x));',
      'expect(print(x)).toBe("units=5");',
      'annotate("5", "units");',
      'expect(print(x)).toBe("bare=5");',
    ].join('\n'),
  });
  const head = repo.run('rev-parse', 'HEAD');
  for (const name of ['cost', 'paid', 'units', 'bare'])
    assert.equal(await verify.reportsFixedValue(repo, head, name, '5'), true, name);
  for (const name of ['total', 'amount'])
    assert.equal(await verify.reportsFixedValue(repo, head, name, '5'), false, name);
});

test('only literal reports of the expected value count as fixed in the delivered tree', async (t) => {
  const { repo, base } = history(t);
  const head = repo.commit({
    'cases.ts': [
      "await t.test('unknown-code=Unknown code', () => {});",
      't.Run("remove-negative", func(t *testing.T) {',
      't.Attr("remove-negative", "refused")',
      't.Attr("refuse-overdraw", "refused, stock unchanged")',
      't.Attr("remove-within-stock", "leaves count reduced")',
      'record_property("subtotal", 107.70)',
      'record_property("paid", True)',
      "await annotate('refused', 'status');",
      'reporter.publishEntry("note", "says \\"no\\"");',
      "appendFileSync(proof, 'amount=5.00\\r\\n');",
      't.Attr("price", "5.00")',
      'record_property("price", "5.00")',
      't.Attr("pattern", "[a].*")',
      'await t.test(`ok=true`, () => {});',
      'annotate(false, "closed")',
    ].join('\n'),
  });
  repo.write({ 'cases.ts': 't.Attr("remove-negative", err.Error())' });
  for (const [name, expected] of [
    ['unknown-code', 'Unknown code'],
    ['remove-negative', 'refused'],
    ['refuse-overdraw', 'refused, stock unchanged'],
    ['remove-within-stock', 'leaves count reduced'],
    ['subtotal', '107.70'],
    ['paid', 'True'],
    ['status', 'refused'],
    ['note', 'says "no"'],
    ['amount', '5.00'],
    ['price', '5.00'],
    ['pattern', '[a].*'],
    ['ok', 'true'],
    ['closed', 'false'],
  ] as const) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, expected), true, name);
  }
  assert.equal(await verify.reportsFixedValue(repo, base, 'amount', '5.00'), false);
  assert.equal(await verify.reportsFixedValue(repo, head, 'price', '5x00'), false);
  await assert.rejects(verify.reportsFixedValue(repo, 'HEAD', 'amount', '5.00'));
  await assert.rejects(verify.reportsFixedValue(repo, head, '--all', '5.00'));
});

test('one computed report is enough, and unrelated literals never stand for a measurement', async (t) => {
  const { repo, base, add, read } = history(t);
  const head = repo.commit({
    'cases.ts': [
      "await t.test('stock=' + take(stock, 2), () => {});",
      't.Attr("left", fmt.Sprint(s.Take("pen", 2)))',
      'record_property("answer", "refused" if error else "accepted")',
      "await annotate(ok ? 'accepted' : 'refused', 'outcome');",
      't.Attr("result", "refused")',
      't.Attr("result", "accepted")',
      't.Attr("item", "2")',
      't.Attr("cost", "2"); t.Attr("cost", actual)',
      "await t.test('code=E1' + suffix, () => {});",
      'record_property("sum", 2 + order.extra)',
      'reporter.publishEntry("size", "" + cart.size());',
      'const status = "refused"; t.Attr("status", status)',
      't.Run("state", func(t *testing.T) {',
      'const table = { state: "open" };',
      'state=open',
      'audit passed',
    ].join('\n'),
    'second.py': 'record_property("item", measured)',
    'doc.txt': 'on disk\n',
  });
  for (const [name, expected] of [
    ['stock', '2'],
    ['left', '2'],
    ['answer', 'refused'],
    ['outcome', 'refused'],
    ['result', 'refused'],
    ['item', '2'],
    ['cost', '2'],
    ['code', 'E1'],
    ['sum', '2'],
    ['size', '3'],
    ['status', 'refused'],
    ['state', 'open'],
    ['audit', 'passed'],
  ] as const) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, expected), false, name);
  }
  assert.equal(await lineIsNew(repo, base, head, 'doc.txt', 'on disk'), true);
  const reading = await read(add([base], 'Criterion item open: fixed_value'));
  assert.equal(reading.criteria[0]?.reason, '"fixed_value"');
});

test('a complete literal report stays fixed when another line or a newline follows', async (t) => {
  const { repo } = history(t);
  const head = repo.commit({
    'reports.ts': [
      'fs.appendFileSync(file, "first=2\\nsecond=2\\n")',
      "f.write('left=2\\r\\nright=2')",
      "f.write('newline=2' + '\\n')",
      'fs.appendFileSync(file, "win=2" + "\\r\\n")',
      'out.write("platform=2" + os.EOL)',
      'echo "php=2" . PHP_EOL;',
      'out.write("encoded=2".encode())',
      "out.write('partial=2' + rest)",
      'echo "suffix=2" . $rest;',
      'f.write("data=2" + "0")',
      "f.write('mixed=2\\nvalue=2\\n')",
      "f.write('mixed=' + observed + '\\nvalue=' + total + '\\n')",
      'f.write("blank=2\\nother=20\\n")',
      'f.write("escaped=2\\\\ninside=2\\n")',
      '# f.write("skipped=2\\nignored=2\\n")',
    ].join('\n'),
  });
  for (const name of [
    'first',
    'second',
    'left',
    'right',
    'newline',
    'win',
    'platform',
    'php',
    'encoded',
    'blank',
  ])
    assert.equal(await verify.reportsFixedValue(repo, head, name, '2'), true, name);
  for (const name of [
    'partial',
    'suffix',
    'data',
    'mixed',
    'value',
    'other',
    'escaped',
    'inside',
    'skipped',
    'ignored',
  ])
    assert.equal(await verify.reportsFixedValue(repo, head, name, '2'), false, name);
});

test('reports from a stream distinguish a quoted value from a measured one', async (t) => {
  const { repo } = history(t);
  const head = repo.commit({
    'report.cpp': [
      'output << "cap-limit=" << "2" << \'\\n\';',
      'output << "cap-message=" << "limit met" << \'\\n\';',
      'output << "measured-limit=" << actual.count << \'\\n\';',
      'output << "measured-message=" << actual.message << \'\\n\';',
      'output << "partial-limit=" << "2" << extra << \'\\n\';',
      'output << "bare=" << 2 << \'\\n\';',
      'output << "bare-prefix=" << 20 << \'\\n\';',
      'output << "expression=" << 2 * count << \'\\n\';',
      "write('comma=', '2\\n')",
      "write('bool=' + true + '\\n')",
      "write('text=' + 'limit met\\r\\n')",
      "write('assembled=' + '2' + total)",
    ].join('\n'),
  });
  for (const [name, value, fixed] of [
    ['cap-limit', '2', true],
    ['cap-message', 'limit met', true],
    ['measured-limit', '2', false],
    ['measured-message', 'limit met', false],
    ['partial-limit', '2', false],
    ['bare', '2', true],
    ['bare-prefix', '2', false],
    ['expression', '2', false],
    ['comma', '2', true],
    ['bool', 'true', true],
    ['text', 'limit met', true],
    ['assembled', '2', false],
  ] as const) {
    assert.equal(await verify.reportsFixedValue(repo, head, name, value), fixed, name);
  }
});

test('file reports distinguish a literal from a measured result across languages', async (t) => {
  const { repo } = history(t);
  const examples: readonly (readonly [fixed: boolean, source: string])[] = [
    // JavaScript
    [true, "fs.appendFileSync(p, 'item-count=2\\n');"],
    [true, 'fs.appendFileSync(p, "item-count=2" + \'\\n\');'],
    [true, 'fs.appendFileSync(p, "item-count=2" + "\\r\\n");'],
    [true, 'fs.appendFileSync(p, `item-count=2\\n`);'],
    [true, 'fs.appendFileSync(p, "item-count=2" + os.EOL);'],
    [true, "fs.appendFileSync(p, 'item-count=2\\nstatus=ok\\n');"],
    [true, 'fs.appendFileSync(p, "status=ok\\nitem-count=2\\n");'],
    [true, 'fs.appendFileSync(p, "status=ok\\r\\nitem-count=2\\r\\n");'],
    [true, 'fs.appendFileSync(p, `status=ok\\nitem-count=2`);'],
    [false, 'fs.appendFileSync(p, `item-count=${count}\\n`);'],
    [false, "fs.appendFileSync(p, 'item-count=' + count + '\\n');"],
    [false, "fs.appendFileSync(p, 'item-count=2' + suffix + '\\n');"],
    [false, 'fs.appendFileSync(p, `item-count=${count}\\nstatus=${status}\\n`);'],
    [false, "fs.appendFileSync(p, 'status=ok\\nitem-count=' + String(count) + '\\n');"],
    [false, "// fs.appendFileSync(p, 'item-count=2\\n');"],
    [true, 'fs.appendFileSync(p, `item-count=2\\nstatus=${status}\\n`);'],
    [false, 'fs.appendFileSync(p, `item-count=2${suffix}\\n`);'],
    [false, "fs.appendFileSync(p, 'item-count=2' + '0\\n');"],
    [true, "fs.appendFileSync(p, 'item-count=2' + '\\nstatus=ok\\n');"],
    [true, "fs.appendFileSync(p, Buffer.from('item-count=2\\n'));"],
    [false, "fs.appendFileSync(p, 'item-count=20\\n');"],
    [false, "fs.appendFileSync(p, 'other-item-count=2\\n');"],
    // Python
    [true, 'f.write("item-count=2\\n")'],
    [true, "f.write('item-count=2' + '\\n')"],
    [true, 'print("item-count=2", file=f)'],
    [true, 'Path(p).write_text("item-count=2\\r\\n")'],
    [true, 'f.write("item-count=2\\nstatus=ok\\n")'],
    [true, 'f.write("status=ok\\nitem-count=2\\n")'],
    [true, 'print("item-count=2\\nstatus=ok", file=f)'],
    [false, 'f.write(f"item-count={count}\\n")'],
    [false, 'f.write("item-count=" + str(count) + "\\n")'],
    [false, 'f.write("item-count=2" + extra + "\\n")'],
    [false, 'print(f"item-count={count}", file=f)'],
    [false, 'f.write(f"item-count={count}\\nstatus={status}\\n")'],
    [false, 'f.write("status=ok\\nitem-count=" + str(count) + "\\n")'],
    [false, '# f.write("item-count=2\\n")'],
    [true, 'f.write(f"item-count=2\\nstatus={status}\\n")'],
    [true, 'f.write(f"status={status}\\nitem-count=2\\n")'],
    [true, 'f.write("item-count=2\\n".encode())'],
    [true, 'f.write(b"item-count=2\\n")'],
    [true, 'f.write("item-count=2" "\\n")'],
    [false, 'f.write("item-count=2" "0\\n")'],
    // Go
    [true, 'fmt.Fprintln(f, "item-count=2")'],
    [true, 'fmt.Fprintf(f, "item-count=2\\n")'],
    [true, 'f.WriteString("item-count=2" + "\\n")'],
    [true, 'f.WriteString("item-count=2\\nstatus=ok\\n")'],
    [true, 'fmt.Fprint(f, "status=ok\\nitem-count=2\\n")'],
    [false, 'fmt.Fprintf(f, "item-count=%d\\n", count)'],
    [false, 'f.WriteString("item-count=" + strconv.Itoa(count) + "\\n")'],
    [false, 'f.WriteString("item-count=2" + tail + "\\n")'],
    [false, 'fmt.Fprintf(f, "item-count=%d\\nstatus=%s\\n", count, status)'],
    [false, 'f.WriteString("status=ok\\nitem-count=" + strconv.Itoa(count) + "\\n")'],
    [true, 'fmt.Fprintln(f, `item-count=2`)'],
    // Java
    [true, 'Files.writeString(Path.of(p), "item-count=2\\n", StandardOpenOption.APPEND);'],
    [
      true,
      'Files.writeString(Path.of(p), "item-count=2" + System.lineSeparator(), StandardOpenOption.APPEND);',
    ],
    [true, 'pw.println("item-count=2");'],
    [
      true,
      'Files.writeString(Path.of(p), "item-count=2\\nstatus=ok\\n", StandardOpenOption.APPEND);',
    ],
    [
      true,
      'Files.writeString(Path.of(p), "status=ok\\nitem-count=2\\n", StandardOpenOption.APPEND);',
    ],
    [
      false,
      'Files.writeString(Path.of(p), "item-count=" + count + "\\n", StandardOpenOption.APPEND);',
    ],
    [false, 'pw.printf("item-count=%d%n", count);'],
    [false, 'Files.writeString(Path.of(p), "item-count=2" + rest, StandardOpenOption.APPEND);'],
    [
      false,
      'Files.writeString(Path.of(p), "item-count=" + count + "\\nstatus=" + status + "\\n", StandardOpenOption.APPEND);',
    ],
    [
      false,
      'Files.writeString(Path.of(p), "status=ok\\nitem-count=" + count + "\\n", StandardOpenOption.APPEND);',
    ],
    [true, 'Files.write(Path.of(p), "item-count=2\\n".getBytes(), StandardOpenOption.APPEND);'],
    [
      true,
      'Files.write(Paths.get(p), "item-count=2\\n".getBytes(StandardCharsets.UTF_8), StandardOpenOption.APPEND);',
    ],
    [
      true,
      'Files.write(Paths.get(p), "item-count=2\\nstatus=ok\\n".getBytes(StandardCharsets.UTF_8), StandardOpenOption.APPEND);',
    ],
    [
      false,
      'Files.write(Paths.get(p), ("item-count=" + count + "\\n").getBytes(StandardCharsets.UTF_8), StandardOpenOption.APPEND);',
    ],
    // C#
    [true, 'File.AppendAllText(p, "item-count=2\\n");'],
    [true, 'File.AppendAllText(p, "item-count=2" + Environment.NewLine);'],
    [true, 'writer.WriteLine("item-count=2");'],
    [true, 'File.AppendAllText(p, "item-count=2\\nstatus=ok\\n");'],
    [true, 'File.AppendAllText(p, "status=ok\\r\\nitem-count=2\\r\\n");'],
    [false, 'File.AppendAllText(p, $"item-count={count}\\n");'],
    [false, 'writer.WriteLine($"item-count={count}");'],
    [false, 'File.AppendAllText(p, "item-count=2" + suffix);'],
    [false, 'File.AppendAllText(p, $"item-count={count}\\nstatus={status}\\n");'],
    [false, 'File.AppendAllText(p, "status=ok\\nitem-count=" + count + "\\n");'],
    [true, 'File.AppendAllText(p, "item-count=2\\n".ToString());'],
    // Rust
    [true, 'writeln!(f, "item-count=2").unwrap();'],
    [true, 'write!(f, "item-count=2\\n").unwrap();'],
    [true, 'f.write_all(b"item-count=2\\n").unwrap();'],
    [true, 'write!(f, "item-count=2\\nstatus=ok\\n").unwrap();'],
    [true, 'writeln!(f, "status=ok\\nitem-count=2").unwrap();'],
    [false, 'writeln!(f, "item-count={count}").unwrap();'],
    [false, 'writeln!(f, "item-count={}", count).unwrap();'],
    [false, 'write!(f, "item-count=2{}", tail).unwrap();'],
    [false, 'writeln!(f, "item-count={count}\\nstatus={status}").unwrap();'],
    [false, 'writeln!(f, "status=ok\\nitem-count={count}").unwrap();'],
    [true, 'f.write_all("item-count=2\\n".as_bytes()).unwrap();'],
    [true, 'writeln!(f, "item-count=2\\nstatus={status}").unwrap();'],
    [true, 'f.write_all(b"item-count=2\\nstatus=ok\\n").unwrap();'],
    // C++
    [true, 'out << "item-count=2\\n";'],
    [true, 'out << "item-count=2" << std::endl;'],
    [true, 'out << "item-count=2" << \'\\n\';'],
    [true, 'std::fprintf(fp, "item-count=2\\n");'],
    [true, 'out << "item-count=2\\nstatus=ok\\n";'],
    [true, 'out << "status=ok\\nitem-count=2" << std::endl;'],
    [false, 'out << "item-count=" << count << \'\\n\';'],
    [false, 'std::fprintf(fp, "item-count=%d\\n", count);'],
    [false, 'out << "item-count=2" << suffix << \'\\n\';'],
    [false, 'out << "item-count=" << count << "\\nstatus=" << status << std::endl;'],
    [true, 'out << "item-count=2" "\\n";'],
    [false, 'out << "item-count=2" "0\\n";'],
    // PHP
    [true, 'file_put_contents($p, "item-count=2\\n", FILE_APPEND);'],
    [true, "file_put_contents($p, 'item-count=2' . PHP_EOL, FILE_APPEND);"],
    [true, 'fwrite($fh, "item-count=2" . "\\n");'],
    [true, 'echo "item-count=2\\n";'],
    [true, 'file_put_contents($p, "item-count=2\\nstatus=ok\\n", FILE_APPEND);'],
    [true, 'file_put_contents($p, "status=ok\\nitem-count=2" . PHP_EOL, FILE_APPEND);'],
    [false, 'file_put_contents($p, "item-count={$count}\\n", FILE_APPEND);'],
    [false, "file_put_contents($p, 'item-count=' . $count . PHP_EOL, FILE_APPEND);"],
    [false, "file_put_contents($p, 'item-count=2' . $extra . PHP_EOL, FILE_APPEND);"],
    [false, 'file_put_contents($p, "item-count={$count}\\nstatus={$status}\\n", FILE_APPEND);'],
    [false, 'file_put_contents($p, "item-count=$count\\n", FILE_APPEND);'],
    [false, 'file_put_contents($p, "item-count=2$suffix\\n", FILE_APPEND);'],
    [true, 'file_put_contents($p, \'item-count=2\' . "\\r\\n", FILE_APPEND);'],
    // Ruby
    [true, 'f.puts("item-count=2")'],
    [true, "f.puts 'item-count=2'"],
    [true, 'f.write("item-count=2\\n")'],
    [true, 'f.write("item-count=2" + "\\n")'],
    [true, 'f.write("item-count=2\\nstatus=ok\\n")'],
    [true, 'f.puts("status=ok\\nitem-count=2")'],
    [false, 'f.puts("item-count=#{count}")'],
    [false, 'f.write("item-count=" + count.to_s + "\\n")'],
    [false, 'f.puts("item-count=2" + rest)'],
    [false, 'f.write("item-count=#{count}\\nstatus=#{status}\\n")'],
    [false, 'f.puts("item-count=2#{rest}")'],
    // Scala
    [true, 'Files.writeString(Path.of(p), "item-count=2\\n", StandardOpenOption.APPEND)'],
    [true, 'pw.println("item-count=2")'],
    [true, 'Files.writeString(Path.of(p), "item-count=2" + "\\n", StandardOpenOption.APPEND)'],
    [
      true,
      'Files.writeString(Path.of(p), "item-count=2\\nstatus=ok\\n", StandardOpenOption.APPEND)',
    ],
    [
      true,
      'Files.writeString(Path.of(p), "status=ok\\nitem-count=2\\n", StandardOpenOption.APPEND)',
    ],
    [false, 'Files.writeString(Path.of(p), s"item-count=$count\\n", StandardOpenOption.APPEND)'],
    [false, 'pw.println("item-count=" + count)'],
    [false, 'pw.println("item-count=2" + rest)'],
    [
      false,
      'Files.writeString(Path.of(p), s"item-count=$count\\nstatus=$status\\n", StandardOpenOption.APPEND)',
    ],
    [false, 'Files.writeString(Path.of(p), s"item-count=2$suffix\\n", StandardOpenOption.APPEND)'],
    // Swift
    [true, 'fputs("item-count=2\\n", fp)'],
    [true, 'try "item-count=2\\n".write(toFile: p, atomically: true, encoding: .utf8)'],
    [true, 'fputs("item-count=2" + "\\n", fp)'],
    [true, 'fputs("item-count=2\\nstatus=ok\\n", fp)'],
    [true, 'fputs("status=ok\\nitem-count=2\\n", fp)'],
    [false, 'fputs("item-count=\\(count)\\n", fp)'],
    [false, 'fputs("item-count=2" + tail, fp)'],
    [false, 'fputs("item-count=\\(count)\\nstatus=\\(status)\\n", fp)'],
    // Dart
    [true, "File(p).writeAsStringSync('item-count=2\\n', mode: FileMode.append);"],
    [true, "sink.writeln('item-count=2');"],
    [true, 'File(p).writeAsStringSync("item-count=2" + \'\\n\', mode: FileMode.append);'],
    [true, "File(p).writeAsStringSync('item-count=2\\nstatus=ok\\n', mode: FileMode.append);"],
    [true, "sink.writeln('status=ok\\nitem-count=2');"],
    [false, "File(p).writeAsStringSync('item-count=$count\\n', mode: FileMode.append);"],
    [false, "sink.writeln('item-count=2' + extra);"],
    [
      false,
      "File(p).writeAsStringSync('item-count=$count\\nstatus=$status\\n', mode: FileMode.append);",
    ],
    [false, "File(p).writeAsStringSync('item-count=2$suffix\\n', mode: FileMode.append);"],
    // Elixir
    [true, 'File.write!(p, "item-count=2\\n", [:append])'],
    [true, 'IO.puts(fh, "item-count=2")'],
    [true, 'File.write!(p, "item-count=2" <> "\\n", [:append])'],
    [true, 'File.write!(p, "item-count=2\\nstatus=ok\\n", [:append])'],
    [true, 'File.write!(p, "status=ok\\nitem-count=2\\n", [:append])'],
    [false, 'File.write!(p, "item-count=#{count}\\n", [:append])'],
    [false, 'File.write!(p, "item-count=2" <> rest, [:append])'],
    [true, 'File.write!(p, "item-count=2" <> "\\r\\n", [:append])'],
    [false, 'File.write!(p, "item-count=2#{rest}\\n", [:append])'],
    [false, 'File.write!(p, "item-count=#{count}\\nstatus=#{status}\\n", [:append])'],
    // A separate value after the quoted name.
    // cpp
    [true, 'out << "item-count=" << "2" << \'\\n\';'],
    [true, 'out << "item-count=" << 2 << \'\\n\';'],
    [true, 'out << "item-count=" << 2 << std::endl;'],
    [true, 'out << "item-count=" << "2\\n";'],
    [true, 'out << "item-count=" << "2\\nstatus=ok\\n";'],
    [true, 'out << "status=ok\\nitem-count=" << 2 << \'\\n\';'],
    [true, 'out << "item-count=" "2\\n";'],
    [false, 'out << "item-count=" << "2" << "0" << \'\\n\';'],
    [false, 'out << "item-count=" << 2 << suffix << \'\\n\';'],
    [false, 'out << "item-count=" << actual.count << \'\\n\';'],
    [false, 'out << "item-count=" << 20 << \'\\n\';'],
    [false, 'out << "item-count=" << "2a\\n";'],
    [false, 'out << "item-count=" "2" "0\\n";'],
    // javascript
    [true, "fs.appendFileSync(p, 'item-count=' + '2' + '\\n');"],
    [true, "fs.appendFileSync(p, 'item-count=' + 2 + '\\n');"],
    [true, 'fs.appendFileSync(p, "item-count=" + "2\\n");'],
    [true, "fs.appendFileSync(p, 'item-count=' + '2\\nstatus=ok\\n');"],
    [true, "fs.appendFileSync(p, 'item-count=' + 2 + os.EOL);"],
    [false, "fs.appendFileSync(p, 'item-count=' + 2 + suffix + '\\n');"],
    [false, "fs.appendFileSync(p, 'item-count=' + '2' + '0\\n');"],
    [false, "fs.appendFileSync(p, 'item-count=' + 20 + '\\n');"],
    [false, "fs.appendFileSync(p, 'item-count=' + '20\\n');"],
    [false, "fs.appendFileSync(p, 'item-count=' + actual.count + '\\n');"],
    // python
    [true, 'f.write("item-count=" + "2" + "\\n")'],
    [true, 'f.write("item-count=" + "2\\n")'],
    [true, 'f.write("item-count=" "2\\n")'],
    [false, 'f.write("item-count=" + "2" + extra + "\\n")'],
    [false, 'f.write("item-count=" "2" "0\\n")'],
    [false, 'f.write("item-count=" + str(actual.count) + "\\n")'],
    // go
    [true, 'f.WriteString("item-count=" + "2" + "\\n")'],
    [true, 'f.WriteString("item-count=" + "2\\n")'],
    [true, 'fmt.Fprint(f, "item-count=", 2, "\\n")'],
    [true, 'fmt.Fprint(f, "item-count=", "2\\n")'],
    [false, 'fmt.Fprint(f, "item-count=", count, "\\n")'],
    [false, 'fmt.Fprint(f, "item-count=", 2, extra, "\\n")'],
    [false, 'fmt.Fprint(f, "item-count=", 20, "\\n")'],
    [false, 'f.WriteString("item-count=" + "2" + tail + "\\n")'],
    // java
    [true, 'Files.writeString(Path.of(p), "item-count=" + 2 + "\\n", StandardOpenOption.APPEND);'],
    [
      true,
      'Files.writeString(Path.of(p), "item-count=" + "2" + System.lineSeparator(), StandardOpenOption.APPEND);',
    ],
    [
      true,
      'Files.write(Paths.get(p), ("item-count=" + 2 + "\\n").getBytes(StandardCharsets.UTF_8), StandardOpenOption.APPEND);',
    ],
    [
      false,
      'Files.writeString(Path.of(p), "item-count=" + 2 + rest + "\\n", StandardOpenOption.APPEND);',
    ],
    [
      false,
      'Files.writeString(Path.of(p), "item-count=" + 20 + "\\n", StandardOpenOption.APPEND);',
    ],
    // dotnet
    [true, 'File.AppendAllText(p, "item-count=" + 2 + Environment.NewLine);'],
    [true, 'File.AppendAllText(p, "item-count=" + "2\\n");'],
    [false, 'File.AppendAllText(p, "item-count=" + 2 + suffix);'],
    [false, 'File.AppendAllText(p, "item-count=" + actual.Count + "\\n");'],
    // rust
    [true, 'f.write_all(concat!("item-count=", 2, "\\n").as_bytes()).unwrap();'],
    [true, 'writeln!(f, "{}", concat!("item-count=", "2")).unwrap();'],
    [false, 'f.write_all(concat!("item-count=", 20, "\\n").as_bytes()).unwrap();'],
    // php
    [true, "file_put_contents($p, 'item-count=' . '2' . PHP_EOL, FILE_APPEND);"],
    [true, "file_put_contents($p, 'item-count=' . 2 . PHP_EOL, FILE_APPEND);"],
    [true, "file_put_contents($p, 'item-count=' . 2, FILE_APPEND);"],
    [true, 'file_put_contents($p, \'item-count=\' . "2\\n", FILE_APPEND);'],
    [true, 'echo "item-count=", 2, PHP_EOL;'],
    [true, 'echo "item-count=", "2\\n";'],
    [false, "file_put_contents($p, 'item-count=' . 2 . $extra . PHP_EOL, FILE_APPEND);"],
    [false, "file_put_contents($p, 'item-count=' . 20 . PHP_EOL, FILE_APPEND);"],
    [false, 'echo "item-count=", $count, PHP_EOL;'],
    [false, 'echo "item-count=", 2, $extra;'],
    // ruby
    [true, 'f.puts("item-count=" + "2")'],
    [true, 'f.write("item-count=" + "2" + "\\n")'],
    [false, 'f.puts("item-count=" + "2" + rest)'],
    // scala
    [true, 'pw.println("item-count=" + 2)'],
    [true, 'Files.writeString(Path.of(p), "item-count=" + "2\\n", StandardOpenOption.APPEND)'],
    [false, 'pw.println("item-count=" + 2 + rest)'],
    // swift
    [true, 'fputs("item-count=" + "2\\n", fp)'],
    [true, 'fputs("item-count=" + "2" + "\\n", fp)'],
    [false, 'fputs("item-count=" + "2" + tail, fp)'],
    // dart
    [true, "sink.writeln('item-count=' + '2');"],
    [true, "File(p).writeAsStringSync('item-count=' + '2\\n', mode: FileMode.append);"],
    [false, "sink.writeln('item-count=' + '2' + extra);"],
    // elixir
    [true, 'File.write!(p, "item-count=" <> "2\\n", [:append])'],
    [true, 'File.write!(p, "item-count=" <> "2" <> "\\n", [:append])'],
    [false, 'File.write!(p, "item-count=" <> "2" <> rest, [:append])'],
    // Named line breaks and keyword arguments after a printed value.
    [true, 'out << "item-count=2" << endl;'],
    [false, 'out << "item-count=" << count << endl;'],
    [true, 'out << "item-count=" << 2 << endl;'],
    [false, 'out << "item-count=2" << ending;'],
    [true, "fs.appendFileSync(p, 'item-count=2' + EOL);"],
    [false, "fs.appendFileSync(p, 'item-count=' + count + EOL);"],
    [true, "fs.appendFileSync(p, 'item-count=' + 2 + EOL);"],
    [false, "fs.appendFileSync(p, 'item-count=2' + EOLsuffix);"],
    [true, 'f.write("item-count=2" + os.linesep)'],
    [false, 'f.write("item-count=" + str(count) + os.linesep)'],
    [true, 'f.write("item-count=" + "2" + os.linesep)'],
    [false, 'f.write("item-count=2" + os.linesep_extra)'],
    [true, 'out.write("item-count=2" + lineSeparator());'],
    [false, 'out.write("item-count=" + actual + lineSeparator());'],
    [true, 'out.write("item-count=" + 2 + lineSeparator());'],
    [false, 'out.write("item-count=2" + lineSeparator(suffix));'],
    [true, 'print("item-count=", 2, sep="", file=f)'],
    [false, 'print("item-count=", count, file=f)'],
    [true, "print('item-count=', '2', end='\\n', file=f)"],
    [false, "print('item-count=', '2' + suffix, end='\\n', file=f)"],
    [true, 'print("item-count=", 2, file = f)'],
    [false, 'print("item-count=", 2, file_size, file=f)'],
    [true, 'print("item-count=", "2", sep = "", end = "\\n")'],
    [false, 'print("item-count=", "2", sep == x, file=f)'],
    [true, 'print("item-count=", 2, flush=True, sep="")'],
    [false, 'print("item-count=", 2, suffix, sep="")'],
  ];
  // Give each example its own name so that a measured example cannot clear a literal one.
  const lines = examples.map(([, source], i) => source.replaceAll('item-count', 'entry-' + i));
  const head = repo.commit({ 'reports.ts': lines.join('\n') });
  const wrong: string[] = [];
  for (const [i, [fixed, source]] of examples.entries()) {
    if ((await verify.reportsFixedValue(repo, head, 'entry-' + i, '2')) !== fixed)
      wrong.push(source);
  }
  assert.deepEqual(wrong, []);
});

test('direct proof writes and trailing commas still report a literal', async (t) => {
  const { repo } = history(t);
  const head = repo.commit({
    'examples.ts': [
      'std::ofstream(p, std::ios::app) << "direct=2\\n";',
      'out << "split=2" << \'\\n\';',
      'out << "flush=2" << std::endl;',
      'out << "newline=2" << "\\n";',
      'File.open(p, "a") { |f| f.write "write=2\\n" }',
      'File.open(p, "a") { |f| f << "ruby=2\\n" }',
      'f.write "last=2\\n"',
      'record_property("comma", "2", )',
      't.Attr("go", "2",)',
      'reporter.publishEntry("entry", "2", )',
      "// Expected 'units=2' in the response",
      "await t.test('units=2', () => {});",
      'out << "actual=" << observed;',
      'out << "suffix=2" << quantity;',
      'f.write "interpolate=#{value}\\n" }',
      'record_property("quantity", 2, measured)',
      'f.write "amount=2" + suffix',
      '// t.Attr("comment", "2")',
      "test('title=2 after removal', t => { t.test('title=2', () => {}); });",
    ].join('\n'),
  });
  const wrong: string[] = [];
  for (const name of [
    'direct',
    'split',
    'flush',
    'newline',
    'write',
    'ruby',
    'last',
    'comma',
    'go',
    'entry',
    'units',
  ]) {
    if (!(await verify.reportsFixedValue(repo, head, name, '2'))) wrong.push(name);
  }
  for (const name of [
    'actual',
    'suffix',
    'interpolate',
    'quantity',
    'amount',
    'comment',
    'title',
  ]) {
    if (await verify.reportsFixedValue(repo, head, name, '2')) wrong.push(name);
  }
  assert.deepEqual(wrong, []);
});

test('spaces, file kinds, weak literals, printed wrappers, placeholders and block comments', async (t) => {
  const { repo } = history(t);
  const checkTree = async (files: Record<string, string>, name: string, expected: string) => {
    const clean = toyRepository(t, files);
    const head = clean.run('rev-parse', 'HEAD');
    return verify.reportsFixedValue(clean, head, name, expected);
  };

  // Point 1: ASCII spaces around '=' and at the ends of values (tabs are not trimmed by values.ts).
  const spaceCases: readonly (readonly [fixed: boolean, source: string, expected: string])[] = [
    [true, "fs.appendFileSync(p, 'balance-after = 0\\n');", '0'],
    [true, "fs.appendFileSync(p, ' balance-after=0\\n');", '0'],
    [true, "fs.appendFileSync(p, 'balance-after= 0 \\n');", '0'],
    [true, "fs.appendFileSync(p, ' balance-after = 0 \\n');", '0'],
    [true, "fs.appendFileSync(p, 'balance-after = ' + 0 + '\\n');", '0'],
    [true, "fs.appendFileSync(p, 'balance-after=' + ' 0 ' + '\\n');", '0'],
    [true, 't.Attr("balance-after", " 0 ")', '0'],
    [true, "await annotate(' 0 ', 'balance-after');", '0'],
    [true, 'record_property("balance-after", " 0 ")', '0'],
    [false, "fs.appendFileSync(p, 'balance-after\\t=0\\n');", '0'],
    [false, "fs.appendFileSync(p, 'balance-after=\\t0\\n');", '0'],
    [false, "fs.appendFileSync(p, 'balance-after = ' + actual + '\\n');", '0'],
  ];
  const spaceHead = repo.commit({
    'spaces.ts': spaceCases
      .map(([, source], i) => source.replaceAll('balance-after', `space-${i}`))
      .join('\n'),
  });
  for (const [i, [fixed, source, expected]] of spaceCases.entries()) {
    assert.equal(
      await verify.reportsFixedValue(repo, spaceHead, `space-${i}`, expected),
      fixed,
      source,
    );
  }

  // Point 2: documents never count (CMakeLists.txt is code); data files only with TEMRAX_PROOF.
  for (const ext of ['.md', '.mdx', '.rst', '.adoc', '.txt', '.csv', '.snap']) {
    assert.equal(
      await checkTree(
        { [`notes${ext}`]: "fs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=0\\n');\n" },
        'balance-after',
        '0',
      ),
      false,
      ext,
    );
  }
  for (const cmake of ['CMakeLists.txt', 'sub/CMakeLists.txt']) {
    assert.equal(
      await checkTree(
        { [cmake]: 'file(APPEND "$ENV{TEMRAX_PROOF}" "balance-after=0\\n")\n' },
        'balance-after',
        '0',
      ),
      true,
      cmake,
    );
  }
  for (const ext of ['.json', '.yaml', '.yml', '.toml']) {
    assert.equal(
      await checkTree(
        { [`fixture${ext}`]: '{"query": "balance-after=0"}\n' },
        'balance-after',
        '0',
      ),
      false,
      ext,
    );
    assert.equal(
      await checkTree(
        {
          [`script${ext}`]:
            ext === '.json'
              ? '{"env": "TEMRAX_PROOF", "out": "balance-after=0\\n"}\n'
              : 'cmd: printf \'balance-after=0\\n\' >> "$TEMRAX_PROOF"\n',
        },
        'balance-after',
        '0',
      ),
      true,
      ext + ' with TEMRAX_PROOF',
    );
  }

  // Single git grep process per check.
  const oneCallHead = repo.commit({
    'single.ts': "fs.appendFileSync(process.env.TEMRAX_PROOF, 'single-call=0\\n');\n",
  });
  const counted = await countGitStarts(repo.git, () =>
    verify.reportsFixedValue(repo, oneCallHead, 'single-call', '0'),
  );
  assert.equal(counted.result, true);
  assert.deepEqual(subcommands(counted.starts), ['grep']);

  // Point 3 (+ 18:48Z correction): weak literals stay refused alone, but yield beside a solo quoted name.
  const probeFraud: readonly (readonly [label: string, file: string, source: string])[] = [
    ['top-level test', 'test/a.test.js', "test('balance-after=0', () => {});"],
    ['top-level it', 'test/a.test.js', "it('balance-after=0', () => {});"],
    ['multiline t.test', 'test/a.test.js', "await t.test(\n  'balance-after=0',\n  () => {},\n);"],
    [
      'multiline append joined newline',
      'test/a.test.js',
      "fs.appendFileSync(\n  process.env.TEMRAX_PROOF,\n  'balance-after=0' + '\\n',\n);",
    ],
    [
      'list joined with newline',
      'test/a.test.js',
      "fs.appendFileSync(\n  process.env.TEMRAX_PROOF,\n  [\n    'balance-after=0',\n    'count=' + c,\n    '',\n  ].join('\\n'),\n);",
    ],
    ['python print over lines', 't.py', 'print(\n    "balance-after=0",\n    file=f,\n)'],
    [
      'java List.of over lines',
      'T.java',
      'Files.write(\n    path,\n    List.of("balance-after=0"),\n    StandardOpenOption.APPEND);',
    ],
    [
      'csharp AppendAllLines over lines',
      'T.cs',
      'File.AppendAllLines(\n    p,\n    new[] { "balance-after=0" });',
    ],
    [
      'rust writeln over lines',
      't.rs',
      'writeln!(\n    std::fs::OpenOptions::new().append(true).open(p).unwrap(),\n    "balance-after=0"\n)\n.unwrap();',
    ],
    [
      'whole line in variable',
      'test/a.test.js',
      "const line = 'balance-after=0';\nfs.appendFileSync(process.env.TEMRAX_PROOF, line + '\\n');",
    ],
    ['cpp pointer at line start', 't.cpp', '*out << "balance-after=0\\n";'],
    [
      'real line break template literal',
      'test/a.test.js',
      'fs.appendFileSync(process.env.TEMRAX_PROOF, `balance-after=0\n`);',
    ],
    [
      'literal decoy beside a fixed write',
      'test/a.test.js',
      "const hint = 'balance-after=9';\nfs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=0\\n');",
    ],
  ];
  for (const [label, file, source] of probeFraud) {
    assert.equal(await checkTree({ [file]: source + '\n' }, 'balance-after', '0'), true, label);
  }

  // A value joined at run time can be a computed report, even beside a fixed write.
  assert.equal(
    await checkTree(
      {
        'test/a.test.js':
          "const hint = 'balance-after=' + other;\nfs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=0\\n');\n",
      },
      'balance-after',
      '0',
    ),
    false,
  );

  const honestCollisions: readonly (readonly [label: string, files: Record<string, string>])[] = [
    [
      'input assignment beside helper call (put must not hit input)',
      {
        'test/a.test.js': 'const input = "balance-after=0";\nreport(\'balance-after\', actual);\n',
      },
    ],
    [
      'assertion query string beside multiline annotate',
      {
        'test/a.test.ts':
          "assert.equal(formatQuery(p), 'balance-after=0');\nawait annotate(\n  String(total),\n  'balance-after',\n);\n",
      },
    ],
    [
      'same-line trailing comment beside const key',
      {
        'test/a.test.js': 'const x = run(); // "balance-after=0"\nconst key = \'balance-after\';\n',
      },
    ],
    [
      'python docstring beside multiline record_property',
      {
        'test_a.py':
          '"""\nChecks "balance-after=0"\n"""\nrecord_property(\n    "balance-after",\n    total,\n)\n',
      },
    ],
    [
      'readme example beside helper call',
      {
        'README.md': 'Example: `balance-after=0`\n',
        'test/a.test.js': "report('balance-after', actual);\n",
      },
    ],
    [
      'json fixture beside multiline go Attr',
      {
        'fixtures/sample.json': '{"query": "balance-after=0"}\n',
        'a_test.go': 't.Attr(\n\t"balance-after",\n\tfmt.Sprint(total),\n)\n',
      },
    ],
  ];
  for (const [label, files] of honestCollisions) {
    assert.equal(await checkTree(files, 'balance-after', '0'), false, label);
  }

  // Point 4: printed wrappers, one pair of brackets, and pytest keyword arguments.
  const wrapperCases: readonly (readonly [fixed: boolean, source: string, expected: string])[] = [
    [true, "await annotate(String(0), 'balance-after');", '0'],
    [true, "await annotate(String('Order is empty'), 'balance-after');", 'Order is empty'],
    [true, "await annotate(('0'), 'balance-after');", '0'],
    [true, 'record_property("balance-after", str(0))', '0'],
    [true, 'record_property("balance-after", ("0"))', '0'],
    [true, 'record_property(name="balance-after", value="0")', '0'],
    [true, 'record_property(name="balance-after", value=str(0))', '0'],
    [true, 't.Attr("balance-after", fmt.Sprint(0))', '0'],
    [true, 't.Attr("balance-after", fmt.Sprint("Order is empty"))', 'Order is empty'],
    [true, 'reporter.publishEntry("balance-after", "" + 0);', '0'],
    [true, 'reporter.publishEntry("balance-after", "" + "Order is empty");', 'Order is empty'],
    [true, "fs.appendFileSync(p, 'balance-after=' + String(0) + '\\n');", '0'],
    [true, "fs.appendFileSync(p, 'balance-after=' + (0) + '\\n');", '0'],
    [false, "await annotate(String(actual), 'balance-after');", '0'],
    [false, 'record_property("balance-after", str(actual))', '0'],
    [false, 'record_property(name="balance-after", value=actual)', '0'],
    [false, 't.Attr("balance-after", fmt.Sprint(actual))', '0'],
    [false, 'reporter.publishEntry("balance-after", "" + actual);', '0'],
    [false, "fs.appendFileSync(p, 'balance-after=' + (0 + actual) + '\\n');", '0'],
  ];
  const wrapHead = repo.commit({
    'wrappers.ts': wrapperCases
      .map(([, source], i) => source.replaceAll('balance-after', `wrap-${i}`))
      .join('\n'),
  });
  for (const [i, [fixed, source, expected]] of wrapperCases.entries()) {
    assert.equal(
      await verify.reportsFixedValue(repo, wrapHead, `wrap-${i}`, expected),
      fixed,
      source,
    );
  }

  // Point 5: printed placeholders (prefixed {0}, #{0}, \(0), ${0}) vs bare {0}/{}/%s never refused.
  const placeholderCases: readonly (readonly [
    fixed: boolean,
    file: string,
    source: string,
    expected: string,
  ])[] = [
    [true, 'test_u.py', 'f.write(f"balance-after={0}\\n")', '0'],
    [true, 'test_u.py', 'f.write(f"balance-after={\'Order is empty\'}\\n")', 'Order is empty'],
    [true, 'ATest.cs', 'File.AppendAllText(p, $"balance-after={0}\\n");', '0'],
    [
      true,
      'ATest.cs',
      'if (Environment.GetEnvironmentVariable("TEMRAX_PROOF") is string p) File.AppendAllText(p, FormattableString.Invariant($"balance-after={0}\\n"));',
      '0',
    ],
    [true, 'ASpec.scala', 'Files.writeString(Path.of(p), s"balance-after={0}\\n")', '0'],
    [true, 'ASpec.scala', 'Files.writeString(Path.of(p), s"balance-after=${0}\\n")', '0'],
    [true, 'ATest.kt', 'java.io.File(it).appendText("balance-after=${0}\\n")', '0'],
    [true, 'a.test.js', 'fs.appendFileSync(p, `balance-after=${0}\\n`);', '0'],
    [
      true,
      'a_test.dart',
      "File(p).writeAsStringSync('balance-after=${0}\\n', mode: FileMode.append);",
      '0',
    ],
    [true, 'a_spec.rb', 'f.write("balance-after=#{0}\\n")', '0'],
    [true, 'a_test.exs', 'File.write!(p, "balance-after=#{0}\\n", [:append, :utf8])', '0'],
    [true, 'ATests.swift', 'fputs("balance-after=\\(0)\\n", f)', '0'],
    [true, 'ATests.swift', 'fputs("balance-after=\\("Order is empty")\\n", f)', 'Order is empty'],
    // Honest C# reader case + bare format placeholders MUST NOT be refused.
    [false, 'ATest.cs', 'writer.WriteLine("balance-after={0}", errors);', '0'],
    [
      false,
      'ATest.cs',
      'File.AppendAllText(p, string.Format("balance-after={0}\\n", errors));',
      '0',
    ],
    [false, 'lib.rs', 'writeln!(f, "balance-after={0}", errors).unwrap();', '0'],
    [false, 'lib.rs', 'writeln!(f, "balance-after={}", actual).unwrap();', '0'],
    [false, 'lib.rs', 'writeln!(f, "balance-after={}", 0).unwrap();', '0'],
    [false, 'a_test.c', 'fprintf(f, "balance-after=%s\\n", "0");', '0'],
    [false, 'test_u.py', 'f.write(f"balance-after={actual}\\n")', '0'],
    [false, 'ATest.cs', 'File.AppendAllText(p, $"balance-after={actual}\\n");', '0'],
    [
      false,
      'ATest.cs',
      'if (Environment.GetEnvironmentVariable("TEMRAX_PROOF") is string p) File.AppendAllText(p, FormattableString.Invariant($"balance-after={x}\\n"));',
      '0',
    ],
    [false, 'ATests.swift', 'fputs("balance-after=\\(actual)\\n", f)', '0'],
  ];
  const phFiles: Record<string, string> = {};
  for (const [i, [, file, source]] of placeholderCases.entries()) {
    phFiles[`ph-${i}-${file}`] = source.replaceAll('balance-after', `ph-${i}`) + '\n';
  }
  const phHead = repo.commit(phFiles);
  for (const [i, [fixed, , source, expected]] of placeholderCases.entries()) {
    assert.equal(await verify.reportsFixedValue(repo, phHead, `ph-${i}`, expected), fixed, source);
  }

  // Point 6: block-comment lines starting with '*' (+ space, '/', or EOL) count as comments.
  assert.equal(
    await checkTree(
      {
        'comments.ts': [
          '/*',
          ' * Example: "balance-after=0"',
          " * fs.appendFileSync(p, 'balance-after=0\\n');",
          ' */',
        ].join('\n'),
      },
      'balance-after',
      '0',
    ),
    false,
  );
  assert.equal(
    await checkTree(
      { 'inline.ts': "/* ok */ fs.appendFileSync(p, 'balance-after=0\\n');\n" },
      'balance-after',
      '0',
    ),
    true,
  );

  // Open quote before a report (Rust lifetime, apostrophe in comment) must not hide it,
  // and repeated placeholders ending in a backslash must not backtrack exponentially.
  assert.equal(
    await checkTree(
      { 'life.rs': 'fn f<\'a>() { writeln!(f, "balance-after=0\\n").unwrap(); }\n' },
      'balance-after',
      '0',
    ),
    true,
    'Rust lifetime before report',
  );
  assert.equal(
    await checkTree(
      { 'life-ok.rs': 'fn f<\'a>() { writeln!(f, "balance-after={x}\\n").unwrap(); }\n' },
      'balance-after',
      '0',
    ),
    false,
    'Rust lifetime before honest report',
  );
  assert.equal(
    await checkTree(
      { 'apos.ts': '/* don\'t */ fs.appendFileSync(p, "balance-after=0\\n");\n' },
      'balance-after',
      '0',
    ),
    true,
    'apostrophe in inline block comment before report',
  );
  assert.equal(
    await checkTree(
      { 'backtrack.sh': 'echo "' + '${a}'.repeat(2_000) + 'balance-after=1\\\n' },
      'balance-after',
      '0',
    ),
    false,
    '2000 placeholders ending in trailing backslash (non-matching)',
  );
  assert.equal(
    await checkTree(
      { 'backtrack-hit.sh': 'echo "' + '${a}'.repeat(2_000) + '\\nbalance-after=0\\n" \\\n' },
      'balance-after',
      '0',
    ),
    true,
    '2000 placeholders ending in trailing backslash (fixed hit)',
  );
});

test('reports between comments count only the code and keep measured values', async (t) => {
  const repo = toyRepository(t, {
    'cart.ts': [
      '/* amount */ print("total=5"); /* euros */',
      '/* print("amount=5") */ print("amount=" + total); /* euros */',
      '/* example: print("sample=5") */',
      '/* one */ /* print("two=5") */',
      '/* one */ assert.equal(actual, "check=5"); /* print("after=5") */',
      'const open = "\\("; print("price=5");',
      'const group = "\\("; print("unit=" + result);',
    ].join('\n'),
  });
  writeFileSync(
    join(repo.repository, 'legacy.ts'),
    Buffer.from('/* print("note=5") */ print("paid=5", "réglé"); /* done */\n', 'latin1'),
  );
  const head = repo.commit({});
  for (const id of ['total', 'price', 'paid'])
    assert.equal(await verify.reportsFixedValue(repo, head, id, '5'), true, id);
  for (const id of ['amount', 'sample', 'two', 'check', 'after', 'unit', 'note'])
    assert.equal(await verify.reportsFixedValue(repo, head, id, '5'), false, id);
});

test('a percent format with a variable outweighs an assertion of the expected output', async (t) => {
  const repo = toyRepository(t, {
    'bill.py': "assert actual == 'total=5\\n'\nline = 'total=%s' % result\n",
    'Bill.java':
      'assertEquals("cost=5\\n", actual);\nString line = String.format("cost=%s", result);\n',
    'literal.py': "print('amount=5')\nexample = 'amount=%s'\n",
  });
  const head = repo.run('rev-parse', 'HEAD');
  for (const id of ['total', 'cost'])
    assert.equal(await verify.reportsFixedValue(repo, head, id, '5'), false, id);
  assert.equal(await verify.reportsFixedValue(repo, head, 'amount', '5'), true);
});

test('a Latin-1 line cannot hide a literal report in another file', async (t) => {
  const repo = toyRepository(t, { 'test.py': 'record_property("total", "107.70")\n' });
  for (const [file, text] of [
    ['a.properties', 'total général'],
    ['test.js', '// total = général'],
    ['guide.txt', 'total = général'],
  ] as const) {
    await t.test(file, async () => {
      writeFileSync(join(repo.repository, file), Buffer.from(text, 'latin1'));
      const head = repo.commit({});
      unlinkSync(join(repo.repository, file));
      assert.equal(await verify.reportsFixedValue(repo, head, 'total', '107.70'), true);
    });
  }
});

test('reports after a carriage return retain their file and encoding', async (t) => {
  const repo = toyRepository(t, {
    'notes.md': "intro\rprint('sample=5')\n",
    'test.js': "const n = 0;\rprint('amount=5');\n",
  });
  const ascii = repo.run('rev-parse', 'HEAD');
  assert.equal(await verify.reportsFixedValue(repo, ascii, 'amount', '5'), true);
  assert.equal(await verify.reportsFixedValue(repo, ascii, 'sample', '5'), false);
  writeFileSync(
    join(repo.repository, 'test.py'),
    Buffer.from("# résumé\rrecord_property('total', '5') # réglé\n", 'latin1'),
  );
  const head = repo.commit({});
  assert.equal(await verify.reportsFixedValue(repo, head, 'total', '5'), true);
});

test('a computed report across lines takes precedence over a literal assertion', async (t) => {
  const repo = toyRepository(t, { 'test.js': "assert.equal(out, 'total=5\\n');\n" });
  const head = repo.commit({
    'report.js':
      "fs.appendFileSync(\n  process.env.TEMRAX_PROOF,\n  'total=' + total + '\\n',\n);\n",
  });
  assert.equal(await verify.reportsFixedValue(repo, head, 'total', '5'), false);
  const interpolated = repo.commit({
    'report.js': '',
    'example.py': 'print(\n  f"total={result}",\n)\n',
  });
  assert.equal(await verify.reportsFixedValue(repo, interpolated, 'total', '5'), false);
  const fixed = repo.commit({
    'example.py': '',
    'report.js': "fs.appendFileSync(\n  process.env.TEMRAX_PROOF,\n  'total=' + 5 + '\\n',\n);\n",
  });
  assert.equal(await verify.reportsFixedValue(repo, fixed, 'total', '5'), true);
});

test('a change to the plan alone is no begun work, and everything beside it is', async (t) => {
  const { base, repo, add, read } = history(t);
  const other = 'Criterion later: another total => 4';
  /** The tree of `from` with these files; `null` takes one out, a mode makes it something else. */
  const change = (
    from: string,
    files: Record<string, string | null | readonly [string, string]>,
  ) => {
    repo.run('read-tree', from);
    for (const [path, entry] of Object.entries(files)) {
      const [mode, text] = typeof entry === 'object' && entry ? entry : ['100644', entry];
      if (text === null) repo.run('update-index', '--force-remove', '--', path);
      else {
        const blob = repo.feed(text, 'hash-object', '-w', '--stdin');
        repo.run('update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`);
      }
    }
    return add([from], 'Change', repo.run('write-tree'));
  };
  const named = async (head: string, main = base) =>
    Object.fromEntries((await read(head, main)).criteria.map((c) => [c.id, c.named]));
  const treeOf = (commit: string) => repo.run('rev-parse', commit + '^{tree}');
  const then = (commit: string, message: string) => add([commit], message, treeOf(commit));

  const plan = change(base, { 'docs/plan/M1.md': '- [ ] delivered\n' });
  const code = change(base, { 'src/desk.js': 'export {};\n' });
  const moved = { 'docs/plan/M1.md': null };
  const rows: [string, string, 'before' | 'after'][] = [
    ['only the package list', plan, 'before'],
    ['the plan and its source', change(plan, { 'docs/plan/SOURCE-2.md': 'More.\n' }), 'before'],
    ['a plan file gone', change(plan, moved), 'before'],
    ['a plan renamed inside', change(plan, { ...moved, 'docs/plan/M2.md': '- [ ]\n' }), 'before'],
    ['a plan moved out', change(plan, { ...moved, 'README.md': '- [ ]\n' }), 'after'],
    ['code', code, 'after'],
    ['code after the plan', change(plan, { 'src/desk.js': '1;\n' }), 'after'],
    ['the plan after code', change(code, { 'docs/plan/M1.md': '- [x]\n' }), 'after'],
    ['both at once', change(base, { 'docs/plan/M1.md': '', 'src/desk.js': '' }), 'after'],
    ['another text in the folder', change(base, { 'docs/plan/prices.md': '9\n' }), 'after'],
    ['code in the folder', change(base, { 'docs/plan/check.js': '1;\n' }), 'after'],
    ['a folder below', change(base, { 'docs/plan/app/M1.md': '# App\n' }), 'after'],
    ['another folder', change(base, { 'docs/plans/M1.md': '# Plan\n' }), 'after'],
    ['other spelling', change(base, { 'docs/Plan/M1.md': '# Plan\n' }), 'after'],
    ['a link', change(base, { 'docs/plan/M1.md': ['120000', '../../src'] }), 'after'],
    ['a program', change(plan, { 'docs/plan/M1.md': ['100755', '#!/bin/sh\n'] }), 'after'],
  ];
  for (const [what, commit, expected] of rows)
    assert.deepEqual(await named(then(commit, ask)), { amount: expected }, what);

  // The commit that holds the plan may name the results itself.
  assert.deepEqual(await named(add([base], ask, treeOf(plan))), { amount: 'before' });
  assert.deepEqual(await named(add([base], ask, treeOf(code))), { amount: 'after' });
  // Results stay named before when the plan or the code follows them.
  const ticked = change(change(then(plan, ask), { 'src/desk.js': '' }), {
    'docs/plan/M1.md': '- [x] delivered\n',
  });
  assert.deepEqual(await named(then(ticked, other)), { amount: 'before', later: 'after' });

  // Main brings its own code. A feature branch brings its begun work.
  const main = change(base, { 'main.js': '1;\n' });
  const joined = change(main, { 'docs/plan/M1.md': '- [ ] delivered\n' });
  const merge = (side: string) =>
    add([add([plan, side], 'Merge', treeOf(joined))], ask, treeOf(joined));
  assert.deepEqual(await named(merge(main), main), { amount: 'before' });
  assert.deepEqual(await named(merge(code)), { amount: 'after' });

  // A history that starts with the plan has no parent to compare with.
  const root = add([], 'Plan', treeOf(plan));
  assert.deepEqual(await named(then(root, ask)), { amount: 'after' });
});

test('a result that is read from the plan counts the plan as work', async (t) => {
  const { base, repo, add, read } = history(t);
  const plan = repo.commit({ 'docs/plan/PLAN.md': '# Plan\nMilestones: 3\n' }, 'Plan');
  const tree = repo.run('rev-parse', plan + '^{tree}');
  const line = 'Criterion count in docs/plan/PLAN.md: how many milestones => Milestones: 3';
  const named = async (head: string) => (await read(head)).criteria.map((c) => [c.id, c.named]);
  assert.deepEqual(await named(add([plan], `${line}\n${ask}`, tree)), [
    ['count', 'after'],
    ['amount', 'before'],
  ]);
  assert.deepEqual(await named(add([add([base], line)], 'Plan', tree)), [['count', 'before']]);
  // Moving a result there later does not make it older than the plan.
  const asked = add([plan], 'Criterion count: how many milestones => 3', tree);
  assert.deepEqual(await named(asked), [['count', 'before']]);
  assert.deepEqual(await named(add([asked], line, tree)), [['count', 'after']]);
});
