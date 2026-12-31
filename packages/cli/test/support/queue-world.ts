import assert from 'node:assert/strict';
import { basename } from 'node:path';
import type { Execution } from '@temrax/supervisor/execution';
import { readAdapterArguments, serveStack, stackAdapterProgram } from '../../src/stacks.ts';
import { isTestNode } from './small-node.ts';
import { verifyWorld, type VerifyWorld } from './verify.ts';

// Queue tests exercise the adapter protocol, not the adapter process. Use the same entry
// functions as stack-adapter.ts. Candidate listings and verification steps still run natively.
export const adapter: Execution = async ({ executable, args, cwd, input, env }) => {
  assert.ok(isTestNode(executable), executable);
  assert.equal(args[0], stackAdapterProgram());
  const started = readAdapterArguments(args.slice(1));
  assert.ok(started);
  return {
    started: true,
    confirmedEnd: true,
    aborted: false,
    expired: false,
    code: 0,
    stdout: serveStack(
      started.adapter,
      cwd,
      input,
      started.checks,
      env['TEMRAX_ADAPTER_REPORTS'],
      started.commands,
    ),
    stderr: '',
  };
};

export function queueWorld(...args: Parameters<typeof verifyWorld>): VerifyWorld {
  const world = verifyWorld(...args);
  return {
    ...world,
    host: {
      ...world.host,
      execution: (slot) => (basename(slot) === 'adapter' ? adapter : world.host.execution(slot)),
    },
  };
}
