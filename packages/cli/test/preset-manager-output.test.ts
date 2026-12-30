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
    const unitFiles: Record<string, string> = {
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '4.0.0' },
      }),
      [lock]: contents,
      'vitest.config.ts': 'export default {};\n',
    };
    const unitPlan = commands({
      paths: Object.keys(unitFiles).sort(),
      read: (path) => unitFiles[path] ?? null,
    });
    if (typeof unitPlan === 'string') assert.fail(unitPlan);
    assert.equal(unitPlan.commands.length, 1);
    const file = unitPlan.commands[0]!;
    assert.equal(file.tool, manager);
    assert.deepEqual(file.reports, [{ files: '{reports}/vitest.xml' }]);
    assert.deepEqual(file.args, [
      'run',
      'test',
      ...(manager === 'npm' ? ['--'] : []),
      '--reporter=junit',
      '--outputFile={reports}/vitest.xml',
    ]);

    const pwFiles: Record<string, string> = {
      'package.json': JSON.stringify({
        scripts: { 'test:e2e': 'playwright test' },
        devDependencies: { '@playwright/test': '1.66.1' },
      }),
      [lock]: contents,
      'playwright.config.ts':
        "export default { webServer: { command: 'npm run dev', port: 3000 } };\n",
    };
    const pwPlan = commands({
      paths: Object.keys(pwFiles).sort(),
      read: (path) => pwFiles[path] ?? null,
    });
    if (typeof pwPlan === 'string') assert.fail(pwPlan);
    assert.equal(pwPlan.commands.length, 1);
    const stream = pwPlan.commands[0]!;
    assert.equal(stream.tool, manager);
    assert.equal(stream.reports, 'stdout');
    assert.deepEqual(stream.args?.slice(0, 3), [
      manager === 'pnpm' ? '--use-stderr' : '--silent',
      'run',
      'test:e2e',
    ]);
  });
}
