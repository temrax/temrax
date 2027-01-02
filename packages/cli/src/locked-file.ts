// Diagnostic advice when another program on Windows holds a repository file open.
// Only decides the user-facing hint after verification or Git has already stopped;
// never scans the whole repository, never relaxes a refusal, and never leaks a host path.
import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { gitEnvironment, gitSettings } from '@temrax/verify';

const GIT_FILES = ['index', 'HEAD', 'config', 'packed-refs', 'index.lock', 'HEAD.lock'] as const;
const RETRY =
  'Close the editor, the virus scan or the running program, then run the same command again.';

export interface LockedFileOptions {
  readonly git?: string;
  readonly busyFile?: string;
  readonly candidates?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly probe?: (fullPath: string) => string | null;
}

const stripControl = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/gu, '').trim();

/** Normalizes a repo-relative display path, rejecting absolute or escaping paths. */
function sanitizeDisplayPath(relPath: string): string | null {
  const normalized = stripControl(relPath).replace(/\\/gu, '/').replace(/^\.\//u, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/** Advice when the held file is known by its repo-relative path, or generic when not known cheaply. */
export function lockedFileMessage(file: string | null): string {
  return file === null
    ? `Another program holds a file in this folder. ${RETRY}`
    : `${JSON.stringify(file)} is held by another program. ${RETRY}`;
}

/** Tries to open a regular file (never following symlinks) and read one byte; returns `EBUSY` if held. */
function probeLockedCode(fullPath: string): string | null {
  const stats = lstatSync(fullPath, { throwIfNoEntry: false });
  if (!stats || !stats.isFile()) return null;
  try {
    const fd = openSync(fullPath, 'r');
    try {
      if (stats.size > 0) readSync(fd, Buffer.allocUnsafe(1), 0, 1, 0);
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'EBUSY' ? code : null;
  }
}

/** Resolves `.git` (directory or worktree `gitdir:` file) without throwing. */
function resolveGitDir(repository: string): string | null {
  const dotGit = join(repository, '.git');
  const stats = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stats) return null;
  if (stats.isDirectory()) return dotGit;
  if (!stats.isFile()) return null;
  try {
    const text = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*([^\r\n]+)\r?\n?$/u.exec(text);
    return match ? resolve(repository, match[1]!.trim()) : null;
  } catch {
    return null;
  }
}

/** Reads the symbolic ref inside `.git/HEAD` (for example `refs/heads/main`) when available. */
function activeRefRelative(gitDir: string): string | null {
  try {
    const text = readFileSync(join(gitDir, 'HEAD'), 'utf8');
    const match = /^ref:\s*(refs\/[^\r\n]+)\r?\n?$/u.exec(text);
    if (!match) return null;
    const clean = sanitizeDisplayPath(match[1]!);
    return clean && clean.startsWith('refs/') ? clean : null;
  } catch {
    return null;
  }
}

/**
 * Cheaply lists modified tracked paths via allow-listed `git diff-index --name-only -z HEAD`
 * (never scans clean files, never runs filters). Also flags a `Permission denied` stderr error.
 */
function changedOrDenied(
  repository: string,
  git: string,
): { readonly paths: readonly string[]; readonly denied: boolean } {
  try {
    const output = execFileSync(
      git,
      ['-C', repository, ...gitSettings, 'diff-index', '--name-only', '-z', 'HEAD'],
      {
        encoding: 'utf8',
        timeout: 3_000,
        windowsHide: true,
        env: gitEnvironment(),
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    return { paths: output.split('\0').filter((entry) => entry.length > 0), denied: false };
  } catch (error) {
    const stderr = String((error as { stderr?: unknown } | null)?.stderr ?? '');
    return { paths: [], denied: /permission denied|index file open failed/iu.test(stderr) };
  }
}

/**
 * Finds a locked repository file cheaply on Windows (only known candidates, `temrax.config.json`,
 * core `.git/*` files, and modified paths reported by `diff-index`), without scanning clean trees.
 */
export function lockedFileCure(repository: string, options: LockedFileOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;

  if (options.busyFile) {
    const name = sanitizeDisplayPath(relative(repository, options.busyFile));
    if (name) return lockedFileMessage(name);
  }

  const probe = options.probe ?? probeLockedCode;
  const seen = new Set<string>();

  const check = (display: string, fullPath: string): string | null => {
    const cleanDisplay = sanitizeDisplayPath(display);
    if (cleanDisplay === null || seen.has(fullPath)) return null;
    seen.add(fullPath);
    return probe(fullPath) === 'EBUSY' ? lockedFileMessage(cleanDisplay) : null;
  };

  const checkRepoPath = (relPath: string): string | null => {
    const clean = sanitizeDisplayPath(relPath);
    if (clean === null || isAbsolute(clean)) return null;
    return check(clean, join(repository, ...clean.split('/')));
  };

  for (const candidate of options.candidates ?? []) {
    const hit = checkRepoPath(candidate);
    if (hit !== null) return hit;
  }

  const configHit = checkRepoPath('temrax.config.json');
  if (configHit !== null) return configHit;

  const gitDir = resolveGitDir(repository);
  if (gitDir !== null) {
    for (const name of GIT_FILES) {
      const hit = check(`.git/${name}`, join(gitDir, name));
      if (hit !== null) return hit;
    }
    const activeRef = activeRefRelative(gitDir);
    if (activeRef !== null) {
      const hit = check(`.git/${activeRef}`, join(gitDir, ...activeRef.split('/')));
      if (hit !== null) return hit;
    }
  }

  if (options.candidates === undefined && options.git) {
    const { paths, denied } = changedOrDenied(repository, options.git);
    for (const entry of paths) {
      const hit = checkRepoPath(entry);
      if (hit !== null) return hit;
    }
    if (denied) return lockedFileMessage(null);
  }

  return null;
}
