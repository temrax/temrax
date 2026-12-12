import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const WORD_LIMIT = 800;
const startText = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8');

function assertWordLimit(text: string) {
  const count = text.match(/\S+/gu)?.length ?? 0;
  assert.ok(count <= WORD_LIMIT, `AGENTS.md has ${count} words (limit ${WORD_LIMIT})`);
}

test('AGENTS.md fits the word limit, counting Markdown like wc -w', () => {
  assertWordLimit(startText);
});

test('the start text fits at 800 words and fails with one more Markdown token', () => {
  const padding = WORD_LIMIT - startText.trim().split(/\s+/u).length;
  const atLimit = startText + ' word'.repeat(Math.max(0, padding));
  assertWordLimit(atLimit);
  assert.throws(() => assertWordLimit(`${atLimit}\n\n#\t`), {
    message: 'AGENTS.md has 801 words (limit 800)',
  });
});
