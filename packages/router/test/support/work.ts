import { privateTestFolder } from '../../../supervisor/test/support/helper-store.ts';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { after, type TestContext } from 'node:test';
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

function initialize(root: string): WorkFixture {
  const { main, tree, state, git } = checkout(root);
  mkdirSync(main);
  mkdirSync(state);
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
  return fixture(root, git(main, 'rev-parse', 'HEAD'));
}

// Git stores both directions of the worktree link and the hooks path as absolute
// paths. Only the unique folder name changes between these sibling copies, even
// when Git quotes Windows separators in the configuration.
function copyCheckout(template: WorkFixture, root: string) {
  cpSync(template.root, root, { recursive: true });
  const { main, tree } = checkout(root);
  const common = join(main, '.git');
  const registrations = join(common, 'worktrees');
  const [name, extra] = readdirSync(registrations);
  if (!name || extra) throw new Error('expected one linked worktree in the template');
  const source = basename(template.root);
  for (const path of [
    join(tree, '.git'),
    join(registrations, name, 'gitdir'),
    join(common, 'config'),
  ]) {
    const text = readFileSync(path, 'utf8');
    if (!text.includes(source)) throw new Error('missing template path in ' + path);
    writeFileSync(path, text.replaceAll(source, basename(root)));
  }
  return fixture(root, template.base);
}

// Build lazily so that a skipped client test never prepares an executable.
export function workFixtures(prepare?: (template: WorkFixture) => void) {
  let parent: string | undefined;
  let template: WorkFixture | undefined;
  after(() => {
    if (parent) rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
  });
  return (t: TestContext) => {
    parent ??= privateTestFolder('temrax-work-');
    if (!template) {
      const initial = initialize(mkdtempSync(join(parent, 'base-')));
      prepare?.(initial);
      template = initial;
    }
    const root = mkdtempSync(join(parent, 'case-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    return copyCheckout(template, root);
  };
}

export const workFixture = workFixtures();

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
