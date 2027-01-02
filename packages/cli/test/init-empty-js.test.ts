import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { project } from './support/init-project.ts';

for (const [runner, script, path] of [
  ['Vitest', 'vitest run', 'src/cart.test.ts'],
  ['Jest', 'jest', '__tests__/cart.js'],
] as const) {
  test(runner + ' setup warns about an empty suite and stays quiet with a test', async (t) => {
    const files = {
      '.gitignore': 'node_modules/\n',
      'package.json': JSON.stringify({
        name: 'shop',
        scripts: { test: script },
        devDependencies: { [runner.toLowerCase()]: 'latest' },
      }),
      'index.js': 'export const stock = 4;',
    };
    const empty = project(t, files);
    const first = await empty.init();
    assert.equal(first.exit, 0, JSON.stringify(first.answer));
    assert.equal(first.answer.stack, 'command');
    assert.match(first.answer.hint ?? '', /found no.*test/iu);
    assert.ok(first.answer.hint.includes(runner));
    const repeated = await empty.init();
    assert.equal(repeated.exit, 0);
    assert.equal(repeated.answer.hint, first.answer.hint);
    const ready = project(t, { ...files, [path]: "test('cart', () => {});" });
    if (runner === 'Vitest') {
      mkdirSync(join(ready.folder, 'node_modules', 'vitest'), { recursive: true });
      writeFileSync(
        join(ready.folder, 'node_modules', 'vitest', 'package.json'),
        '{"name":"vitest"}\n',
      );
    }
    const result = await ready.init();
    assert.equal(result.exit, 0, JSON.stringify(result.answer));
    assert.equal(result.answer.hint, undefined);
    assert.deepEqual(ready.commands(), empty.commands());
  });
}
