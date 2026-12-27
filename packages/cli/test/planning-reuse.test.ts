import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { parseStackRequest } from '@temrax/schema/stack-protocol';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { command, commandWorld, configuration } from './support/test-command.ts';
import { PROJECT, verifyWorld } from './support/verify.ts';

test('a test renamed during planning invalidates the supervised answer', async (t) => {
  const { 'package.json': manifest, 'test/a.test.mjs': source } = PROJECT;
  const world = verifyWorld(t, undefined, { 'package.json': manifest, 'test/a.test.mjs': source });
  const before = join(world.repository, 'test/a.test.mjs');
  const after = join(world.repository, 'test/b.test.mjs');
  let edit = true;
  const execution: Host['execution'] = (slot) => {
    const execute = world.host.execution(slot);
    if (basename(slot) !== 'adapter') return execute;
    return async (request) => {
      const answer = await execute(request);
      if (edit && parseStackRequest(request.input).operation === 'steps') {
        renameSync(before, after);
        edit = false;
      }
      return answer;
    };
  };
  const plan = () => run(['verify', 'plan', ...world.shared()], { ...world.host, execution });
  assert.equal(await plan(), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'adapter_refused');
  renameSync(after, before);
  assert.equal(await plan(), EXIT.passed);
});

test('each Node plan gets fresh supervised facts, once per identical question', async (t) => {
  const world = verifyWorld(t);
  const questions: string[] = [];
  const execution: Host['execution'] = (slot) => {
    const execute = world.host.execution(slot);
    if (basename(slot) !== 'adapter') return execute;
    return (request) => {
      questions.push(parseStackRequest(request.input).operation);
      return execute(request);
    };
  };
  const plan = () => run(['verify', 'plan', ...world.shared()], { ...world.host, execution });
  assert.equal(await plan(), EXIT.passed);
  const first = world.line();
  assert.equal(await plan(), EXIT.passed);
  // Unknown impact still asks for broad coverage. This project has one identical group.
  const expected = ['describe', 'affected', 'steps', 'affected'];
  assert.deepEqual(
    questions.filter((q) => expected.includes(q)),
    [...expected, ...expected],
  );
  assert.ok(first.plan.basePlan);
  assert.deepEqual(world.line().plan, first.plan);
});

test('a changed group order needs a second answer and its refusal is final for this plan', async (t) => {
  const commands = ['one', 'two'].map((name) =>
    command({ name, reports: [{ files: 'target/' + name + '.xml' }] }),
  );
  const world = commandWorld(t, {}, configuration(commands));
  const groups: string[][] = [];
  let reorder = true;
  const execution: Host['execution'] = (slot) => {
    const execute = world.host.execution(slot);
    if (basename(slot) !== 'adapter') return execute;
    return async (request) => {
      const question = parseStackRequest(request.input);
      const result = await execute(request);
      if (question.operation === 'affected' && reorder) {
        const response = JSON.parse(result.stdout);
        response.output.groups.reverse();
        return { ...result, stdout: JSON.stringify(response) };
      }
      if (question.operation === 'steps') {
        groups.push(question.input.groups.map((item) => item.group));
        if (groups.length === 2) return { ...result, code: 1 };
      }
      return result;
    };
  };
  const plan = () => world.verify({}, { execution }, 'plan');
  const blocked = await plan();
  assert.equal(blocked.exit, EXIT.domainBlocked);
  assert.equal(blocked.line.reason, 'adapter_refused');
  assert.deepEqual(groups, [
    ['two', 'one'],
    ['one', 'two'],
  ]);
  reorder = false;
  groups.length = 0;
  assert.equal((await plan()).exit, EXIT.passed);
  assert.deepEqual(groups, [['one', 'two']]);
});
