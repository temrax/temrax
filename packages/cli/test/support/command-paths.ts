import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../../src/outcome.ts';
import { git } from './gate-world.ts';
import { command, commandWorld, configuration, PASSED } from './test-command.ts';
import type { TestContext } from 'node:test';

export const backend = command({
  name: 'backend',
  paths: ['backend/', 'shared/'],
  args: ['tool.mjs', 'backend.json', '{reports}'],
});
export const web = command({
  name: 'web',
  paths: ['shared/', 'web/'],
  args: ['tool.mjs', 'web.json', '{reports}'],
});
export const docs = command({
  name: 'docs',
  paths: ['docs/'],
  args: ['tool.mjs', 'docs.json', '{reports}'],
});
export const commands = [backend, web, docs];
export const all = ['backend', 'docs', 'web'];
export const reason = 'No changed path matched this command.';

export const fixture = (xml: string) =>
  JSON.stringify({ write: { 'target/result.xml': xml }, witness: '../starts' });

export const commandFiles = {
  'src/value.txt': 'changed\n', // Neutralize the helper's default edit.
  'backend/a': 'old',
  'backend/other': 'untouched',
  'backend.json': fixture(PASSED),
  'web.json': fixture(PASSED),
  'docs.json': fixture(PASSED),
};

export const files = {
  ...commandFiles,
  'web/existing': 'same-content\n',
  'outside-file': 'same-content\n',
};

export function verifySelection(path: string, expected: readonly string[]) {
  return async (t: TestContext) => {
    const change: Record<string, string> =
      path === 'temrax.config.json'
        ? { [path]: JSON.stringify(configuration([web])) }
        : path === 'temrax.config.json+shared'
          ? { 'temrax.config.json': JSON.stringify(configuration([web])), 'shared/a': 'new' }
          : path === 'mixed'
            ? { 'web/a': 'new', README: 'unowned' }
            : {};
    const world = commandWorld(t, files, configuration(commands), change);
    if (path.startsWith('rename')) {
      if (path === 'rename') {
        mkdirSync(join(world.repository, 'web'), { recursive: true });
        git(world.repository, ['mv', 'backend/a', 'web/a']);
      } else if (path === 'rename-out') {
        git(world.repository, ['mv', 'backend/a', 'outside']);
      } else if (path === 'rename-in') {
        git(world.repository, ['mv', 'outside-file', 'web/moved-in']);
      } else if (path === 'rename-same') {
        git(world.repository, ['mv', 'web/existing', 'web/renamed']);
      } else if (path === 'rename-case') {
        // Two-step case rename with empty-dir cleanup works identically on Windows and Linux.
        git(world.repository, ['mv', 'web/existing', 'rename-case.tmp']);
        rmSync(join(world.repository, 'web'), { recursive: true, force: true });
        mkdirSync(join(world.repository, 'Web'), { recursive: true });
        git(world.repository, ['mv', 'rename-case.tmp', 'Web/existing']);
      }
      git(world.repository, ['commit', '-qm', `Rename (${path})`]);
    }
    const { exit, line } = await world.verify();
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    const starts = readFileSync(join(world.root, 'starts'), 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row)[0])
      .sort();
    assert.deepEqual(
      starts,
      expected.map((name) => name + '.json'),
    );
    assert.deepEqual(line.commands.map((c: { name: string }) => c.name).sort(), expected);
    assert.deepEqual(line.plan.groups.map((g: { group: string }) => g.group).sort(), expected);
    const storedPlan = JSON.parse(
      git(world.repository, ['show', `refs/temrax/approvals:${line.plan.basePlan}`]),
    );
    assert.equal(storedPlan.schemaVersion, 1);
    assert.deepEqual(storedPlan.groups.map((g: { group: string }) => g.group).sort(), expected);
    assert.deepEqual(
      line.skippedCommands ?? [],
      commands
        .filter((c) => !expected.some((n) => n === c.name))
        .map(({ name }) => ({ name, reason })),
    );
  };
}
