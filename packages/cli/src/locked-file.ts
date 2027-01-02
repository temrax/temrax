// Diagnostic advice when another program on Windows holds a repository file open.
// Only decides the user-facing hint after verification or Git has already stopped;
// never scans the whole repository, never relaxes a refusal, and never leaks a host path.
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileState } from './worktree-setup.ts';

const GIT_FILES = ['index', 'HEAD', 'config', 'packed-refs', 'index.lock', 'HEAD.lock'] as const;
const RETRY =
  'Close the editor, the virus scan or the running program, then run the same command again.';

export interface LockedFileOptions {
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
  try {
    const fd = openSync(fullPath, 'r');
    try {
      readSync(fd, Buffer.allocUnsafe(1), 0, 1, 0);
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'EBUSY' ? code : null;
  }
}

/** Reads the symbolic ref inside `.git/HEAD` (for example `refs/heads/main`) when available. */
function activeRefRelative(repository: string): string | null {
  try {
    const head = join('.git', 'HEAD');
    if (fileState(repository, head) !== 'file') return null;
    const text = readFileSync(join(repository, head), 'utf8');
    const match = /^ref:\s*(refs\/[^\r\n]+)\r?\n?$/u.exec(text);
    if (!match) return null;
    const clean = sanitizeDisplayPath(match[1]!);
    return clean && clean.startsWith('refs/') ? clean : null;
  } catch {
    return null;
  }
}

/** Check only the reported paths and a few known files inside the checkout. */
export function lockedFileCure(repository: string, options: LockedFileOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;

  if (options.busyFile) {
    const name = sanitizeDisplayPath(relative(repository, options.busyFile));
    if (name) return lockedFileMessage(name);
  }

  const probe = options.probe ?? probeLockedCode;
  const seen = new Set<string>();

  const check = (candidate: string): string | null => {
    const clean = sanitizeDisplayPath(candidate);
    if (clean === null || clean.includes(':') || seen.has(clean)) return null;
    seen.add(clean);
    const path = join(...clean.split('/'));
    try {
      if (fileState(repository, path) !== 'file') return null;
      return probe(join(repository, path)) === 'EBUSY' ? lockedFileMessage(clean) : null;
    } catch {
      // A missing or inaccessible path is no evidence of a lock.
      return null;
    }
  };

  for (const candidate of options.candidates ?? []) {
    const hit = check(candidate);
    if (hit !== null) return hit;
  }
  const configHit = check('temrax.config.json');
  if (configHit !== null) return configHit;

  // In a linked worktree .git is a file. Do not follow it to another checkout.
  for (const name of GIT_FILES) {
    const hit = check('.git/' + name);
    if (hit !== null) return hit;
  }
  const ref = activeRefRelative(repository);
  return ref === null ? null : check('.git/' + ref);
}
