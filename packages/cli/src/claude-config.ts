// Resolves Claude Code's `projects` session folder, honoring `CLAUDE_CONFIG_DIR` when set to a
// valid absolute path and falling back to `<home>/.claude/projects` otherwise.
import { join, posix, win32 } from 'node:path';
import type { Host } from './host.ts';

type ClaudeHost = Pick<Host, 'home' | 'platform' | 'environment'>;

/** Returns the validated `CLAUDE_CONFIG_DIR` root when set to a usable absolute path, else `null`. */
export function claudeConfigDir(host: Pick<Host, 'platform' | 'environment'>): string | null {
  const raw = host.environment.CLAUDE_CONFIG_DIR?.trim();
  if (!raw || /[\u0000\r\n]/u.test(raw)) return null;
  const path = host.platform === 'win32' ? win32 : posix;
  if (!path.isAbsolute(raw)) return null;
  if (host.platform === 'win32' && path.parse(raw).root.length < 2) return null;
  return raw;
}

/** Default Claude Code `projects` folder: `<CLAUDE_CONFIG_DIR>/projects` or `<home>/.claude/projects`. */
export function claudeProjectsDir(host: ClaudeHost): string {
  const configured = claudeConfigDir(host);
  return configured === null
    ? join(host.home, '.claude', 'projects')
    : join(configured, 'projects');
}
