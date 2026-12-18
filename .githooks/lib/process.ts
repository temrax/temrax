// Child processes of the hooks. Every failure to run a tool closes the path: the caller gets a
// HookBlocked error with a reason it can print, never a silent empty result.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** A precondition failed; the hook blocks with exit code 2 and prints the reason. */
export class HookBlocked extends Error {
  override readonly name = 'HookBlocked';
}

// Validation must see the objects that are really pushed or committed, never replacement objects.
const HOOK_ENVIRONMENT: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_NO_REPLACE_OBJECTS: '1',
  NoDefaultCurrentDirectoryInExePath: '1',
};

function outside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
}

// A bare spawn searches the current folder first on Windows. The scanner also starts Git.
export function hostTools(cwd: string, search = process.env.PATH ?? '') {
  const root = realpathSync.native(cwd);
  const folders: string[] = [];
  for (const dir of search.split(path.delimiter)) {
    if (
      !path.isAbsolute(dir) ||
      (process.platform === 'win32' && path.parse(dir).root.length === 1)
    )
      continue;
    try {
      const folder = realpathSync.native(dir);
      if (outside(root, folder)) folders.push(folder);
    } catch {
      /* A missing PATH entry supplies no executable. */
    }
  }
  function executable(name: 'git' | 'gitleaks' | 'node') {
    for (const folder of folders) {
      try {
        const file = path.join(folder, process.platform === 'win32' ? name + '.exe' : name);
        if (!statSync(file).isFile() || !outside(root, realpathSync.native(file))) continue;
        accessSync(file, constants.X_OK);
        return file;
      } catch {
        /* Try the next installed location. */
      }
    }
    throw new HookBlocked(name + ' could not run (no host executable)');
  }
  return { executable, search: folders.join(path.delimiter) };
}
const LARGE_OUTPUT_BYTES = 512 * 1024 * 1024;

export interface ProcessResult {
  readonly status: number;
  readonly stdout: Buffer;
}

export function runProcess(
  command: 'git' | 'gitleaks',
  args: readonly string[],
  input?: string | Buffer,
  cwd?: string,
  gitContext?: NodeJS.ProcessEnv,
): ProcessResult {
  const tools = hostTools(
    gitContext?.GIT_WORK_TREE ?? (command === 'git' ? cwd : undefined) ?? process.cwd(),
  );
  const result = spawnSync(tools.executable(command), args, {
    input,
    cwd,
    env: { ...HOOK_ENVIRONMENT, ...gitContext, PATH: tools.search },
    maxBuffer: LARGE_OUTPUT_BYTES,
    windowsHide: true,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code ?? 'error';
    throw new HookBlocked(`${command} could not run (${code})`);
  }
  return { status: result.status ?? -1, stdout: result.stdout };
}

/** Runs git and returns its output as text; a non-zero exit blocks. */
export function gitText(args: readonly string[], cwd?: string): string {
  const result = runProcess('git', args, undefined, cwd);
  if (result.status !== 0) throw new HookBlocked(`git ${args[0]} failed (exit ${result.status})`);
  return result.stdout.toString('utf8');
}

/** Runs git and returns its raw output; a non-zero exit blocks. */
export function gitBytes(args: readonly string[], cwd?: string): Buffer {
  const result = runProcess('git', args, undefined, cwd);
  if (result.status !== 0) throw new HookBlocked(`git ${args[0]} failed (exit ${result.status})`);
  return result.stdout;
}

/** Runs git where a non-zero exit is an answer, not an error. */
export function gitSucceeds(args: readonly string[], cwd?: string): boolean {
  return runProcess('git', args, undefined, cwd).status === 0;
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The bytes as text when they are exact UTF-8, else undefined; nothing is replaced. */
export function exactText(bytes: Uint8Array): string | undefined {
  try {
    return exactUtf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Reads one Git config value exactly as stored, spaces included, only its terminator removed.
 * Undefined when the key is not set, and also when the stored bytes are not exact UTF-8: a text
 * decoded with replacements is not the stored value, so it can be equal to nothing.
 */
export function gitConfigExactValue(key: string, cwd?: string): string | undefined {
  const result = runProcess('git', ['config', '--get', '--null', key], undefined, cwd);
  if (result.status === 1) return undefined;
  if (result.status !== 0) throw new HookBlocked(`git config failed (exit ${result.status})`);
  const bytes = result.stdout;
  if (bytes.length === 0 || bytes[bytes.length - 1] !== 0) {
    throw new HookBlocked('git config answered out of its form');
  }
  return exactText(bytes.subarray(0, -1));
}

/** Reads one Git config value; undefined when the key is not set. */
export function gitConfigValue(key: string, cwd?: string): string | undefined {
  const result = runProcess('git', ['config', '--get', key], undefined, cwd);
  if (result.status === 1) return undefined;
  if (result.status !== 0) throw new HookBlocked(`git config failed (exit ${result.status})`);
  return result.stdout.toString('utf8').trim();
}
