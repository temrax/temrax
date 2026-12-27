import assert from 'node:assert/strict';
import test from 'node:test';
import '../src/presets/javascript.ts';
import { inspectNestedProjects } from '../src/presets/javascript-project.ts';

test('nested packages use their own runner files without rescanning the tree per package', () => {
  const paths = Array.from({ length: 80 }, (_, i) => [
    'plugins/p' + i + '/package.json',
    'plugins/p' + i + '/a.test.js',
  ]).flat();
  paths.push(
    'plugins/p1/vitest.config.ts',
    'plugins/p10/playwright.config.ts',
    'plugins/p2/bun.lock',
    'plugins/p3/sub/jest.config.js',
    'plugins/p4/sub/package.json',
    'plugins/p4/sub/test.spec.ts',
    'plugins/p4/sub/.mocharc.json',
    'plugins/p5/member/x.test.js',
    'plugins/p6/jest.config.cjs',
    'root.spec.ts',
  );
  let reads = 0;
  const observed = new Proxy(paths.reverse(), {
    get(target, name, receiver) {
      if (typeof name === 'string' && /^\d+$/u.test(name)) reads++;
      return Reflect.get(target, name, receiver);
    },
  });
  const result = inspectNestedProjects(observed, () => '{"name":"pkg"}', ['plugins/p5/member']);
  const byFolder = new Map(result.nested.map((item) => [item.folder, item]));
  assert.equal(result.mainTestFiles, 2);
  assert.equal(result.nested.length, 81);
  for (const [folder, runner] of [
    ['p1', 'vitest'],
    ['p10', 'playwright'],
    ['p2', 'bun'],
    ['p3', 'generic'],
    ['p4/sub', 'mocha'],
    ['p4', 'generic'],
    ['p5', 'generic'],
    ['p6', 'jest'],
  ] as const) {
    const item = byFolder.get('plugins/' + folder);
    assert.equal(item?.runner, runner, folder);
    assert.equal(item.testFiles, 1);
  }
  assert.ok(reads <= 6 * paths.length, String(reads));
});
