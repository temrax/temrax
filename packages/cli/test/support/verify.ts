// Shared fixtures of the `temrax verify` end-to-end tests (verify.test.ts, verify-run.test.ts,
// verify-run-checkout.test.ts and verify-two-repositories.test.ts): the invented project, its
// contract head and the world that plans, approves and runs it. The tests are registered in those
// files and never here: Node's JUnit reporter names the file that registers a case as its file, and
// that mapping feeds execution evidence (test/support-modules.test.mjs).
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { withSmallNode } from './small-node.ts';
import { gitPath, makeWorld, type World } from './world.ts';

const passing =
  "import test from 'node:test';\ntest('adds', () => {});\ntest('keeps', () => {});\n";
export const PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
  '.gitignore': '',
};
export const CONTRACT = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
};

export interface VerifyWorld extends World {
  readonly contract: string;
  readonly state: string;
  line(): Record<string, any>;
  shared(): string[];
}

export function verifyWorld(
  t: TestContext,
  config: unknown = { schemaVersion: 4 },
  candidateFiles: Record<string, string> = PROJECT,
): VerifyWorld {
  const world = withSmallNode(makeWorld(t, { config, candidateFiles }));
  const contract = world.file('contract.json', JSON.stringify(CONTRACT));
  return {
    ...world,
    contract,
    state: join(world.home, '.temrax', 'state', 'verify'),
    line: () => JSON.parse(world.lines.at(-1)!),
    shared: () => [
      '--repository',
      world.repository,
      '--base',
      world.base,
      '--contract',
      contract,
      '--git',
      gitPath(),
    ],
  };
}

export const APPROVE = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];
