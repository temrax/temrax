import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { pytestMarkerFilter } from '../src/presets/python.ts';
import { readAdapterArguments } from '../src/stacks.ts';
import { verify } from '../src/verify.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const project = `[tool.pytest.ini_options]
addopts = [
  "-ra",
  "--strict-markers",
  "-m",
  "not property", # opt in separately
]
testpaths = ["tests"]
`;
const config = 'pyproject.toml';
const file = 'tests/test_version.py';

test('only the recognized negative marker can enable the fixed Python option', () => {
  assert.equal(pytestMarkerFilter(config, project, [file]), '-m "not property"');
  for (const text of [
    project.replace('"-m"', '"-k"'),
    project.replace('"-ra"', '"--deselect=tests/test_version.py::test_rc"'),
    project.replace('"-ra"', '"-m", "other"'),
    project.replace('not property', 'not'),
  ]) {
    assert.equal(pytestMarkerFilter(config, text, [file]), undefined);
  }
  assert.equal(pytestMarkerFilter(config, project, ['elsewhere/test_skip.py']), undefined);
  assert.equal(readAdapterArguments(['node', '--pytest-marker']), null);
  assert.equal(readAdapterArguments(['python', '--pytest-marker=not property']), null);
});

test('the base marker governs inventory and the hint, a replacement cannot opt itself in', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repo = join(root, 'project');
  mkdirSync(repo);
  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(repo, { [config]: project, [file]: 'def test_rc():\n    pass\n' });
  assert.equal(await run(['init', '--repository', repo], host), EXIT.passed);
  const setup = JSON.parse(lines.at(-1)!);
  assert.ok(
    setup.notRun.some((entry: { reason: string }) => entry.reason.includes('-m "not property"')),
  );
  const base = commitAll(repo, {});
  commitAll(repo, { [file]: 'def test_rc():\n    assert 2 > 1\n' });

  async function plan(summary: string) {
    const listing: Execution = async () => ({
      started: true,
      confirmedEnd: true,
      aborted: false,
      expired: false,
      code: 0,
      stdout: `${file}::test_rc\n\n${summary} in 0.01s\n`,
      stderr: '',
    });
    const status = await verify(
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
    return { status, result: JSON.parse(lines.at(-1)!) };
  }

  const selected = '1/3 tests collected (2 deselected)';
  const good = await plan(selected);
  assert.equal(good.status, EXIT.passed, JSON.stringify(good.result));
  assert.equal(good.result.inventory.total, 1);
  const bad = await plan('1/3 tests collected (1 deselected)');
  assert.equal(bad.result.reason, 'inventory_missing');
  assert.match(bad.result.hint, /^Setup found the pytest marker filter -m "not property"/u);
  commitAll(repo, { [config]: project.replace('not property', 'not slow') });
  const changed = await plan(selected);
  assert.equal(changed.result.reason, 'inventory_missing');
  assert.doesNotMatch(changed.result.hint, /not slow/u);
});
