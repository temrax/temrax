import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../../src/cli.ts';
import { project } from '../../src/deliver.ts';
import { deliverProject } from './deliver-command.ts';
import { setup } from './delivery.ts';
import { git, NAME, PULL } from './gate-world.ts';
import { gitPath } from './world.ts';

/** It waits as long as `hold` lies beside the checkout and fails when `fail` does. */
const TEST = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import test from 'node:test';
const beside = (name) => new URL('../../' + name, import.meta.url);
appendFileSync(beside('starts'), basename(process.cwd()) + '\\n');
test('does as it is told', async () => {
  if (existsSync(beside('hold'))) writeFileSync(beside('held'), '');
  while (existsSync(beside('hold'))) await new Promise((resolve) => setTimeout(resolve, 50));
  if (existsSync(beside('fail'))) throw new Error('told to fail');
});
`;

/** Delivers one change. When its test has ended, `meanwhile` runs before anything judges it. */
export async function world(t: TestContext) {
  const { world, hostFor, row, service } = await setup(t);
  const { work, base } = world;
  const { root } = world.world;
  const commit = (folder: string, name: string, text: string) => {
    writeFileSync(join(folder, name), text);
    git(folder, ['add', '--all']);
    git(folder, ['commit', '--quiet', '--message', name]);
    return git(folder, ['rev-parse', 'HEAD']).trim();
  };
  row.head = commit(work, 'test/a.test.mjs', TEST);
  const other = join(root, 'other');
  git(work, ['worktree', 'add', '--quiet', '--detach', other]);
  const lines: string[] = [];
  const verifyIn = async (folder: string) => {
    const argv = ['verify', 'run', '--repository', folder, '--base', base, '--git', gitPath()];
    const exit = await run(argv, { ...world.host, write: (line) => void lines.push(line) });
    const { reason, green } = JSON.parse(lines.at(-1)!);
    return { exit, reason, green };
  };
  const verify = async () => {
    const { exit, reason } = await verifyIn(other);
    return { exit, reason };
  };
  /** The gate by hand, with a green run of this worktree. */
  const gate = async (green: string) => {
    const tools = ['--git', gitPath(), '--gh', gitPath()];
    const pull = ['--repository-name', NAME, '--pull-request', String(PULL), '--green', green];
    const argv = ['gate', '--vcs', 'github', '--repository', work, ...tools, ...pull];
    const exit = await run(argv, hostFor([row]));
    const reasons = world.last().decision?.reasons.map(({ code }: { code: string }) => code);
    return { exit, reasons, landed: service.advances().length };
  };
  const deliver = async (meanwhile: () => Promise<void>) => {
    const host = hostFor([row]);
    let left = true;
    const execution = (slot: string): Execution => {
      const real = host.execution(slot);
      if (basename(slot) !== 'adapter') return real;
      return async (request) => {
        if (left && JSON.parse(request.input).operation === 'evidence') {
          left = false;
          await meanwhile();
        }
        return real(request);
      };
    };
    const exit = await deliverProject({ ...host, execution }, await project(host, work, gitPath()));
    assert.equal(left, false);
    return { exit, answer: world.last(), landed: service.advances().length };
  };
  return { ...{ root, other, commit, verify, deliver, gate }, verifyHere: () => verifyIn(work) };
}
