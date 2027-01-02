// A Git server for the shared results: a bare repository in a private folder. Every call that would
// go to the project's server runs with real Git against it, and a test can step in before one.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SharedResult } from '@temrax/schema/governance';
import type { GitPushInvocation, GitPushResult, GitPushRunner } from '../../src/git-push.ts';
import { runRealGit } from './git-host.ts';
import { git } from './gate-world.ts';

export type Call = 'fetch' | 'push' | 'ls-remote';
type Step = (call: Call, count: number) => Promise<GitPushResult | void> | GitPushResult | void;

export function sharedServer(root: string, step: Step = () => undefined) {
  const bare = join(root, 'server.git');
  mkdirSync(bare);
  git(bare, ['init', '--quiet', '--bare', '--initial-branch', 'main']);
  const calls: Call[] = [];
  const invocations: GitPushInvocation[] = [];
  const names: readonly Call[] = ['fetch', 'push', 'ls-remote'];
  const gitPush = (program: string): GitPushRunner => ({
    async run(invocation) {
      const call = names.find((name) => invocation.args.includes(name))!;
      calls.push(call);
      invocations.push(invocation);
      const answer = await step(call, calls.filter((item) => item === call).length);
      if (answer) return answer;
      const args = invocation.args.map((arg) =>
        /^https:\/\//u.test(arg)
          ? bare
          : arg.replace(/^(remote\..+\.url=)https:\/\/.+$/u, `$1${bare}`),
      );
      const env = { ...invocation.env, GIT_ALLOW_PROTOCOL: 'file' };
      const local = ['-c', 'protocol.file.allow=always'];
      return runRealGit(program, [...local, ...args], invocation.cwd, env, invocation.timeoutMs);
    },
  });
  return { bare, calls, invocations, gitPush };
}

const id = (digit: string) => digit.repeat(40);
export function sharedResult(landed: string, changes: Partial<SharedResult> = {}): SharedResult {
  return {
    schemaVersion: 1,
    kind: 'shared-result',
    landed: id(landed),
    base: id('0'),
    head: id(landed),
    tree: id('f'),
    verify: '5'.repeat(64),
    check: 'tests',
    request: null,
    criteria: {
      test: 1,
      check: 0,
      file: 0,
      open: 0,
      dropped: 0,
      changed: 0,
      unreadable: 0,
      none: false,
    },
    temrax: '2.0.0',
    ...changes,
  };
}
