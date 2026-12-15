import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost } from './support/world.ts';

function withinBudget(text: string) {
  return (text.match(/\S+/gu)?.length ?? 0) <= 500;
}

test('the shared project procedure fits 500 words, including its headings', async (t) => {
  const { root, host } = makeHost(t);
  assert.equal(await run(['init', '--repository', root], host), EXIT.passed);
  const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  const block = text.match(/<!-- temrax:start -->([\s\S]+)<!-- temrax:end -->/u)?.[1];
  assert.ok(block);
  assert.ok(withinBudget(block));
  for (const name of ['SHIP', 'SPEC', 'DEFINE'])
    assert.match(block, new RegExp('^#+ ' + name + '\\b', 'mu'));
});

test('word 501 crosses the limit even with mixed whitespace', () => {
  const boundary = 'item\titem\r\n'.repeat(250);
  assert.ok(withinBudget(boundary));
  assert.equal(withinBudget(boundary + 'extra'), false);
});
