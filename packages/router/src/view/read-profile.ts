import { isAbsolute, posix, win32 } from 'node:path';

// The neutral read tools of `security.readProfile.allowedTools`. Every client's tools and every
// API read function come from this one list.
export const READ_TOOLS = ['read', 'list', 'search'] as const;
export type ReadTool = (typeof READ_TOOLS)[number];

export const API_FUNCTIONS: Readonly<Record<ReadTool, readonly string[]>> = {
  read: ['read_file', 'read_diff'],
  list: ['list_files'],
  search: ['search_code'],
};
const CLAUDE_TOOLS: Readonly<Record<ReadTool, string>> = {
  read: 'Read',
  list: 'Glob',
  search: 'Grep',
};

// Names no reviewer reads at any depth, whatever the profile says (the fixed view exclusions).
const FIXED_DENY_NAMES = ['.env*', '*.pem', '*.key', 'id_*'];

export interface ReadProfiles {
  readonly tools: readonly ReadTool[];
  // The API read functions the profile allows.
  readonly functions: readonly string[];
  // Host paths no CLI reviewer may read: the configured deny paths and the caller's host paths.
  readonly denyPaths: readonly string[];
  readonly claude: {
    readonly tools: readonly string[];
    // The deny rules; the checkout's allow rule is added per attempt (`claudeRules`).
    readonly deny: readonly string[];
  };
  // An allow-list for the Codex CLI's commands: the checkout and the client's own runtime paths
  // (its `:minimal`) are readable, nothing else; `deny` (host paths) and `denyNames` (names at any
  // depth of the checkout) are refused in addition. Null when the Codex CLI cannot enforce the
  // profile: its shell reads, lists and searches alike, so it runs only when all three tools are
  // allowed.
  readonly codex: {
    readonly deny: readonly string[];
    readonly denyNames: readonly string[];
  } | null;
}

export interface ReadProfileInput {
  readonly denyPaths: readonly string[];
  readonly allowedTools: readonly string[];
}

export class ProfileRefusal extends Error {
  constructor(reason: string) {
    super(`read profile: ${reason}`);
    this.name = 'ProfileRefusal';
  }
}

// A deny path must be an absolute host path without glob, rule or traversal characters, so it
// means the same thing in a Claude rule and in a Codex filesystem rule.
function checkedPath(path: unknown): string {
  if (
    typeof path !== 'string' ||
    !(posix.isAbsolute(path) || win32.isAbsolute(path)) ||
    /[\u0000-\u001f*?[\]{}()!]/u.test(path) ||
    path.split(/[\\/]/u).some((segment) => segment === '..' || segment === '.')
  )
    throw new ProfileRefusal('a deny path must be an absolute path without patterns');
  return path.replace(/[\\/]+$/u, '') || path;
}

// The form of an absolute path in a Claude permission rule: `//` and forward slashes, a Windows
// drive as its lower-case letter.
export function claudePath(path: string): string {
  const drive = /^([A-Za-z]):[\\/]/u.exec(path);
  const rest = (drive ? path.slice(3) : path.replace(/^\/+/u, '')).replace(/\\/gu, '/');
  return `//${drive ? `${drive[1]!.toLowerCase()}/` : ''}${rest}`.replace(/\/+$/u, '');
}

// Generates every client's read profile from the one configured list and the host paths the
// caller names (for example the live repository and the key files).
export function readProfiles(profile: ReadProfileInput, hostDeny: readonly string[]): ReadProfiles {
  const listed = profile.allowedTools;
  if (
    !Array.isArray(listed) ||
    listed.some((tool) => !(READ_TOOLS as readonly string[]).includes(tool))
  )
    throw new ProfileRefusal('an allowed tool is not one of read, list, search');
  const tools = READ_TOOLS.filter((tool) => listed.length === 0 || listed.includes(tool));
  const denyPaths = [...new Set([...profile.denyPaths, ...hostDeny].map(checkedPath))];
  const deny = [
    ...['.git', '.git/**', ...FIXED_DENY_NAMES].map((name) => `Read(**/${name})`),
    ...denyPaths.flatMap((path) => [`Read(${claudePath(path)})`, `Read(${claudePath(path)}/**)`]),
  ];
  return {
    tools,
    functions: tools.flatMap((tool) => API_FUNCTIONS[tool]),
    denyPaths,
    claude: { tools: tools.map((tool) => CLAUDE_TOOLS[tool]), deny },
    codex:
      tools.length === READ_TOOLS.length
        ? { deny: denyPaths, denyNames: ['.git', ...FIXED_DENY_NAMES] }
        : null,
  };
}

// The Claude permission rules of one attempt: reads are allowed in the checkout only, everything
// else is refused by the permission mode.
export function claudeRules(
  profiles: ReadProfiles,
  checkout: string,
): { allow: string[]; deny: string[] } {
  if (!isAbsolute(checkout)) throw new ProfileRefusal('the checkout must be an absolute path');
  return { allow: [`Read(${claudePath(checkout)}/**)`], deny: [...profiles.claude.deny] };
}
