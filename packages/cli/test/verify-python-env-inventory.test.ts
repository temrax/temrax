// Regression test for #542 Finding 8:
// `temrax verify plan` (and approve/confirm) must report `pythonEnvironment` when an untracked
// gitignored in-project Python virtual environment was resolved, even if listing fails with
// `inventory_missing` (matching the `planned` control).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { EXIT } from '../src/outcome.ts';
import { verify } from '../src/verify.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { CONTRACT } from './support/verify.ts';
import { gitPath, makeHost } from './support/world.ts';

function setupPythonProject(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-py-inv-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const externalHome = join(root, 'external-python-home');
  mkdirSync(externalHome, { recursive: true });
  writeFileSync(
    join(externalHome, process.platform === 'win32' ? 'python.exe' : 'python3'),
    '#!/bin/sh\necho base\n',
    { mode: 0o755 },
  );

  const repo = join(root, 'app');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  git(repo, ['config', 'user.name', 'Example']);
  git(repo, ['config', 'user.email', 'example@users.noreply.github.com']);
  const files: Readonly<Record<string, string>> = {
    '.gitignore': '.venv/\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '--quiet', '-m', 'Initial commit']);
  const base = git(repo, ['rev-parse', 'HEAD']).trim();

  writeFileSync(join(repo, 'tests/test_ok.py'), 'def test_ok():\n    assert 1 == 1\n');
  git(repo, ['add', 'tests/test_ok.py']);
  git(repo, ['commit', '--quiet', '-m', 'Change test']);

  // Create an untracked, committed-gitignored in-project .venv/ pointing to externalHome.
  const venvDir = join(repo, '.venv');
  const binDir = join(venvDir, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(venvDir, 'pyvenv.cfg'),
    `home = ${externalHome}\ninclude-system-site-packages = false\n`,
  );
  writeFileSync(
    join(binDir, process.platform === 'win32' ? 'python.exe' : 'python'),
    '#!/bin/sh\necho venv\n',
    { mode: 0o755 },
  );

  const contract = join(root, 'contract.json');
  writeFileSync(contract, JSON.stringify(CONTRACT));
  return { root, repo, base, contract };
}

test('Finding 8: verify plan reports pythonEnvironment on inventory_missing just as on planned', async (t) => {
  const { repo, base, contract } = setupPythonProject(t);

  const runPlan = async (listExecution: Execution) => {
    const { host: plain, lines } = makeHost(t);
    const { VIRTUAL_ENV: _v, CONDA_PREFIX: _c, ...cleanEnv } = plain.environment;
    const host = {
      ...plain,
      environment: cleanEnv,
      execution: (slot: string) => (basename(slot) === 'adapter' ? adapter : listExecution),
    };
    const exit = await verify(
      ['plan', '--repository', repo, '--git', gitPath(), '--base', base, '--contract', contract],
      host,
    );
    assert.equal(lines.length, 1);
    return { exit, line: JSON.parse(lines[0]!) as Record<string, unknown> };
  };

  // Refusal / blocked case: pytest listing fails -> inventory_missing must still name `.venv/`.
  const blocked = await runPlan(async () => ({
    started: true,
    confirmedEnd: true,
    aborted: false,
    expired: false,
    code: 1,
    stdout: '',
    stderr: 'No module named pytest\n',
  }));
  assert.equal(blocked.exit, EXIT.domainBlocked);
  assert.equal(blocked.line['outcome'], 'blocked');
  assert.equal(blocked.line['reason'], 'inventory_missing');
  assert.equal(blocked.line['pythonEnvironment'], '.venv/');

  // Control: successful listing -> planned also reports `.venv/`.
  const planned = await runPlan(async () => ({
    started: true,
    confirmedEnd: true,
    aborted: false,
    expired: false,
    code: 0,
    stdout: 'tests/test_ok.py::test_ok\n\n1 test collected in 0.01s\n',
    stderr: '',
  }));
  assert.equal(planned.exit, EXIT.passed);
  assert.equal(planned.line['outcome'], 'planned');
  assert.equal(planned.line['pythonEnvironment'], '.venv/');
});
