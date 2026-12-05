import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const cleanEnvironment = {
  ...process.env,
  NODE_PATH: '',
  NODE_OPTIONS: '',
  npm_config_registry: 'https://registry.invalid',
};
function run(binary, args, cwd) {
  return execFileSync(
    windows ? 'cmd.exe' : binary,
    windows ? ['/d', '/c', binary + '.cmd', ...args] : args,
    { cwd, env: cleanEnvironment, encoding: 'utf8' },
  );
}

test('configuration works from packed JavaScript and schemas across the installed package boundary', (context) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-config-pack-'));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const stage = join(scratch, 'stage');
  const consumer = join(scratch, 'consumer');
  mkdirSync(stage);
  mkdirSync(consumer);
  for (const file of [
    'package.json',
    'tsconfig.json',
    'pnpm-workspace.yaml',
    'scripts/build-package.ts',
    'LICENSE',
    'NOTICE',
  ])
    cpSync(join(root, file), join(stage, file));
  symlinkSync(join(root, 'node_modules'), join(stage, 'node_modules'), 'junction');
  for (const name of ['schema', 'core']) {
    const original = join(root, 'packages', name);
    const copy = join(stage, 'packages', name);
    for (const file of ['package.json', 'src'])
      cpSync(join(original, file), join(copy, file), { recursive: true });
    if (name === 'schema') {
      for (const file of [
        'result-v1.schema.json',
        'config-v1.schema.json',
        'config-v2.schema.json',
        'config-v3.schema.json',
        'config-v4.schema.json',
        'observer-event-v1.schema.json',
        'slot-state-v1.schema.json',
        'verify-contract-head-v1.schema.json',
        'verify-step-v1.schema.json',
        'verify-base-plan-v1.schema.json',
        'verify-plan-scaffold-v1.schema.json',
        'verify-plan-approval-v1.schema.json',
        'verify-dispatch-v1.schema.json',
        'verify-step-record-v1.schema.json',
        'verify-green-record-v1.schema.json',
        'verify-marker-v1.schema.json',
        'stack-request-v1.schema.json',
        'stack-response-v1.schema.json',
        'verify-result-v1.schema.json',
        'ci-dispatch-v1.schema.json',
        'ci-shard-result-v1.schema.json',
      ])
        cpSync(join(original, file), join(copy, file));
    }
  }
  const core = join(stage, 'packages/core');
  mkdirSync(join(core, 'node_modules/@temrax'), { recursive: true });
  symlinkSync(
    join(stage, 'packages/schema'),
    join(core, 'node_modules/@temrax/schema'),
    'junction',
  );
  for (const name of ['schema', 'core'])
    run('pnpm', ['pack', '--pack-destination', '../../../consumer'], join(stage, 'packages', name));
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const tarballs = readdirSync(consumer).filter((file) => file.endsWith('.tgz'));
  assert.equal(tarballs.length, 2);
  run(
    'npm',
    [
      'install',
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--cache',
      './empty-cache',
      ...tarballs.map((file) => './' + file),
    ],
    consumer,
  );
  writeFileSync(
    join(consumer, 'probe.mjs'),
    `
    import assert from 'node:assert/strict';
    import { resolveConfig } from '@temrax/core/config';
    import { parseConfig } from '@temrax/schema/config';
    import schema from '@temrax/schema/config-v1.schema.json' with { type: 'json' };
    assert.equal(resolveConfig().router.maxBudgetUsd, 0);
    assert.equal(parseConfig('{"schemaVersion":1}').schemaVersion, 1);
    assert.equal(schema.properties.schemaVersion.const, 1);
    import schemaV2 from '@temrax/schema/config-v2.schema.json' with { type: 'json' };
    import events from '@temrax/schema/observer-event-v1.schema.json' with { type: 'json' };
    import { parseObserverEvent } from '@temrax/schema/observer-event';
    import { observationNamespace, observationSettings } from '@temrax/core/observation';
    assert.equal(schemaV2.properties.schemaVersion.const, 2);
    assert.equal(events.$defs.event.properties.schemaVersion.const, 1);
    assert.throws(() => parseObserverEvent('{"schemaVersion":2}'), { code: 'unsupported_version' });
    const effective = resolveConfig({ project: '{"schemaVersion":2}' });
    assert.equal(observationNamespace(observationSettings(effective)).name, 'observation');
    import schemaV3 from '@temrax/schema/config-v3.schema.json' with { type: 'json' };
    import slotState from '@temrax/schema/slot-state-v1.schema.json' with { type: 'json' };
    import { parseSlotState } from '@temrax/schema/slot-state';
    import { executionSettings, slotStateLocation } from '@temrax/core/execution';
    assert.equal(schemaV3.properties.schemaVersion.const, 3);
    assert.equal(slotState.properties.schemaVersion.const, 1);
    assert.throws(() => parseSlotState('{"schemaVersion":2}'), { code: 'unsupported_version' });
    const slots = executionSettings(resolveConfig({ project: '{"schemaVersion":3}' })).slots;
    assert.equal(slots.load, 2);
    assert.ok(slotStateLocation('/state', slots.stateDir).endsWith('default'));
  `,
  );
  execFileSync(process.execPath, [join(consumer, 'probe.mjs')], {
    cwd: consumer,
    env: cleanEnvironment,
  });
  const manifest = JSON.parse(
    readFileSync(join(consumer, 'node_modules/@temrax/core/package.json'), 'utf8'),
  );
  assert.equal(manifest.dependencies['@temrax/schema'], '0.0.0');
});
