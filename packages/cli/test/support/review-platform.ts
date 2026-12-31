// `temrax review --vcs github` without a helper or a client executable: GitHub answers with recorded
// answers through the host's seam, Git's object read runs as a plain child process, and the
// Responses API answers through a stub transport. Records and reports stay in the local records
// repository, a working repository as Temrax's own main folder is. The initial pair is the merge
// base of the platform's base tip and the head, then the head; the gate's validity rule judges the
// record against the tip. Repositories, records, accounts and keys are invented.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import type { TestContext } from 'node:test';
import * as zlib from 'node:zlib';
import { loadConfig } from '@temrax/core/config';
import { releasedPaths, verdictValidity } from '@temrax/review';
import type { ReviewView } from '@temrax/router';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import type { Verdict } from '@temrax/schema/governance';
import type { Execution } from '@temrax/supervisor/execution';
import { changedPaths } from '@temrax/verify';

import type { Host } from '../../src/host.ts';
import { readJobView } from '../../src/job-run.ts';
import { placesOf } from '../../src/places.ts';
import { json, message, reasoning, response } from '../../../router/test/support/openai.ts';
import { ok, platform, pullAnswer } from '../../../vcs-github/test/support/world.ts';
import { gitPath, KEY_NAME, makeWorld, MODEL, RELEASE } from './world.ts';
import type { World } from './world.ts';
import { plainHead } from '../../../supervisor/test/support/fixture-git.ts';

export const PULL = 7;
export const NAME = 'example-org/example-repo';
export const API_MODEL = 'gpt-6.1-sol';
export const OPENAI_KEY = 'TEMRAX_EXAMPLE_OPENAI_KEY';
export const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
export const ANSWER = 'VERDICT: APPROVE';

// A version-6 configuration that sets up only review: an OpenAI reviewer over the Responses API
// for a Claude author, whose family needs a profile of its own; both providers released.
export const CONFIG = {
  schemaVersion: 6,
  router: {
    route: 'api-first',
    assignments: [{ role: 'code-review', profiles: ['sol'] }],
    maxBudgetUsd: 2,
    timeoutMs: 120000,
  },
  models: [
    { id: 'claude-author', provider: 'anthropic', family: 'claude', model: MODEL, effort: 'high' },
    { id: 'sol', provider: 'openai', family: 'gpt', model: API_MODEL, effort: 'high' },
  ],
  credentials: {
    names: [
      { provider: 'anthropic', name: KEY_NAME },
      { provider: 'openai', name: OPENAI_KEY },
    ],
  },
  security: { providerData: RELEASE },
  review: { familyPolicy: [{ role: 'code-review', policy: 'other-family' }], rounds: 2 },
  mergeGovernance: { verdict: { effectLevel: 'required' } },
};

// In-process runner for git-objects' STREAM_READER so tests do not launch a fresh `node -e` process
// on every object/metadata read while still spawning the exact same plain `git` child processes.
type ReaderFn = (
  req: (specifier: string) => unknown,
  proc: Record<string, unknown>,
  buf: typeof Buffer,
) => void;
const readerCache = new Map<string, ReaderFn>();
const nodeCrypto = { createHash };

function isStreamReaderCommand(command: Parameters<Execution>[0]): boolean {
  return (
    command.executable === process.execPath &&
    command.args[0] === '-e' &&
    typeof command.args[1] === 'string' &&
    command.args[1].includes('function streamDiffSha256()') &&
    command.args[1].includes('main().catch(')
  );
}

function runStreamReaderInProcess(command: Parameters<Execution>[0]): ReturnType<Execution> {
  const source = command.args[1]!;
  let compiled = readerCache.get(source);
  if (!compiled) {
    const body = source.replace(
      /main\(\)\.catch\(([\s\S]*?)\);\s*$/u,
      'return main().then(() => process.exit(0), $1);',
    );
    compiled = new Function('require', 'process', 'Buffer', body) as ReaderFn;
    readerCache.set(source, compiled);
  }
  return new Promise((resolve) => {
    const children = new Set<ChildProcess>();
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      for (const child of children) {
        if (child.exitCode === null && !child.killed) child.kill();
      }
      children.clear();
      resolve({
        started: true,
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        aborted: false,
        expired: false,
        confirmedEnd: true,
      });
    };
    // A started program stops at its exit. This one runs on, so from then on it starts no Git, and
    // what it still does with the bytes that it has already read cannot fail the test.
    const trackedSpawn = (...spawnArgs: Parameters<typeof spawn>) => {
      if (settled) throw new Error('the reader has ended');
      const child = spawn(...spawnArgs);
      children.add(child);
      child.once('close', () => children.delete(child));
      const { stdout } = child;
      if (stdout) {
        const on = stdout.on.bind(stdout);
        stdout.on = (event: string | symbol, listener: (...values: any[]) => void) =>
          on(event, (...values: unknown[]) => {
            try {
              listener(...values);
            } catch (error) {
              if (!settled) throw error;
            }
          });
      }
      return child;
    };
    const req = (specifier: string): unknown => {
      if (specifier === 'node:child_process') return { spawn: trackedSpawn };
      if (specifier === 'node:crypto') return nodeCrypto;
      if (specifier === 'node:zlib') return zlib;
      return createRequire(import.meta.url)(specifier);
    };
    const fakeProcess = {
      argv: [command.executable, ...command.args.slice(2)],
      env: { ...command.env },
      platform: process.platform,
      stdin: Readable.from([Buffer.from(command.input ?? '', 'utf8')]),
      stdout: {
        write(chunk: Buffer | string) {
          if (settled) return true;
          outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
          return true;
        },
      },
      stderr: {
        write(chunk: Buffer | string) {
          if (settled) return true;
          errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
          return true;
        },
      },
      exit(code = 0): void {
        finish(code);
      },
    };
    try {
      const result = compiled!(req, fakeProcess, Buffer) as unknown;
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        (result as Promise<unknown>).catch((error) => {
          if (!settled) {
            errChunks.push(Buffer.from(String(error), 'utf8'));
            finish(3);
          }
        });
      }
    } catch (error) {
      if (!settled) {
        errChunks.push(Buffer.from(String(error), 'utf8'));
        finish(3);
      }
    }
  });
}

// Git's object read without a supervisor or helper; runs git-objects' stream reader in-process.
export const plainExecution: Execution = (command) => {
  if (isStreamReaderCommand(command)) return runStreamReaderInProcess(command);
  return new Promise((resolve) => {
    const child = spawn(command.executable, [...command.args], {
      cwd: command.cwd,
      env: { ...command.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const done = (started: boolean, code: number | null) =>
      resolve({
        started,
        code,
        stdout,
        stderr,
        aborted: false,
        expired: false,
        confirmedEnd: true,
      });
    child.on('error', () => done(false, null));
    child.on('close', (code) => done(true, code));
    child.stdin.on('error', () => undefined);
    child.stdin.end(command.input);
  });
};

export function git(directory: string, args: readonly string[]): string {
  const head = plainHead(directory, args);
  if (head !== null) return head;
  return execFileSync(gitPath(), ['-C', directory, '-c', 'maintenance.auto=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  }).trim();
}

export interface Platform {
  readonly world: World;
  readonly host: Host;
  /** The tip of the base branch the platform answers with. */
  tip: string;
  head: string;
  /** How many requests reached the Responses API. Set `model: null` to answer as the requested model. */
  readonly api: {
    requests: number;
    calls: number;
    answer: string;
    body: string;
    model: string | null;
  };
  /** A commit on `parent` changing `files`, in the records repository. */
  commitOn(parent: string, files: Readonly<Record<string, string>>): string;
  args(subcommand: 'run' | 'status', extra?: readonly string[]): string[];
  last(): Record<string, any>;
  verdicts(): Verdict[];
  /** The gate's validity rule for a record, with the inputs the gate composes for it now. */
  validity(record: Verdict): Promise<ReturnType<typeof verdictValidity>>;
}

export function onPlatform(
  t: TestContext,
  config: object = CONFIG,
  existingWorld?: World,
): Platform {
  const world = existingWorld ?? makeWorld(t, { config });
  const api = {
    requests: 0,
    calls: 0,
    answer: ANSWER,
    body: '',
    model: API_MODEL as string | null,
  };
  const state = { tip: world.base, head: world.candidate };
  const github = platform({
    read: () => ok(pullAnswer({ headRefOid: state.head, baseRef: { target: { oid: state.tip } } })),
  });
  const host: Host = {
    ...world.host,
    environment: { ...world.host.environment, [OPENAI_KEY]: 'invented-openai-value-never-real' },
    execution: () => plainExecution,
    github: () => github.runner,
    transport: async (url, init) => {
      api.calls++;
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith('/responses/input_tokens'))
        return json({ object: 'response.input_tokens', input_tokens: 1000 });
      if (url.endsWith('/responses')) {
        api.requests += 1;
        api.body = JSON.stringify(body);
        const answered = api.model ?? (typeof body.model === 'string' ? body.model : API_MODEL);
        return json(
          response(answered, [reasoning, message(api.answer)], {
            tools: body.tools as readonly unknown[],
            effort: 'high',
          }),
        );
      }
      return json({ error: { code: 'not_found' } }, 404);
    },
  };
  const records = { repository: world.repository, git: gitPath() };
  let count = 0;
  // The view of a pair under the release rules of the configuration at the tip, as the gate reads.
  const viewOf = async (base: string, head: string, provider: string): Promise<ReviewView> => {
    const config = await loadConfig({
      source: {
        kind: 'base',
        repository: world.repository,
        commit: state.tip,
        gitExecutable: gitPath(),
      },
    });
    const read = await readJobView(
      host,
      placesOf(world.home),
      { repository: world.repository, base, candidate: head, git: gitPath() },
      config,
      Date.now() + 60000,
      provider,
    );
    if ('cause' in read) throw new Error(read.cause);
    return read.view;
  };
  return {
    world,
    host,
    get tip() {
      return state.tip;
    },
    set tip(value: string) {
      state.tip = value;
    },
    get head() {
      return state.head;
    },
    set head(value: string) {
      state.head = value;
    },
    api,
    commitOn(parent, files) {
      count += 1;
      const branch = `moved-${count}`;
      git(world.repository, ['branch', '--quiet', branch, parent]);
      git(world.repository, ['checkout', '--quiet', branch]);
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(world.repository, path)), { recursive: true });
        writeFileSync(join(world.repository, path), text);
      }
      git(world.repository, ['add', '--all']);
      git(world.repository, [
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        'commit',
        '--quiet',
        '--message',
        'another delivery',
      ]);
      const commit = git(world.repository, ['rev-parse', 'HEAD']);
      git(world.repository, ['checkout', '--quiet', 'main']);
      return commit;
    },
    args(subcommand, extra = []) {
      const common = [
        'review',
        subcommand,
        '--vcs',
        'github',
        '--gh',
        join(world.root, 'gh-stand-in'),
        '--repository',
        world.repository,
        '--repository-name',
        NAME,
        '--pull-request',
        String(PULL),
        '--role',
        'code-review',
        '--git',
        gitPath(),
      ];
      if (subcommand === 'status') return [...common, ...extra];
      const round = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      return [
        ...common,
        '--authors',
        world.file(
          `authors-${round}.json`,
          JSON.stringify({
            candidate: state.head,
            entries: [{ kind: 'author', family: 'claude', model: MODEL }],
          }),
        ),
        '--prompt-file',
        world.file(`prompt-${round}.txt`, PROMPT),
        '--result',
        join(world.root, `result-${round}.json`),
        ...extra,
      ];
    },
    last: () => JSON.parse(world.lines.at(-1)!) as Record<string, any>,
    verdicts() {
      const ref = 'refs/temrax/verdicts';
      if (git(world.repository, ['for-each-ref', ref]) === '') return [];
      return git(world.repository, ['ls-tree', '--name-only', ref])
        .split('\n')
        .map((name) =>
          parseGovernanceRecord(git(world.repository, ['show', `${ref}:${name}`]), 'verdict'),
        );
    },
    async validity(record) {
      const { binding } = record;
      const view = await viewOf(binding.base, binding.head, record.profile.used.provider);
      return verdictValidity(record, {
        head: state.head,
        base: state.tip,
        view: { sha256: view.sha256, paths: releasedPaths(view) },
        baseChanges: await changedPaths(records, binding.base, state.tip),
        headChanges: await changedPaths(records, binding.head, state.head),
      });
    },
  };
}
