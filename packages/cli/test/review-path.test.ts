// What a single user needs to get through a first review: the appended answer format, the help and
// refusal of `review run`, and the configuration the guide gives to copy. None starts a client
// executable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveConfig, reviewSettings } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { REVIEW_RUN_OPTIONS } from '../src/review.ts';
import { onPlatform } from './support/review-platform.ts';
import { makeWorld } from './support/world.ts';

test('review run ends the reviewer prompt with the answer format the router reads', async (t) => {
  const p = onPlatform(t);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  // The request body is JSON, so a line break in the prompt reads as `\n`.
  const sent = p.api.body.replaceAll('\\n', '\n');
  const format = sent.indexOf('## Answer format');
  assert.ok(format > sent.indexOf('## Review scope'), 'the format follows the round block');
  for (const line of [
    'FINDING: <blocker|major|minor> | <file:line> | <why>',
    'FINDING: none',
    'VERDICT: APPROVE',
    'VERDICT: REQUEST_CHANGES',
  ])
    assert.ok(sent.indexOf(line, format) > format, line);
});

test('review run lists its options and names every missing one in one refusal', async (t) => {
  const world = makeWorld(t);
  assert.equal(await run(['review', 'run', '--help'], world.host), EXIT.passed);
  for (const option of Object.keys(REVIEW_RUN_OPTIONS))
    assert.ok(world.lines.at(-1)!.includes(option), option);
  assert.equal(await run(['review', 'run', '--vcs', 'github'], world.host), EXIT.refused);
  const refusal = JSON.parse(world.lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(refusal.refusal, 'missing_option');
  for (const option of [
    '--repository',
    '--repository-name',
    '--pull-request',
    '--role',
    '--authors',
    '--prompt-file',
    '--result',
    '--gh',
  ])
    assert.match(refusal.message, new RegExp(`${option}[,;]`, 'u'));
});

test('the configuration of the review guide is accepted and requires the review', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const guide = readme.slice(readme.indexOf('\n## Turn on review'));
  const block = /```json\r?\n([\s\S]*?)```/u.exec(guide)![1]!;
  const config = resolveConfig({ project: block });
  assert.deepEqual(reviewSettings(config).required, [{ role: 'review', paths: 'repository' }]);
});
