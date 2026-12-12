import { privateTestFolder } from '../../../supervisor/test/support/helper-store.ts';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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

function checkout(root: string) {
  const main = join(root, 'repository');
  const tree = join(root, 'package tree');
  const state = join(root, 'state');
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
  return { main, tree, state, environment, git };
}

type PrepareClient = (template: Pick<WorkFixture, 'root' | 'main' | 'git'>) => string;

function initialize(root: string, prepare?: PrepareClient) {
  const { main, git } = checkout(root);
  mkdirSync(main);
  git(main, 'init', '-b', 'codex/main');
  git(main, 'config', 'user.name', 'Example');
  git(main, 'config', 'user.email', 'worker@example.invalid');
  // These short-lived repositories never need a maintenance process after a commit.
  git(main, 'config', 'maintenance.auto', 'false');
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
  const clientHome = prepare?.({ root, main, git: (...args) => git(main, ...args) });
  git(main, 'branch', 'codex/package');
  return { main, clientHome, base: git(main, 'rev-parse', 'HEAD') };
}

// Only the main repository is a template. Git creates both ends of the link
// in the case directory and owns all writes to Git metadata.
function copyCheckout(template: ReturnType<typeof initialize>, root: string) {
  const { main, tree, state, git } = checkout(root);
  cpSync(template.main, main, { recursive: true });
  git(main, 'config', 'core.hooksPath', join(main, '.githooks'));
  git(main, 'worktree', 'add', tree, 'codex/package');
  mkdirSync(state);
  if (template.clientHome)
    cpSync(template.clientHome, join(root, basename(template.clientHome)), { recursive: true });
  return fixture(root, template.base);
}

// Build lazily so that a skipped client test never prepares an executable.
export function workFixtures(prepare?: PrepareClient) {
  let parent: string | undefined;
  let template: ReturnType<typeof initialize> | undefined;
  function workFixture() {
    parent ??= privateTestFolder('temrax-work-');
    template ??= initialize(mkdtempSync(join(parent, 'base-')), prepare);
    return copyCheckout(template, mkdtempSync(join(parent, 'case-')));
  }
  function removeWorkFixtures() {
    if (parent) rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
    parent = undefined;
    template = undefined;
  }
  return { workFixture, removeWorkFixtures };
}

export const { workFixture, removeWorkFixtures } = workFixtures();

function fixture(root: string, base: string): WorkFixture {
  const { main, tree, state, environment, git } = checkout(root);
  const f: WorkFixture = {
    root,
    main,
    state,
    tree,
    base,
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
