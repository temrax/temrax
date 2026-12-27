import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { mergeGovernanceSettings, operationSettings, resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { commands as javascript } from '../src/presets/javascript.ts';
import { commands as scala } from '../src/presets/scala.ts';

function guide(path: string): string {
  return readFileSync(new URL(`../../../docs/${path}.md`, import.meta.url), 'utf8');
}

test('Maven and web example meets delivery mode', () => {
  const example = /```json\r?\n([\s\S]*?)\r?\n```/u.exec(guide('design/test-commands'));
  assert.ok(example);
  const config = resolveConfig({ project: example[1]! });
  const { stack, verify } = evidenceSettings(config);
  assert.equal(stack.adapter, 'command');
  assert.deepEqual(
    stack.commands?.map(({ name }) => name),
    ['backend', 'web'],
  );
  assert.deepEqual(
    [
      operationSettings(config).mode,
      verify.effectLevel,
      mergeGovernanceSettings(config).gate.effectLevel,
    ],
    ['single-user', 'required', 'required'],
  );
});

test('gaps lists automatic Yarn/Jest and Bun setup', () => {
  const gaps = guide('delivery/gaps');
  for (const [tool, script, lock, format] of [
    ['yarn', 'jest', '# yarn lockfile v1\n', 'jest-json'],
    ['bun', 'bun test', '{"lockfileVersion":2}', 'junit-xml'],
  ] as const) {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies: tool === 'yarn' ? { jest: '30.5.2' } : {},
      }),
      [`${tool}.lock`]: lock,
      'src/cart.test.js': '',
    };
    const result = javascript({
      paths: Object.keys(files).sort(),
      read: (path) => files[path] ?? null,
    });
    if (typeof result === 'string') assert.fail(result);
    assert.equal(result.commands[0]?.tool, tool);
    assert.equal(result.commands[0]?.format, format);
  }
  assert.doesNotMatch(gaps, /setup for Jest, Yarn and Bun is still pending/u);
  assert.match(
    gaps,
    /`temrax init` (?:automatically )?(?:configures|recognizes)[^.]+Jest[^.]+Yarn[^.]+Bun/u,
  );
});

test('Scala advice keeps the unit command', () => {
  const paths = ['build.sbt', 'src/it/scala/CartIT.scala', 'src/test/scala/CartSpec.scala'];
  const result = scala({ paths, read: (path) => (paths.includes(path) ? '' : null) });
  if (typeof result === 'string') assert.fail(result);
  assert.equal(result.commands[0]?.args?.at(-1), 'test');
  assert.equal(result.notRun?.[0]?.folder, '.');

  const advice = guide('technologies/scala').split('- **Integration tests')[1]?.split('\n- **')[0];
  assert.ok(advice);
  assert.match(advice, /evidence\.stack\.commands/u);
  assert.match(advice, /keep the (?:generated )?unit command/iu);
  assert.match(advice, /--test-command[\s\S]*--test-reports[\s\S]*each/iu);
  assert.doesNotMatch(advice, /[Aa]dd a second command with `--test-command`/u);
});
