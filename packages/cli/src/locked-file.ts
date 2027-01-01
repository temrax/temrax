// Diagnostic advice when another program on Windows holds a repository file open.
// Only decides the user-facing hint after verification or Git has already stopped;
// never relaxes a refusal or leaks a host path.
import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { gitEnvironment, gitSettings } from '@temrax/verify';

const MAX_CANDIDATES = 200;
const PROBE_BUDGET_MS = 250;
const HOLDER_TIMEOUT_MS = 5_000;
const MAX_HOLDER_LENGTH = 80;
const GIT_FILES = ['index', 'HEAD', 'config', 'packed-refs', 'index.lock', 'HEAD.lock'] as const;

const RESTART_MANAGER_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
public static class TemraxRmLock {
  [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, StringBuilder strSessionKey);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, IntPtr rgApplications, uint nServices, string[] rgsServiceNames);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);
  [DllImport("rstrtmgr.dll")]
  static extern int RmEndSession(uint pSessionHandle);
  public static string Find(string path) {
    if (string.IsNullOrEmpty(path)) return "";
    uint handle;
    var key = new StringBuilder(64);
    if (RmStartSession(out handle, 0, key) != 0) return "";
    try {
      if (RmRegisterResources(handle, 1, new[] { path }, 0, IntPtr.Zero, 0, null) != 0) return "";
      uint needed = 0, count = 0, reasons = 0;
      int res = RmGetList(handle, out needed, ref count, null, ref reasons);
      if (res == 234 && needed > 0) {
        var info = new RM_PROCESS_INFO[needed];
        count = needed;
        if (RmGetList(handle, out needed, ref count, info, ref reasons) == 0 && count > 0) {
          for (int i = 0; i < count; i++) {
            var app = info[i].strAppName;
            if (!string.IsNullOrWhiteSpace(app)) return app;
            try {
              var name = Process.GetProcessById(info[i].Process.dwProcessId).ProcessName;
              if (!string.IsNullOrWhiteSpace(name)) return name;
            } catch {}
          }
        }
      }
      return "";
    } finally {
      RmEndSession(handle);
    }
  }
}
"@
[TemraxRmLock]::Find($env:TEMRAX_LOCKED_FILE)
`;

export interface LockedFileInfo {
  readonly file: string;
  readonly holder: string | null;
}

export interface LockedFileOptions {
  readonly git?: string;
  readonly candidates?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly probe?: (fullPath: string) => string | null;
  readonly findHolder?: (fullPath: string) => string | null;
}

const stripControl = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/gu, '').trim();

/** Normalizes a program name so host paths and control characters never appear in CLI output. */
export function sanitizeHolder(raw: string): string | null {
  const cleaned = stripControl(raw);
  if (!cleaned) return null;
  const slash = Math.max(cleaned.lastIndexOf('\\'), cleaned.lastIndexOf('/'));
  const base = (slash >= 0 ? cleaned.slice(slash + 1) : cleaned).trim();
  if (!base) return null;
  return base.length > MAX_HOLDER_LENGTH ? base.slice(0, MAX_HOLDER_LENGTH).trim() : base;
}

/** Normalizes a repo-relative display path, rejecting absolute or escaping paths. */
function sanitizeDisplayPath(relPath: string): string | null {
  const normalized = stripControl(relPath).replace(/\\/gu, '/').replace(/^\.\//u, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/** Formats the locked-file advice naming the file and, when known, the holding program. */
export function lockedFileMessage(file: string, holder: string | null): string {
  const cleanHolder = holder ? sanitizeHolder(holder) : null;
  const subject = JSON.stringify(file);
  return cleanHolder === null
    ? `${subject} is held by another program. Close it and run the same command again.`
    : `${subject} is held by ${cleanHolder}. Close it and run the same command again.`;
}

/** Tries to open a regular file (never following symlinks) and read one byte; returns a busy errno code if held. */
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
    return code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' ? code : null;
  }
}

/** Asks Windows Restart Manager which program holds `fullPath`, or `null` when unavailable. */
function windowsLockHolder(fullPath: string): string | null {
  try {
    const root = process.env['SystemRoot'] ?? 'C:\\Windows';
    const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const output = execFileSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', RESTART_MANAGER_SCRIPT],
      {
        encoding: 'utf8',
        timeout: HOLDER_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, TEMRAX_LOCKED_FILE: fullPath },
      },
    );
    return sanitizeHolder(output);
  } catch {
    return null;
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

/** Lists tracked files via read-only `git ls-files -z` (never runs filters or enters submodules). */
function trackedFiles(repository: string, git: string): readonly string[] {
  try {
    const output = execFileSync(git, ['-C', repository, ...gitSettings, 'ls-files', '-z'], {
      encoding: 'utf8',
      timeout: 3_000,
      windowsHide: true,
      env: gitEnvironment(),
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return output.split('\0').filter((entry) => entry.length > 0);
  } catch {
    return [];
  }
}

/** Finds a locked repository file on Windows, returning its repo-relative name and holder if known. */
export function findLockedFile(
  repository: string,
  options: LockedFileOptions = {},
): LockedFileInfo | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;

  const probe = options.probe ?? probeLockedCode;
  const findHolder = options.findHolder ?? windowsLockHolder;
  const seen = new Set<string>();
  const deadline = Date.now() + PROBE_BUDGET_MS;

  const check = (display: string, fullPath: string): LockedFileInfo | null => {
    const cleanDisplay = sanitizeDisplayPath(display);
    if (cleanDisplay === null || seen.has(fullPath)) return null;
    seen.add(fullPath);
    const code = probe(fullPath);
    if (code === null) return null;
    const rawHolder = findHolder(fullPath);
    const holder = rawHolder ? sanitizeHolder(rawHolder) : null;
    // EBUSY is always a Windows sharing violation; EACCES/EPERM counts as a lock only with a holder.
    if (code !== 'EBUSY' && holder === null) return null;
    return { file: cleanDisplay, holder };
  };

  const checkRepoPath = (relPath: string): LockedFileInfo | null => {
    const clean = sanitizeDisplayPath(relPath);
    if (clean === null || isAbsolute(clean)) return null;
    return check(clean, join(repository, ...clean.split('/')));
  };

  if (options.candidates) {
    for (const candidate of options.candidates.slice(0, MAX_CANDIDATES)) {
      const hit = checkRepoPath(candidate);
      if (hit !== null) return hit;
    }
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
    const tracked = trackedFiles(repository, options.git);
    let checked = 0;
    for (const entry of tracked) {
      if (checked >= MAX_CANDIDATES || Date.now() >= deadline) break;
      checked += 1;
      const hit = checkRepoPath(entry);
      if (hit !== null) return hit;
    }
  }

  return null;
}

/** Returns the locked-file advice sentence when a repository file is locked on Windows, else `null`. */
export function lockedFileCure(repository: string, options: LockedFileOptions = {}): string | null {
  const locked = findLockedFile(repository, options);
  return locked === null ? null : lockedFileMessage(locked.file, locked.holder);
}
