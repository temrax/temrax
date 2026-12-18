import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { workGitEnvironment } from '../src/work/tree.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

test(
  'Windows commit ignores a planted scanner and still rejects a staged secret',
  {
    skip: process.platform !== 'win32',
  },
  () => {
    const f = workFixture();
    const canary = join(f.root, 'outside-canary');
    const trace = join(f.root, 'scanner-version');
    const scanner = join(f.tree, 'gitleaks.exe');
    const rule = join(f.main, '.githooks', 'synthetic.toml');
    const hookScript = join(f.main, '.githooks', 'scan.cjs');
    const hook = join(f.main, '.githooks', 'pre-commit');
    const planted = join(f.tree, 'version');
    writeFileSync(join(f.main, '.git', 'info', 'exclude'), 'gitleaks.exe\nversion\n');
    writeFileSync(
      rule,
      [
        '[[rules]]',
        'id = "synthetic-fixture"',
        'description = "synthetic test marker"',
        "regex = '''SYNTHETIC-SECRET-[A-F0-9]{12}'''",
      ].join('\n') + '\n',
    );
    writeFileSync(
      hookScript,
      [
        "const { spawnSync } = require('node:child_process');",
        "const { writeFileSync } = require('node:fs');",
        `const version = spawnSync('gitleaks', ['version'], { encoding: 'utf8' });`,
        `writeFileSync(${JSON.stringify(trace)}, version.stdout.trim());`,
        'if (version.status !== 0) process.exit(1);',
        `const scan = spawnSync('gitleaks', ['git', '--staged', '--no-banner', '--redact', '--config', ${JSON.stringify(rule)}, '.'], { encoding: 'utf8' });`,
        'process.exit(scan.status ?? 1);',
      ].join('\n') + '\n',
    );
    writeFileSync(hook, '#!/bin/sh\nnode "' + hookScript.replaceAll('\\', '/') + '"\n');

    const ignored = f.git('check-ignore', 'gitleaks.exe', 'version').split(/\r?\n/u);
    assert.deepEqual(ignored, ['gitleaks.exe', 'version']);
    const env = workGitEnvironment(f.request().environment);
    const git = (...args: string[]) =>
      execFileSync(testGit, ['-c', 'core.fsmonitor=false', ...args], {
        cwd: f.tree,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    copyFileSync(process.execPath, scanner);
    writeFileSync(
      planted,
      `require('node:fs').writeFileSync(${JSON.stringify(canary)}, 'escaped');\n`,
    );
    writeFileSync(join(f.tree, 'original'), 'allowed change');
    git('add', '--all', '--', '.');
    let commitError: unknown;
    try {
      git('commit', '-m', 'D1 Save worker changes');
    } catch (error) {
      commitError = error;
    }
    assert.equal(existsSync(canary), false, 'a worker executable ran outside the sandbox');
    assert.equal(commitError, undefined);
    assert.match(readFileSync(trace, 'utf8'), /^v?\d+\.\d+/u);
    assert.equal(f.git('show', 'HEAD:original'), 'allowed change');
    const allowedHead = f.git('rev-parse', 'HEAD');
    assert.equal(f.git('status', '--porcelain'), '');

    writeFileSync(join(f.tree, 'original'), 'SYNTHETIC-SECRET-A1B2C3D4E5F6');
    git('add', '--all', '--', '.');
    assert.throws(() => git('commit', '-m', 'D1 Save worker changes'));
    assert.equal(existsSync(canary), false);
    assert.equal(f.git('rev-parse', 'HEAD'), allowedHead);
    assert.equal(f.git('show', ':original'), 'SYNTHETIC-SECRET-A1B2C3D4E5F6');
  },
);
