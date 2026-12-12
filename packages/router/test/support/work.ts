import { privateTestFolder } from '../../../supervisor/test/support/helper-store.ts';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ReleasedOperation } from '@temrax/schema/config';
import type { PersonalHostAllowance } from '../../src/host.ts';
import type { WorkerInput, WorkRequest } from '../../src/work/turn.ts';
import { personalHost } from './personal-host.ts';

export interface WorkFixture {
  readonly root: string;
  readonly main: string;
  readonly state: string;
  tree: string;
  base: string;
  host: PersonalHostAllowance | null;
  write: boolean;
  confirmed: boolean;
  location: 'remote' | 'native';
  releases: ReleasedOperation[] | null;
  starts: number;
  onStart: (input: WorkerInput) => void | Promise<void>;
  git(...args: string[]): string;
  request(): WorkRequest;
}

export function workFixture(t: TestContext): WorkFixture {
  const root = privateTestFolder('temrax-work-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const main = join(root, 'repository');
  const tree = join(root, 'package tree');
  const state = join(root, 'state');
  mkdirSync(main);
  mkdirSync(state);
  const environment = {
    PATH: process.env.PATH!,
    HOME: root,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    ...(process.platform === 'win32'
      ? { SystemRoot: process.env.SystemRoot!, USERPROFILE: root }
      : {}),
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(testGit, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: environment,
    }).trim();
  git(main, 'init', '-b', 'codex/main');
  git(main, 'config', 'user.name', 'Example');
  git(main, 'config', 'user.email', 'worker@example.invalid');
  const hooks = join(main, '.githooks');
  mkdirSync(hooks);
  for (const name of ['pre-commit', 'commit-msg', 'pre-push', 'pre-merge-commit'])
    writeFileSync(join(hooks, name), '#!/bin/sh\necho ' + name + ' >> "$(dirname "$0")/trace"\n', {
      mode: 0o755,
    });
  writeFileSync(join(main, 'original'), 'before');
  git(main, 'add', 'original');
  git(main, 'commit', '-m', 'Initial');
  git(main, 'config', 'core.hooksPath', hooks);
  git(main, 'worktree', 'add', '-b', 'codex/package', tree);
  const f: WorkFixture = {
    root,
    main,
    state,
    tree,
    base: git(main, 'rev-parse', 'HEAD'),
    host: personalHost(),
    write: true,
    confirmed: true,
    location: 'native',
    releases: ['work'],
    starts: 0,
    onStart() {},
    git: (...args) => git(f.tree, ...args),
    request() {
      return {
        state,
        repository: main,
        common: join(main, '.git'),
        worktree: f.tree,
        base: f.base,
        job: randomUUID(),
        delivery: 'D1',
        git: testGit,
        environment,
        deadline: Date.now() + 120_000,
        maxConcurrentTurns: 1,
        personalHost: f.host,
        model: 'example-model',
        effort: 'high',
        brief: 'Private brief',
        conversation: null,
        security: {
          secretPatterns: [],
          exclude: [],
          readProfile: { denyPaths: [], allowedTools: [] },
          ...(f.releases
            ? {
                providerData: [
                  {
                    provider: 'openai',
                    operations: f.releases,
                    sides: ['candidate'] as const,
                    attachments: false,
                  },
                ],
              }
            : {}),
        },
        adapter: {
          client: ['fixture'],
          provider: 'openai',
          execution: {
            read: true,
            write: f.write,
            confirmedEnd: f.confirmed,
            providerSession: 'codex-thread',
            workLocation: { kind: f.location, path: null },
          },
          async run(input) {
            input.starting('client');
            f.starts++;
            await f.onStart(input);
            return { conversation: randomUUID(), usage: null, text: 'finished', cause: null };
          },
        },
      };
    },
  };
  return f;
}
