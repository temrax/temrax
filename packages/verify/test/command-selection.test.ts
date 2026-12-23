import assert from 'node:assert/strict';
import test from 'node:test';
import {
  baseConfiguration,
  basePlan,
  changedPaths,
  readCommandChange,
  VerifyRefusal,
} from '../src/index.ts';
import { commandPlanMatches, commandStep } from '../src/command-selection.ts';
import { toyRepository } from './support/world.ts';

test('the bound change determines exactly which command steps a green plan must name', async (t) => {
  const commands = ['backend', 'web'].map((name) => ({
    name,
    paths: [name + '/', 'shared/'].sort(),
    tool: 'tool',
    format: 'junit-xml',
    reports: 'stdout',
  }));
  const text = JSON.stringify({
    schemaVersion: 10,
    evidence: { stack: { adapter: 'command', commands } },
  });
  const git = toyRepository(t, { 'temrax.config.json': text, 'backend/a': 'a' });
  const base = git.run('rev-parse', 'HEAD');
  const config = await baseConfiguration(git, base);
  const plan = (changed: string[], ...names: string[]) =>
    basePlan({
      base,
      configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
      adapter: { name: 'command', version: 1 },
      changed,
      unknown: [],
      groups: names.map((group) => ({ group, steps: [commandStep(group)] })),
    });
  const head = git.commit({ 'web/a': 'a' });
  const web = await changedPaths(git, base, head);
  const unavailable = async (): Promise<never> => {
    throw new VerifyRefusal('git_failed');
  };
  const change = (list: typeof changedPaths) =>
    readCommandChange(git, base, head, config.settings.stack, list);
  const recovered = await change(unavailable);
  assert.deepEqual(recovered.changed, ['web/a']);
  assert.deepEqual(
    recovered.commands.run.map((entry) => entry.name),
    ['backend', 'web'],
  );
  assert.deepEqual(
    (await change(changedPaths)).commands.run.map((entry) => entry.name),
    ['web'],
  );
  assert.ok(commandPlanMatches(plan(web, 'web'), config, web));
  assert.ok(!commandPlanMatches(plan(web, 'backend'), config, web));
  assert.ok(!commandPlanMatches(plan(web, 'backend', 'web'), config, web));
  git.run('rm', 'backend/a');
  const rename = await changedPaths(git, base, git.commit({}));
  assert.deepEqual(rename, ['backend/a', 'web/a']);
  assert.ok(commandPlanMatches(plan(rename, 'backend', 'web'), config, rename));
  assert.ok(!commandPlanMatches(plan(rename, 'web'), config, rename));
  assert.ok(!commandPlanMatches(plan(web, 'web'), config, rename));
  const rules = ['temrax.config.json'];
  assert.ok(commandPlanMatches(plan(rules, 'backend', 'web'), config, rules));
  assert.ok(!commandPlanMatches(plan(rules, 'web'), config, rules));
});
