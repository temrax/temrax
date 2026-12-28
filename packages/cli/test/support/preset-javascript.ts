import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { run } from '../../src/cli.ts';
import { git } from './gate-world.ts';
import { commitAll, type Files } from './test-command.ts';
import { makeHost } from './world.ts';

export function project(t: TestContext, files: Files) {
  const shown: string[] = [];
  const { root, host, lines } = makeHost(t);
  const terminalHost = {
    ...host,
    terminal: () => ({
      show: (text: string) => {
        shown.push(text);
      },
      ask: async () => '',
    }),
  };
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
      const exit = await run(['init', '--repository', folder, ...options], terminalHost);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
    untouched: () =>
      ['temrax.config.json', 'AGENTS.md', 'CLAUDE.md', '.claude'].every(
        (name) => !existsSync(join(folder, name)),
      ),
  };
}

export const before = (stack: string) => `{
  "schemaVersion": 7,
  "operation": {
    "mode": "single-user"
  },
  "evidence": {
    "verify": {
      "effectLevel": "required"
    }${stack}
  },
  "mergeGovernance": {
    "gate": {
      "effectLevel": "required"
    }
  }
}
`;
export const NODE_BEFORE = before('');
export const PYTHON_BEFORE = before(',\n    "stack": {\n      "adapter": "python"\n    }');

export const NPM_LOCK_V3 = JSON.stringify({ lockfileVersion: 3, packages: {} });
export const PNPM_LOCK_V9 = "lockfileVersion: '9.0'\n";
export const YARN_CLASSIC_LOCK = '# yarn lockfile v1\n';
export const YARN_BERRY_LOCK = '__metadata:\n  version: 10\n';
