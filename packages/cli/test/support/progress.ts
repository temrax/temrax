// Shared helpers for outer non-terminal progress tests (V1.118).
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Host, Terminal } from '../../src/host.ts';
import { projectText } from '../../../gate/test/support/world.ts';
import {
  defaultBranchAnswer,
  landingAnswer,
  ok,
  platform,
  pullAnswer,
} from '../../../vcs-github/test/support/world.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { BASE_FILES, DELIVERY, git, NAME, PULL } from './gate-world.ts';
import { adapter } from './queue-world.ts';
import { CONTRACT, PROJECT } from './verify.ts';
import { gitPath, makeHost, removeAll } from './world.ts';

export const D = 'Delivering the change. This can take as long as the tests.\n';
export const D_STILL = 'Still delivering the change.\n';
export const V = 'Verifying the change. This can take as long as the tests.\n';
export const V_STILL = 'Still verifying the change.\n';
export const PERIOD_MS = 55_000;

export function inProcessAdapterHost(host: Host): Host {
  return {
    ...host,
    execution: (slot) => (basename(slot) === 'adapter' ? adapter : host.execution(slot)),
  };
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}

export interface SharedVerifyRepo {
  readonly root: string;
  readonly repository: string;
  readonly base: string;
  readonly candidate: string;
  readonly contract: string;
  dispose(): void;
  session(t: TestContext): {
    readonly root: string;
    readonly home: string;
    readonly lines: string[];
    readonly output: { stdout: string; stderr: string };
    readonly host: Host;
    line(): Record<string, any>;
    shared(): string[];
  };
}

/** One lightweight verify repository whose checkout is read-only across isolated per-call homes. */
export function createVerifyRepo(config: unknown = { schemaVersion: 4 }): SharedVerifyRepo {
  const root = mkdtempSync(join(tmpdir(), 'temrax-progress-v-'));
  const repository = join(root, 'repository');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--initial-branch', 'main']);
  writeFiles(repository, {
    'temrax.config.json': JSON.stringify(config, null, 2),
    'example.ts': 'export const example = 1;\n',
  });
  git(repository, ['add', '--all']);
  git(repository, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'invented base']);
  const base = git(repository, ['rev-parse', 'HEAD']);
  writeFiles(repository, { ...PROJECT, 'example.ts': 'export const example = 2;\n' });
  git(repository, ['add', '--all']);
  git(repository, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'invented candidate']);
  const candidate = git(repository, ['rev-parse', 'HEAD']);
  const contract = join(root, 'contract.json');
  writeFileSync(contract, JSON.stringify(CONTRACT));
  const sharedArgs = [
    '--repository',
    repository,
    '--base',
    base,
    '--contract',
    contract,
    '--git',
    gitPath(),
  ];
  return {
    root,
    repository,
    base,
    candidate,
    contract,
    dispose: () => removeAll(root),
    session(t) {
      const world = makeHost(t);
      const host = inProcessAdapterHost(world.host);
      return {
        ...world,
        host,
        line: () => JSON.parse(world.lines.at(-1)!) as Record<string, any>,
        shared: () => [...sharedArgs],
      };
    },
  };
}

export interface SharedDeliverRepo {
  readonly root: string;
  readonly work: string;
  readonly base: string;
  readonly head: string;
  dispose(): void;
  session(t: TestContext): {
    readonly world: {
      readonly world: ReturnType<typeof makeHost>;
      readonly host: Host;
      readonly work: string;
      readonly base: string;
      readonly head: string;
      last(): Record<string, any>;
    };
    readonly service: ReturnType<typeof platform>;
    readonly row: {
      readonly number: number;
      readonly source: string;
      readonly target: string;
      readonly branch: string;
      readonly state: string;
      readonly draft: boolean;
      readonly head: string;
      readonly base: string;
      readonly ref: string;
    };
    readonly hostFor: (rows: unknown) => Host;
  };
}

/** One lightweight GitHub-origin delivery repository without unused bare/worktree/store setup. */
export function createDeliverRepo(mode: 'pass' | 'red' = 'pass'): SharedDeliverRepo {
  const root = mkdtempSync(join(tmpdir(), 'temrax-progress-d-'));
  const work = join(root, 'work');
  mkdirSync(work);
  git(work, ['init', '--quiet', '--initial-branch', 'main']);
  const files: Record<string, string> = {
    ...BASE_FILES,
    ...VERIFIED_PROJECT,
    ...(mode === 'red'
      ? {
          'test/a.test.mjs':
            "import test from 'node:test';\ntest('fails', () => { throw new Error('red'); });\n",
        }
      : {}),
    'temrax.config.json': projectText({
      required: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    }),
  };
  writeFiles(work, files);
  git(work, ['add', '--all']);
  git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Invented base']);
  const base = git(work, ['rev-parse', 'HEAD']);
  writeFiles(work, DELIVERY);
  git(work, ['add', '--all']);
  git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Invented delivery']);
  const head = git(work, ['rev-parse', 'HEAD']);
  git(work, ['branch', '-m', 'feature/first']);
  git(work, ['remote', 'add', 'origin', `https://github.com/${NAME}.git`]);

  return {
    root,
    work,
    base,
    head,
    dispose: () => removeAll(root),
    session(t) {
      const hostWorld = makeHost(t);
      const baseHost = inProcessAdapterHost(hostWorld.host);
      const row = {
        number: PULL,
        source: NAME,
        target: NAME,
        branch: 'feature/first',
        state: 'open',
        draft: false,
        head,
        base,
        ref: 'main',
      };
      let advanced = false;
      const service = platform({
        read: () =>
          ok(
            pullAnswer(
              {
                headRefOid: row.head,
                baseRefName: row.ref,
                baseRefOid: row.base,
                baseRef: { target: { oid: row.base } },
              },
              { mergeQueue: null, defaultBranchRef: { name: 'main' } },
            ),
          ),
        landing: () => {
          const after = advanced;
          if (after) advanced = false;
          const result = landingAnswer(row.base, row.head, after, row.ref, NAME);
          result.data.repository.defaultBranchRef.name = 'main';
          result.data.repository.pullRequest.baseRefOid = row.base;
          return ok(JSON.stringify(result));
        },
        advance: () => {
          advanced = true;
          return ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } }));
        },
        defaultBranch: () => ok(defaultBranchAnswer('main', row.base, NAME)),
      });
      const hostFor = (rows: unknown): Host => ({
        ...baseHost,
        github: () => ({
          run: async (args, input, limit) => {
            if (args[0] === 'api' && args[1] === '--hostname') {
              assert.equal(args[2], 'github.com');
              if (
                args[3] ===
                'repos/' + NAME + '/pulls?state=open&per_page=10&head=example-org%3Afeature%2Ffirst'
              ) {
                return { exit: 0, stdout: Buffer.from(JSON.stringify(rows)) };
              }
              assert.fail('unexpected GitHub API call: ' + args[3]);
            }
            return service.runner.run(args, input, limit);
          },
        }),
      });
      return {
        world: {
          world: hostWorld,
          host: baseHost,
          work,
          base,
          head,
          last: () => JSON.parse(hostWorld.lines.at(-1)!) as Record<string, any>,
        },
        service,
        row,
        hostFor,
      };
    },
  };
}

export function recordingTerminal(): { terminal: Terminal; shown: string[]; asked: string[] } {
  const shown: string[] = [];
  const asked: string[] = [];
  return {
    shown,
    asked,
    terminal: {
      show: (text) => void shown.push(text),
      ask: async (question) => {
        asked.push(question);
        return null;
      },
    },
  };
}

/** Returns a Host with the `terminal` property genuinely omitted (`'terminal' in host === false`). */
export function withoutTerminal(host: Host): Host {
  const copy = { ...host };
  delete (copy as { terminal?: Host['terminal'] }).terminal;
  assert.equal('terminal' in copy, false);
  return copy;
}

export function deferred<T = void>(t?: TestContext) {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  t?.after(() => resolve(undefined as T));
  return { promise, resolve, reject };
}

/** Waits for `entered`, or fails immediately with the printed reason if `pending` settles first. */
export async function waitForEntry(
  entered: Promise<void>,
  pending: Promise<number>,
  stage: string,
  detail: () => string,
): Promise<void> {
  const outcome = await Promise.race([
    entered.then(() => ({ kind: 'entered' as const })),
    pending.then(
      (exit) => ({ kind: 'exited' as const, exit }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    ),
  ]);
  if (outcome.kind === 'entered') return;
  if (outcome.kind === 'rejected') {
    assert.fail(`run rejected before reaching ${stage}: ${String(outcome.error)}`);
  }
  assert.fail(
    `run exited (${outcome.exit}) before reaching ${stage}: ${detail() || '(no output)'}`,
  );
}

/** Observes 55 s progress intervals independently of 1 s command-watch intervals. */
export function trackProgressTimers(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const created: { handle: ReturnType<typeof setInterval>; unrefCalled: boolean }[] = [];
  const active = new Set<ReturnType<typeof setInterval>>();
  globalThis.setInterval = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const handle = originalSet(callback, delay, ...args);
    if (delay === PERIOD_MS) {
      const record = { handle, unrefCalled: false };
      const origUnref = handle.unref.bind(handle);
      handle.unref = () => {
        record.unrefCalled = true;
        return origUnref();
      };
      created.push(record);
      active.add(handle);
    }
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    if (handle !== undefined) active.delete(handle);
    return originalClear(handle);
  }) as typeof clearInterval;
  t.after(() => {
    globalThis.setInterval = originalSet;
    globalThis.clearInterval = originalClear;
  });
  return {
    created: () => created.length,
    active: () => active.size,
    allUnref: () => created.every((entry) => entry.unrefCalled),
  };
}

/** Hides every `gh` candidate path so typed `deliver` hits `missing_gh` on any machine. */
export function hideAllGh(t: TestContext, folder: string): void {
  const original = fs.realpathSync;
  fs.realpathSync = new Proxy(original, {
    apply(fn, self, args) {
      const path = String(args[0] ?? '');
      if (/(?:^|[\\/])gh(?:\.exe)?$/iu.test(path)) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return Reflect.apply(fn, self, args);
    },
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'cwd', () => folder);
  t.after(() => {
    fs.realpathSync = original;
    syncBuiltinESMExports();
  });
}
