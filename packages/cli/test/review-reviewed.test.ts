// The answer of `temrax review` names who read which commit, and the verdict, at one place. The
// expected names are the ones of the invented project configuration.
import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { API_MODEL, onPlatform } from './support/review-platform.ts';

const reviewer = { provider: 'openai', model: API_MODEL, effort: 'high' };

test('a review, the same one asked again and status name the reviewer and the commit it read', async (t) => {
  const p = onPlatform(t);
  const read = p.head;
  for (const [subcommand, status] of [
    ['run', 'written'],
    ['run', 'current'],
    ['status', undefined],
  ] as const) {
    assert.equal(await run(p.args(subcommand), p.host), EXIT.passed, JSON.stringify(p.last()));
    assert.equal(p.last().status, status);
    assert.deepEqual(p.last().reviewed, { ...reviewer, commit: read, verdict: 'APPROVE' });
  }
  assert.equal(p.api.requests, 1);

  // The head moves on. The verdict of then still belongs to the commit of then.
  p.head = p.commitOn(read, { 'example.ts': 'export const changed = true;\n' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().head, p.head);
  assert.equal(p.last().reviewed.commit, read);
});

test('a refusal and a role result name their reviewer, and a job without a result names nobody', async (t) => {
  const p = onPlatform(t);
  p.api.answer = 'no verdict here';
  assert.equal(await run(p.args('run'), p.host), EXIT.jobBlocked);
  assert.equal('reviewed' in p.last(), false, JSON.stringify(p.last()));

  p.api.answer = 'FINDING: major | example.ts:1 | The value is wrong.\nVERDICT: REQUEST_CHANGES';
  assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked, JSON.stringify(p.last()));
  const refused = { ...reviewer, commit: p.head, verdict: 'REQUEST_CHANGES' };
  assert.deepEqual(p.last().reviewed, refused);

  p.api.answer = 'State: finished\n\nNothing is missing.';
  assert.equal(await run(p.args('run', ['--operation', 'role']), p.host), EXIT.passed);
  assert.deepEqual(p.last().reviewed, { ...refused, verdict: 'finished' });
});
