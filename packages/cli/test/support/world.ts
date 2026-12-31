// An invented world for the CLI tests: a home folder, a temporary folder and a Git repository
// with two commits, all below one folder of the test's own. Every name, model and key is invented.
import '../../../supervisor/test/support/work-home.ts';
import '../../../supervisor/test/support/helper-store.ts';
import { createOwnedFolder } from '../../../supervisor/src/windows/folders.ts';
import { realGitBehind } from '../../../supervisor/test/support/real-git.ts';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { TestContext } from 'node:test';
import { wslExecution } from '@temrax/supervisor/execution';
import { markText, writeMark } from '../../../router/test/support/personal-host.ts';
import { personalHostPlace } from '../../src/host.ts';
import type { Host } from '../../src/host.ts';
import { createPrivateFolder } from '../../src/places.ts';
import { testExecution } from './plain-supervisor.ts';
import { plainHead } from '../../../supervisor/test/support/fixture-git.ts';

// A model of the bundled price catalog: under a job budget the router starts no API attempt for a
// model it cannot price.
export const MODEL = 'claude-haiku-5-5';
export const KEY_NAME = 'TEMRAX_EXAMPLE_ANTHROPIC_KEY';
// Shaped like no real key: a fixed prefix of invented words and digits.
export const KEY_VALUE = 'invented-key-value-4815162342-never-real';

// The project's data release of the tests (configuration version 6): every operation, both sides and
// attachments for both providers, so a job sends what it always sent; refusals have tests of their own.
export const RELEASE = ['anthropic', 'openai'].map((provider) => ({
  provider,
  operations: ['review', 'qa', 'role'],
  sides: ['base', 'candidate'],
  attachments: true,
}));

export const CONFIG = {
  schemaVersion: 6,
  router: {
    route: 'api-first',
    assignments: [{ role: 'reviewer', profiles: ['claude-review'] }],
    maxBudgetUsd: 2,
    timeoutMs: 120000,
  },
  models: [
    {
      id: 'claude-review',
      provider: 'anthropic',
      family: 'claude',
      model: MODEL,
      effort: 'high',
    },
  ],
  credentials: { names: [{ provider: 'anthropic', name: KEY_NAME }] },
  security: { providerData: RELEASE },
};

// The test's own choice of Git: on Windows the real executable behind the launcher in `cmd`,
// because each call through the launcher costs a second process. A test about the product's default
// does not call this.
export function gitPath(): string {
  if (process.platform === 'win32') return realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe');
  return '/usr/bin/git';
}

// Windows can report transient EPERM/EBUSY/ENOTEMPTY while a terminated process finishes kernel
// handle rundown on a directory it used as cwd; Node's sync rm does not retry EPERM on Windows.
const WINDOWS_REMOVE_RETRIES = 10;
const WINDOWS_REMOVE_RETRY_MS = 100;
const TRANSIENT_REMOVE_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

function pauseForRemove(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

// A checkout kept after an unconfirmed end is read-only; the test may remove it once it is done.
// Removes a test folder, also one that holds a kept read-only checkout.
export function removeAll(folder: string): void {
  if (process.platform !== 'win32')
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  chmodSync(folder, 0o700);
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : null;
      if (
        process.platform !== 'win32' ||
        attempt >= WINDOWS_REMOVE_RETRIES ||
        typeof code !== 'string' ||
        !TRANSIENT_REMOVE_CODES.has(code)
      )
        throw error;
      pauseForRemove(WINDOWS_REMOVE_RETRY_MS);
    }
  }
}

export interface World {
  readonly root: string;
  readonly home: string;
  readonly temporary: string;
  readonly repository: string;
  readonly base: string;
  readonly candidate: string;
  readonly lines: string[];
  // What commands started through `slot run` wrote, per channel.
  readonly output: { stdout: string; stderr: string };
  readonly host: Host;
  // A file below the world's own folder.
  file(name: string, content: string): string;
  // Every file below a folder, relative to it.
  listing(folder: string): string[];
}

function git(repository: string, args: string[]): string {
  const head = plainHead(repository, args);
  if (head !== null) return head;
  return execFileSync(gitPath(), ['-C', repository, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  }).trim();
}

function commitAll(repository: string, message: string): string {
  git(repository, ['add', '--all']);
  git(repository, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    // A background maintenance lock could outlive the commit and change the first listing.
    '-c',
    'maintenance.auto=false',
    'commit',
    '--quiet',
    '--message',
    message,
  ]);
  return git(repository, ['rev-parse', 'HEAD']);
}

export interface WorldOptions {
  // Null leaves the base without a configuration file.
  readonly config?: unknown;
  readonly candidateFiles?: Record<string, string>;
  // The providers the world's personal-host mark lists, or null for a host without a mark. A
  // world is marked for both providers unless a test says otherwise.
  readonly personal?: readonly string[] | null;
}

// Commands with their own repository only need the isolated host.
export function makeHost(
  t: TestContext,
  personal: WorldOptions['personal'] = ['openai', 'anthropic'],
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-cli-')));
  t.after(() => removeAll(root));
  const home = join(root, 'home');
  const temporary = join(root, 'temporary');
  // Windows keeps the personal-host mark in the local application data folder.
  const localFolder = join(root, 'local-app-data');
  mkdirSync(home);
  if (process.platform === 'win32') mkdirSync(localFolder);
  // The home of the test is private as a real user's home is: the supervisor refuses slots that
  // other users can write.
  createPrivateFolder(join(home, '.temrax'), process.platform, process.env);
  mkdirSync(temporary);
  const lines: string[] = [];
  const output = { stdout: '', stderr: '' };
  const host: Host = {
    platform: process.platform,
    environment: {
      PATH: process.env.PATH,
      ...(process.platform === 'win32'
        ? { SystemRoot: process.env.SystemRoot, ['LOCALAPPDATA']: localFolder }
        : {}),
    },
    home,
    // No test may find a client of this computer.
    programFolders: [],
    node: process.execPath,
    transport: () => {
      throw new Error('no network in tests');
    },
    write: (line) => lines.push(line),
    output: (channel, bytes) => (output[channel] += Buffer.from(bytes).toString('utf8')),
    execution: testExecution,
    wslExecution: (wsl) => wslExecution(wsl),
    wslShell: async () => ({ code: null, stdout: '' }),
  };
  if (personal !== null) writeMark(personalHostPlace(host), markText(personal));
  return { root, home, temporary, lines, output, host };
}

export function makeWorld(t: TestContext, options: WorldOptions = {}): World {
  const world = makeHost(t, options.personal);
  const { root } = world;
  const repository = join(root, 'repository');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--initial-branch', 'main']);
  if (options.config !== null)
    writeFileSync(
      join(repository, 'temrax.config.json'),
      JSON.stringify(options.config ?? CONFIG, null, 2),
    );
  writeFileSync(join(repository, 'example.ts'), 'export const example = 1;\n');
  const base = commitAll(repository, 'invented base');
  writeFileSync(join(repository, 'example.ts'), 'export const example = 2;\n');
  for (const [name, content] of Object.entries(options.candidateFiles ?? {})) {
    mkdirSync(dirname(join(repository, name)), { recursive: true });
    writeFileSync(join(repository, name), content);
  }
  const candidate = commitAll(repository, 'invented candidate');
  return {
    ...world,
    repository,
    base,
    candidate,
    file(name, content) {
      const path = join(root, name);
      writeFileSync(path, content);
      return path;
    },
    listing(folder) {
      const found: string[] = [];
      const walk = (current: string) => {
        for (const name of readdirSync(current)) {
          const path = join(current, name);
          found.push(relative(folder, path));
          if (statSync(path).isDirectory()) walk(path);
        }
      };
      walk(folder);
      return found.sort();
    },
  };
}

// A first run starts without state. Other probes compare a pre-existing private work root.
export function makeDoctorWorld(t: TestContext, start: 'fresh' | 'existing' = 'existing'): World {
  const world = makeWorld(t, start === 'fresh' ? { personal: null } : {});
  const temporary = join(world.home, '.temrax', 'state', 'tmp');
  if (start === 'existing') {
    if (process.platform === 'win32') {
      createOwnedFolder(dirname(temporary));
      createOwnedFolder(temporary);
    } else mkdirSync(temporary, { recursive: true, mode: 0o700 });
  }
  return { ...world, temporary };
}
