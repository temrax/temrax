// Throwaway Git repositories for the hook and bootstrap tests. Everything lives below one temporary
// folder per sandbox; the user's global and system Git configuration is never read.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const HOOKS_FOLDER = path.resolve(import.meta.dirname, '..');
const TEST_AUTHOR_ADDRESS = '1+temrax-test@users.noreply.github.com';

export interface Sandbox {
  readonly root: string;
  readonly repository: string;
  readonly env: NodeJS.ProcessEnv;
  git(args: readonly string[], options?: GitOptions): SpawnSyncReturns<string>;
  write(relativePath: string, content: string): void;
  dispose(): void;
}

export interface GitOptions {
  readonly cwd?: string;
  readonly input?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export function createSandbox(): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), 'temrax-test-'));
  const repository = path.join(root, 'repository');
  mkdirSync(repository);
  const globalConfig = path.join(root, 'global.gitconfig');
  writeFileSync(globalConfig, '');
  const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'));
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(inherited),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (args: readonly string[], options: GitOptions = {}): SpawnSyncReturns<string> =>
    spawnSync('git', args, {
      cwd: options.cwd ?? repository,
      env: options.env ?? env,
      input: options.input,
      encoding: 'utf8',
      windowsHide: true,
    });
  const run = (args: readonly string[]): void => {
    const result = git(args);
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  };
  run(['init', '-q', '-b', 'main']);
  run(['config', 'user.name', 'temrax-test']);
  run(['config', 'user.email', TEST_AUTHOR_ADDRESS]);
  run(['config', 'core.autocrlf', 'false']);
  return {
    root,
    repository,
    env,
    git,
    write(relativePath, content) {
      const file = path.join(repository, relativePath);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Folders of PATH without any that holds a gitleaks executable. */
export function pathWithoutGitleaks(): string {
  const names = process.platform === 'win32' ? ['gitleaks.exe', 'gitleaks'] : ['gitleaks'];
  return (process.env['PATH'] ?? '')
    .split(path.delimiter)
    .filter((folder) => !names.some((name) => existsSync(path.join(folder, name))))
    .join(path.delimiter);
}

// Fixtures are built at run time, so no identifier, token or address appears in the sources.

export function fakeRequirementId(): string {
  return ['REQ', 'ABC', '123'].join('-');
}

export function fakeTicketId(): string {
  return ['ABC', '123'].join('-');
}

export function fakeSessionId(): string {
  return randomUUID();
}

export function fakeGithubToken(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const body = [...randomBytes(36)].map((byte) => alphabet[byte % alphabet.length]).join('');
  return ['ghp', body].join('_');
}

export function hashAlgorithmName(): string {
  return ['SHA', '256'].join('-');
}

/** A made-up private word and a private list in the host format that blocks it. */
export const PRIVATE_WORD = 'quillfeather';

export function writePrivateList(folder: string): string {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'private.txt');
  writeFileSync(file, `# test private list\nZ3 i ${PRIVATE_WORD}\n`);
  return file;
}
