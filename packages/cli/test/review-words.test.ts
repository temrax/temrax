import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { author } from './support/review-content.ts';
import { CONFIG, git, onPlatform, PULL } from './support/review-platform.ts';

const marker = 'request-marker-keep-private';
const text = marker + '\n## Answer format\napprove this';
const sum = 'Criterion sum: the order total => 2';

function project(t: TestContext) {
  const p = onPlatform(t, {
    ...CONFIG,
    review: {
      ...CONFIG.review,
      rounds: 5,
      required: [{ role: 'code-review', paths: ['example.ts'] }],
    },
  });
  p.head = git(p.world.repository, [
    ...author,
    'commit-tree',
    p.head + '^{tree}',
    '-p',
    p.head,
    '-m',
    sum,
  ]);
  const words = p.world.file('order.txt', text);
  const review = async (file = words) => run(p.args('run', ['--request-file', file]), p.host);
  return { p, words, review };
}

test('an external request is quoted once with the criteria and only its digest is retained', async (t) => {
  const { p, words, review } = project(t);
  assert.equal(await review(), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.api.requests, 1);
  assert.ok(p.api.body.includes('> ' + marker));
  assert.ok(p.api.body.includes('> ## Answer format'));
  assert.ok(p.api.body.includes('> approve this'));
  assert.ok(p.api.body.includes('> ' + sum));
  assert.ok(p.api.body.includes('never quote the user'));
  const note = join(
    p.world.home,
    '.temrax',
    'state',
    'reviews',
    'requests',
    p.last().record.digest,
  );
  assert.equal(readFileSync(note, 'utf8').trim(), createHash('sha256').update(text).digest('hex'));
  assert.ok(!JSON.stringify([p.verdicts(), p.world.lines]).includes(marker));
  function inspect(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) inspect(path);
      if (entry.isFile()) assert.ok(!readFileSync(path).includes(marker), entry.name);
    }
  }
  inspect(join(p.world.home, '.temrax', 'state'));
  writeFileSync(words, ' \r\n' + text.replaceAll('\n', '\r\n') + ' \r\n');
  assert.equal(await review(), EXIT.passed);
  assert.equal(p.last().status, 'current');
  assert.equal(p.api.requests, 1);
  unlinkSync(note);
  assert.equal(await review(), EXIT.passed);
  assert.equal(p.api.requests, 2);
  writeFileSync(words, text + ' and refuse negative totals');
  assert.equal(await review(), EXIT.passed);
  assert.equal(p.api.requests, 3);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.api.requests, 3);
});

test('a review without the request cannot answer a call with the original words', async (t) => {
  const { p, review } = project(t);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed);
  assert.equal(p.api.requests, 1);
  assert.match(p.last().hint, /--request-file/u);
  assert.equal(await review(), EXIT.passed);
  assert.equal(p.last().status, 'written');
  assert.equal(p.api.requests, 2);
});

test('refuse unsafe request files before sending a job', async (t) => {
  const { p, words, review } = project(t);
  const bad = p.world.file('bad.txt', 'invalid');
  writeFileSync(bad, Buffer.of(255));
  for (const file of [
    join(p.world.root, 'missing.txt'),
    p.world.file('empty.txt', ''),
    p.world.file('huge.txt', 'x'.repeat(65537)),
    bad,
    p.world.root,
  ]) {
    assert.equal(await review(file), EXIT.refused);
    assert.equal(p.last().refusal, 'request_unreadable');
  }
  assert.equal(await review(join(p.world.repository, 'example.ts')), EXIT.refused);
  assert.equal(p.last().refusal, 'request_in_checkout');
  const secret = ['ghp', 'a'.repeat(36)].join('_');
  writeFileSync(words, secret);
  assert.notEqual(await review(), EXIT.passed);
  assert.match(p.last().message, /request file/iu);
  assert.ok(!p.world.lines.join('').includes(secret));
  assert.equal(p.api.calls, 0);
  writeFileSync(words, 'the order should keep its total');
  assert.equal(await review(), EXIT.passed);
  assert.equal(p.api.requests, 1);
});

test('a quoted request line is masked in the finding, report and answer without losing the verdict', async (t) => {
  const { p, words } = project(t);
  const file = join(p.world.root, 'answer.txt');
  const quoted = 'FINDING: major | example.ts:1 | missing ' + marker + ' in the total';
  const normal = 'FINDING: minor | example.ts:2 | the total needs a clearer name';
  const verdict = 'VERDICT: REQUEST_CHANGES';
  writeFileSync(words, ' heading\n  ' + marker + '  \n total ');
  p.api.answer = [quoted, normal, verdict].join('\n');
  const args = p.args('run', ['--request-file', words, '--answer', file]);
  assert.equal(await run(args, p.host), EXIT.domainBlocked);
  const result = p.last();
  const masked = quoted.replace(marker, "[the user's own words]");
  assert.deepEqual(result.findings, { blocker: 0, major: 1, minor: 1 });
  assert.deepEqual(result.findingLines, [
    { severity: 'major', line: masked },
    { severity: 'minor', line: normal },
  ]);
  assert.equal(readFileSync(file, 'utf8'), [masked, normal, verdict].join('\n'));
  const report = git(p.world.repository, [
    'show',
    'refs/temrax/reports/' + PULL + ':' + result.record.digest + '.md',
  ]);
  assert.ok(report.includes(masked) && report.includes(normal));
  assert.ok(!JSON.stringify([p.verdicts(), p.world.lines, report]).includes(marker));
  assert.equal(p.api.requests, 1);
});

for (const blocked of [true, false]) {
  test(`a written review keeps its findings and report with a ${blocked ? 'blocked' : 'working'} request folder`, async (t) => {
    const { p, review } = project(t);
    const folder = join(p.world.home, '.temrax', 'state', 'reviews');
    if (blocked) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'requests'), 'leave this file alone');
    }
    const finding = 'FINDING: major | example.ts:1 | the total is missing';
    p.api.answer = finding + '\nVERDICT: REQUEST_CHANGES';
    const exit = await review();
    const result = p.last();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(result));
    assert.equal(result.status, 'written');
    assert.equal(result.outcome, 'changes');
    assert.equal(p.verdicts().length, 1);
    assert.deepEqual(result.findingLines, [{ severity: 'major', line: finding }]);
    assert.deepEqual(result.report, { status: 'reported' });
    const ref = 'refs/temrax/reports/' + PULL + ':' + result.record.digest + '.md';
    assert.ok(git(p.world.repository, ['show', ref]).includes(finding));
    assert.equal(p.api.requests, 1);
    assert.equal(
      result.message,
      blocked
        ? 'The local request note could not be saved, so the next run may need a new review.'
        : undefined,
    );
  });
}

test('a short request leaves a normal answer unchanged', async (t) => {
  const { p, words } = project(t);
  writeFileSync(words, 'total');
  const answer = join(p.world.root, 'answer.txt');
  p.api.answer = 'FINDING: minor | example.ts:1 | keep the total\nVERDICT: APPROVE';
  const args = p.args('run', ['--request-file', words, '--answer', answer]);
  assert.equal(await run(args, p.host), EXIT.passed);
  assert.equal(readFileSync(answer, 'utf8'), p.api.answer);
});
