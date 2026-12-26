// A new project with files of its own, in which `temrax init` runs in this process.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../../src/cli.ts';
import { git } from './gate-world.ts';
import { commitAll, type Files } from './test-command.ts';
import { makeHost } from './world.ts';

export function project(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const shown: string[] = [];
  const terminal = () => ({ show: (text: string) => shown.push(text), ask: async () => '' });
  return {
    folder,
    shown: () => shown.splice(0).join('\n'),
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], { ...host, terminal });
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    commands: () =>
      evidenceSettings(
        resolveConfig({ project: readFileSync(join(folder, 'temrax.config.json'), 'utf8') }),
      ).stack.commands ?? [],
  };
}
