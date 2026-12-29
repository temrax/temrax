import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';

for (const [manager, lock, contents] of [
  ['npm', 'package-lock.json', '{"lockfileVersion":3}'],
  ['pnpm', 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n"],
  ['yarn', 'yarn.lock', '# yarn lockfile v1\n'],
  ['bun', 'bun.lock', '{"lockfileVersion":2}'],
] as const) {
  test(`${manager} shows package errors for file reports and keeps banners out of Playwright XML`, () => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', 'test:e2e': 'playwright test' },
        devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
      }),
      [lock]: contents,
      'vitest.config.ts': 'export default {};\n',
      'playwright.config.ts':
        "export default { webServer: { command: 'npm run dev', port: 3000 } };\n",
    };
    const plan = commands({
      paths: Object.keys(files).sort(),
      read: (path) => files[path] ?? null,
    });
    if (typeof plan === 'string') assert.fail(plan);
    assert.equal(plan.commands.length, 2);
    const file = plan.commands.find((row) => row.name === 'vitest');
    const stream = plan.commands.find((row) => row.name === 'playwright');
    assert.equal(file?.tool, manager);
    assert.equal(stream?.tool, manager);
    assert.equal(stream.reports, 'stdout');
    assert.deepEqual(stream.args?.slice(0, 3), [
      manager === 'pnpm' ? '--use-stderr' : '--silent',
      'run',
      'test:e2e',
    ]);
    assert.deepEqual(file.reports, [{ files: '{reports}/vitest.xml' }]);
    assert.deepEqual(file.args, [
      'run',
      'test',
      ...(manager === 'npm' ? ['--'] : []),
      '--reporter=junit',
      '--outputFile={reports}/vitest.xml',
    ]);
  });
}
