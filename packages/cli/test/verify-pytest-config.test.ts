import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { verify } from '../src/verify.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const file = 'tests/test_version.py';
const listing: Execution = async () => ({
  started: true,
  confirmedEnd: true,
  aborted: false,
  expired: false,
  code: 0,
  stdout: `${file}::test_rc\n\n1/3 tests collected (2 deselected) in 0.01s\n`,
  stderr: '',
});

for (const [path, onBase] of [
  ['Pytest.ini', false],
  ['tests/Conftest.py', false],
  ['Pytest.ini', true],
  ['pytest\u200c.ini', false],
  ['tests/conf\u200ctest.py', false],
  ['pytest\u200c.ini', true],
] as const) {
  const label = path.replace('\u200c', '<U+200C>');
  test(`${label} on the ${onBase ? 'base' : 'candidate'} blocks the selected count`, async (t) => {
    const { root, host, lines } = makeHost(t);
    const repo = join(root, 'project');
    mkdirSync(repo);
    git(repo, ['init', '--quiet', '--initial-branch', 'main']);
    const base = commitAll(repo, {
      'temrax.config.json': JSON.stringify({
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      }),
      'pyproject.toml': '[tool.pytest.ini_options]\naddopts = ["-m", "not property"]\n',
      ...(onBase ? { [path]: '' } : {}),
      [file]: 'def test_rc():\n    pass\n',
    });
    commitAll(repo, { [path]: '', [file]: 'def test_rc():\n    assert 2 > 1\n' });
    await verify(
      [
        'plan',
        '--repository',
        repo,
        '--git',
        gitPath(),
        '--base',
        base,
        '--python',
        process.execPath,
      ],
      {
        ...host,
        execution: (slot) => (basename(slot) === 'adapter' ? host.execution(slot) : listing),
      },
    );
    const result = JSON.parse(lines.at(-1)!);
    assert.equal(result.reason, 'inventory_missing', JSON.stringify(result));
    assert.doesNotMatch(result.hint, /not property/u);
  });
}
