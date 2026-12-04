// The installed stack adapters (record 0004 decision 10, REQ-STACK-005): the entry layer composes
// each adapter with its runner plugins, because adapters and runners never depend on each other
// (dependency table row 3). The adapter runs out of process from this installation, never from
// configuration text or a candidate: a fixed argument vector naming the program beside this file
// and the adapter, one request on stdin, one response on stdout, through the supervisor.
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StackTransport } from '@temrax/core/evidence';
import { nodeRunner } from '@temrax/runner-node';
import { playwrightRunner } from '@temrax/runner-playwright';
import { pytestRunner } from '@temrax/runner-pytest';
import { vitestRunner } from '@temrax/runner-vitest';
import { nodeStack, serveStackRequest, type NodeStack } from '@temrax/stack-node';
import { pythonStack, servePythonRequest, type PythonStack } from '@temrax/stack-python';
import type { Execution } from '@temrax/supervisor/execution';

export const installedStacks = ['node', 'python'] as const;
export type InstalledStack = (typeof installedStacks)[number];

export function isInstalledStack(name: unknown): name is InstalledStack {
  return typeof name === 'string' && (installedStacks as readonly string[]).includes(name);
}

/** The adapter `name` with its runners, answering for the checkout at `root`. */
export function composeStack(name: 'node', root: string): NodeStack;
export function composeStack(name: 'python', root: string): PythonStack;
export function composeStack(name: InstalledStack, root: string): NodeStack | PythonStack {
  switch (name) {
    case 'node':
      return nodeStack({
        root,
        runners: [nodeRunner({ root }), vitestRunner({ root }), playwrightRunner({ root })],
      });
    case 'python':
      return pythonStack({ root, runners: [pytestRunner({ root })] });
  }
}

/** Answers one request text with the installed adapter `name` for the checkout at `root`. */
export function serveStack(name: InstalledStack, root: string, text: string): string {
  switch (name) {
    case 'node':
      return serveStackRequest(text, composeStack(name, root));
    case 'python':
      return servePythonRequest(text, composeStack(name, root));
  }
}

/** The absolute path of the adapter program of this installation (source or built). */
export function stackAdapterProgram(): string {
  const own = fileURLToPath(import.meta.url);
  return fileURLToPath(new URL(`./stack-adapter${extname(own)}`, import.meta.url));
}

export interface StackTransportOptions {
  /** The supervised execution the adapter process runs in. */
  readonly execution: Execution;
  /** The Node executable of this installation; the adapter is Temrax code, not a project tool. */
  readonly node: string;
  readonly adapter: InstalledStack;
  /** Absolute path of the bound tree's checkout, the adapter's working folder. */
  readonly cwd: string;
  /** The explicit environment of the adapter process. */
  readonly environment: Readonly<Record<string, string>>;
  readonly deadline?: number;
}

/**
 * A transport that runs the installed adapter once per request through the supervisor and gives
 * its standard output only after a confirmed end with exit code 0; anything else throws.
 */
export function supervisedStackTransport(options: StackTransportOptions): StackTransport {
  return {
    async exchange(request: string): Promise<string> {
      const result = await options.execution({
        executable: options.node,
        cwd: options.cwd,
        args: [stackAdapterProgram(), options.adapter],
        env: options.environment,
        input: request,
        deadline: options.deadline,
      });
      if (
        !result.started ||
        !result.confirmedEnd ||
        result.aborted ||
        result.expired ||
        result.code !== 0
      )
        throw new Error('stack adapter gave no answer');
      return result.stdout;
    },
  };
}
