// The one question a request is refused by, asked before binding: `requestObjection` and
// `bindRequest` agree on every text, and the answer names kind and line but never the match.
// Sample values are invented and put together here, so no file holds one.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixedSecretPatterns } from '@temrax/schema/config';
import { bindRequest, buildView, requestObjection, RouterRefusal } from '../src/index.ts';
import type { ReviewView } from '../src/index.ts';
import { CONFIGURED_SECRET_KIND, FIXED_SECRET_KINDS } from '../src/view/release-rules.ts';
import { memoryObjects } from './support/objects.ts';

async function view(secretPatterns: readonly string[] = []): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit({ 'src/app.ts': 'export const answer = 41;\n' }),
    candidate: objects.commit({ 'src/app.ts': 'export const answer = 42;\n' }),
    security: { exclude: [], secretPatterns },
  });
}

const filler = 'z'.repeat(24);
// One invented value per fixed recognizer, in the order of `fixedSecretPatterns`.
const samples: readonly string[] = [
  ['sk', filler].join('-'),
  ['ghp', filler].join('_'),
  'AKIA' + 'Z'.repeat(16),
  ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
  ['Bearer', filler].join(' '),
  ['https', '//someone:' + 'word' + '@host.invalid/x'].join(':'),
];

// What `bindRequest` says about a prompt, as the cause's message; null when it binds.
function bindRefusal(review: ReviewView, prompt: string): string | null {
  try {
    bindRequest(review, { operation: 'review', prompt });
    return null;
  } catch (error) {
    assert.ok(error instanceof RouterRefusal);
    assert.equal(error.code, 'request_refused');
    return error.message;
  }
}

test('every fixed recognizer has a name, and its sample is named by it on its line', async () => {
  const review = await view();
  // The names a person reads, in the order of the recognizers.
  assert.deepEqual(FIXED_SECRET_KINDS, [
    'an API key',
    'a GitHub token',
    'an AWS access key ID',
    'a private key block',
    'a bearer token',
    'an address with a user and a password',
  ]);
  assert.equal(FIXED_SECRET_KINDS.length, fixedSecretPatterns.length);
  assert.equal(samples.length, fixedSecretPatterns.length);
  for (const [index, sample] of samples.entries()) {
    // The sample is the recognizer's own and no earlier one's.
    assert.equal(
      fixedSecretPatterns.findIndex((pattern) => pattern.test(sample)),
      index,
    );
    const text = ['| T1 | first row |', `| T2 | uses ${sample} as example |`, 'end'].join('\n');
    const objection = requestObjection(review, text);
    assert.deepEqual(objection, { reason: 'secret', kind: FIXED_SECRET_KINDS[index], line: 2 });
    assert.ok(!JSON.stringify(objection).includes(sample));
    assert.match(bindRefusal(review, text) ?? '', /secret-like content/u);
  }
});

test('a configured pattern, a diff header and clean text get the answer bindRequest gives', async () => {
  const review = await view(['INTERNAL-[0-9]{6}']);
  const configured = ['INTERNAL', '123456'].join('-');
  assert.deepEqual(requestObjection(review, `a\nb ${configured}`), {
    reason: 'secret',
    kind: CONFIGURED_SECRET_KIND,
    line: 2,
  });
  assert.match(bindRefusal(review, `a\nb ${configured}`) ?? '', /secret-like content/u);
  // Without that configuration the same text is clean.
  assert.equal(requestObjection(await view(), `a\nb ${configured}`), null);

  const header = ['diff', '--git a/x b/x'].join(' ');
  assert.deepEqual(requestObjection(review, `one\ntwo\n> ${header}`), {
    reason: 'raw_diff',
    kind: 'a diff header',
    line: 3,
  });
  assert.match(bindRefusal(review, `one\ntwo\n> ${header}`) ?? '', /raw diff/u);
  // A raw diff counts before secret-like content, in the question and in the binding.
  const both = `${samples[0]}\n${header}`;
  assert.equal(requestObjection(review, both)?.reason, 'raw_diff');
  assert.match(bindRefusal(review, both) ?? '', /raw diff/u);

  const clean = 'An address with a user and a password is described in words.\nBearer of news.';
  assert.equal(requestObjection(review, clean), null);
  assert.equal(bindRefusal(review, clean), null);
});

test('a match that only several lines together make has no line, and is still refused', async () => {
  const review = await view();
  const text = ['first', 'Bearer', filler].join('\n');
  assert.deepEqual(requestObjection(review, text), {
    reason: 'secret',
    kind: FIXED_SECRET_KINDS[4],
    line: null,
  });
  assert.match(bindRefusal(review, text) ?? '', /secret-like content/u);
});
