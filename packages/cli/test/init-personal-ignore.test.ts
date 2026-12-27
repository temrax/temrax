import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

for (const source of ['personal', 'clone', 'project', 'visible', 'tracked', 'absent']) {
  test(`init explains a clean status with files outside the project rules: ${source}`, async (t) => {
    const { root, host, lines } = makeHost(t);
    const folder = join(root, 'project');
    mkdirSync(folder);
    git(folder, ['init', '--quiet', '--initial-branch', 'main']);
    const name = '.editor/recommendation.json';
    commitAll(folder, {
      'package.json': '{"scripts":{"test":"vitest run"},"devDependencies":{"vitest":"1.0.0"}}',
      'package-lock.json': '{"lockfileVersion":3}',
      'test/cart.test.js': "test('cart', () => {});\n",
      ...(source === 'tracked' ? { [name]: '{}' } : {}),
      ...(source === 'project' ? { '.gitignore': '/.editor/\n' } : {}),
    });
    const personal = join(root, 'personal');
    writeFileSync(personal, '.editor/\n');
    if (source === 'clone') writeFileSync(join(folder, '.git/info/exclude'), '.editor/\n');
    if (source === 'personal' || source === 'tracked')
      git(folder, ['config', 'core.excludesFile', personal]);
    if (source !== 'tracked' && source !== 'absent') {
      mkdirSync(join(folder, '.editor'));
      writeFileSync(join(folder, name), '{}');
    }
    const shown: string[] = [];
    const terminal = () => ({ show: (text: string) => shown.push(text), ask: async () => '' });
    assert.equal(await run(['init', '--repository', folder], { ...host, terminal }), EXIT.passed);
    const answer = JSON.parse(lines.at(-1)!);
    const hidden = source === 'personal' || source === 'clone';
    for (const output of [answer.note ?? '', shown.join('\n')]) {
      assert.equal(
        output.includes('git ls-files --others --exclude-per-directory=.gitignore'),
        hidden,
      );
      assert.ok(!output.includes('recommendation.json'));
      assert.ok(!output.includes(root));
      if (hidden) assert.match(output, /commit|Commit/u);
      if (source === 'visible') assert.match(output, /Other uncommitted changes/u);
    }
  });
}
