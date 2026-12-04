// REQ-NFR-004 for the slot path: the modules a slot holder loads (slots, the resource providers and
// everything they import, through the supervisor's host entry) name neither PowerShell nor WSL.
// The import closure is read from the sources as text, workspace imports resolved through each
// package's own export map; a third-party import would fail the check as well.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const entries = [
  'packages/slots/src/index.ts',
  'packages/resources/src/none.ts',
  'packages/resources/src/postgres-docker.ts',
];
const importPattern =
  /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+'([^']+)'|import\(\s*'([^']+)'\s*\)/gu;

function workspaceTarget(specifier: string): string {
  const [, name, sub] = /^@temrax\/([a-z-]+)(\/.+)?$/u.exec(specifier) ?? [];
  assert.ok(name, `unexpected import ${specifier}`);
  const manifest = JSON.parse(
    readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'),
  ) as { exports: Record<string, string> };
  const target = manifest.exports[sub === undefined ? '.' : `.${sub}`];
  assert.ok(typeof target === 'string', `no export for ${specifier}`);
  return join(root, 'packages', name, target);
}

function closure(): Map<string, string> {
  const modules = new Map<string, string>();
  const pending = entries.map((entry) => join(root, entry));
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (modules.has(file)) continue;
    assert.ok(existsSync(file), `missing module ${relative(root, file)}`);
    const text = readFileSync(file, 'utf8');
    modules.set(file, text);
    for (const match of text.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2]!;
      if (specifier.startsWith('node:')) continue;
      pending.push(
        specifier.startsWith('.') ? resolve(dirname(file), specifier) : workspaceTarget(specifier),
      );
    }
  }
  return modules;
}

test('the slot path loads neither a PowerShell nor a WSL module (REQ-NFR-004)', () => {
  const modules = closure();
  const names = [...modules.keys()].map((file) => relative(root, file).replaceAll('\\', '/'));
  // The closure reaches the supervisor only through its host entry and the platform folders.
  assert.ok(names.includes('packages/supervisor/src/host.ts'));
  assert.ok(names.includes('packages/supervisor/src/windows/index.ts'));
  assert.ok(names.includes('packages/supervisor/src/posix/index.ts'));
  assert.deepEqual(
    names.filter((name) => /wsl/iu.test(name)),
    [],
    'no WSL transport or bridge module',
  );
  for (const [file, text] of modules)
    assert.doesNotMatch(
      text,
      /powershell|\bpwsh\b|wsl\.exe|wslpath|\bwsl\s+--/iu,
      relative(root, file),
    );
});

test('the check finds a planted PowerShell call and a WSL import', () => {
  assert.match("spawn('pwsh', ['-c', 'x'])", /powershell|\bpwsh\b|wsl\.exe|wslpath|\bwsl\s+--/iu);
  assert.match(
    'C:\\Windows\\System32\\wsl.exe',
    /powershell|\bpwsh\b|wsl\.exe|wslpath|\bwsl\s+--/iu,
  );
  assert.ok(/wsl/iu.test('packages/supervisor/src/wsl-bridge.ts'));
  const sample = "import { x } from './wsl.ts';\nexport { y } from '@temrax/supervisor/execution';";
  assert.deepEqual(
    [...sample.matchAll(importPattern)].map((match) => match[1] ?? match[2]),
    ['./wsl.ts', '@temrax/supervisor/execution'],
  );
});
