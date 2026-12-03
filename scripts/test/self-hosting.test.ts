// The repository's own self-hosting records: the pin record has its form, the configuration passes
// the configuration loader, the starter accepts it for both authors, the observer observes with free
// text off, slots observe with one review slot, and the stage table in
// docs/delivery/self-hosting.md equals the stage records.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../../packages/core/src/config.ts';
import { executionSettings } from '../../packages/core/src/execution.ts';
import { observationSettings } from '../../packages/core/src/observation.ts';
import { predicateById } from '../../packages/observer/src/predicates.ts';
import { AUTHORS, parsePin, reviewRole, slotStage } from '../pinned-review.ts';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');

test('the pin record names a pin tag outside the release tags and a full commit', () => {
  const pin = parsePin(JSON.parse(read('temrax.pin.json')));
  assert.match(pin.tag, /^pin-[1-9]/u);
  assert.ok(!pin.tag.startsWith('v'));
  assert.match(pin.commit, /^[0-9a-f]{40}$/u);
});

test('the repository configuration loads and gives each author a reviewer of the other provider', () => {
  const text = read('temrax.config.json');
  const config = resolveConfig({ project: text });
  assert.equal(config.router.route, 'api-first');
  assert.ok(config.router.maxBudgetUsd > 0);
  const raw: unknown = JSON.parse(text);
  for (const author of ['claude', 'codex'] as const)
    assert.equal(reviewRole(raw, author), AUTHORS[author].role);
});

test("the router's effect level equals the stage of its last stage record", () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  const router = (config.delivery?.stages ?? [])
    .filter((record) => record.component === 'router')
    .at(-1);
  assert.ok(router !== undefined);
  assert.ok(['observing', 'required'].includes(router.stage));
  assert.equal(config.router.effectLevel, router.stage);
});

test('the observer observes: its stage record, free text off and a predicate it carries', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  const observer = (config.delivery?.stages ?? [])
    .filter((record) => record.component === 'observer')
    .at(-1);
  assert.equal(observer?.stage, 'observing');
  const settings = observationSettings(config);
  assert.equal(settings.freeText, false);
  assert.notEqual(predicateById(settings.predicate), null);
  assert.equal(settings.predicate, 'merged-router-approval');
});

test('slots observe: their stage record, one review slot in a state folder of its own, a starter that takes it', () => {
  const text = read('temrax.config.json');
  const config = resolveConfig({ project: text });
  assert.equal(config.schemaVersion, 3);
  const slots = (config.delivery?.stages ?? [])
    .filter((record) => record.component === 'slots')
    .at(-1);
  assert.equal(slots?.stage, 'observing');
  assert.equal(slots?.evidence, 'docs/delivery/slots-evidence.md');
  assert.equal(slotStage(JSON.parse(text)), 'observing');
  const settings = executionSettings(config);
  assert.equal(settings.slots.load, 1);
  assert.equal(settings.slots.stateDir, 'pinned-review');
  // A waiting review gives way to the review in front for at most two router job limits.
  assert.ok(settings.slots.acquisitionDeadlineMs <= 2 * config.router.timeoutMs);
  assert.ok(settings.slots.acquisitionDeadlineMs >= config.router.timeoutMs);
  assert.deepEqual(settings.resources, []);
});

test('the stage table equals the stage records', () => {
  const config = resolveConfig({ project: read('temrax.config.json') });
  const records = (config.delivery?.stages ?? []).map((record) => [
    record.component,
    record.stage,
    record.date,
  ]);
  const document = read('docs/delivery/self-hosting.md');
  const table = document.slice(
    document.indexOf('<!-- stage-plan:start -->'),
    document.indexOf('<!-- stage-plan:end -->'),
  );
  const rows = table
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .map((cells) => [cells[1]!.replaceAll('`', ''), cells[3]!, cells[4]!]);
  assert.ok(rows.length > 0);
  assert.deepEqual(rows, records);
});
