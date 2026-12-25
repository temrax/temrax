// Shared project fixtures for init-commands*.test.ts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../../src/cli.ts';
import { git } from './gate-world.ts';
import { commitAll, type Files } from './test-command.ts';
import { gitPath, makeHost } from './world.ts';

export function project(t: TestContext, files: Files) {
  const shown: string[] = [];
  const { root, host: plain, lines } = makeHost(t);
  const terminal = () => ({
    show: (text: string) => void shown.push(text),
    ask: async () => assert.fail('setup never prompts'),
  });
  const host = { ...plain, terminal };
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const read = () => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
  return {
    folder,
    read,
    shown,
    stack: () => evidenceSettings(resolveConfig({ project: read() })).stack,
    async init(...options: string[]) {
      // Setup looks at the files and starts nothing.
      const execution = () => assert.fail('setup started a job');
      const exit = await run(['init', '--repository', folder, ...options], { ...host, execution });
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    /** Commits what setup wrote and verifies a change on top of it. */
    async verify(operation: 'run' | 'plan') {
      const base = commitAll(folder, {});
      commitAll(folder, { 'src/change.txt': operation });
      const argv = ['--repository', folder, '--base', base, '--git', gitPath()];
      const exit = await run(['verify', operation, ...argv], host);
      return { exit, line: JSON.parse(lines.at(-1)!) };
    },
    untouched: () =>
      ['AGENTS.md', 'CLAUDE.md', '.claude'].every((name) => !existsSync(join(folder, name))),
  };
}

export const NODE: Files = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
  'test/sum.test.js': '',
};

export const PYTHON: Files = {
  'pyproject.toml': '[project]\nname = "toy"\n',
  'tests/test_sum.py': '',
};
