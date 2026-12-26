// The launch contract of the CLI providers. The router itself starts no process: a launcher
// (WSL or native, bound to the supervisor) runs exactly the command it is given.
import { temporaryFolder } from '../view/checkout.ts';

export interface ProcessCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly input: string;
  readonly sensitiveValues?: readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
}

export interface ProcessOutcome {
  readonly confirmedEnd?: boolean;
  // False when the executable could not be started at all.
  readonly started: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly aborted: boolean;
  readonly expired: boolean;
}

export type ProcessLauncher = (command: ProcessCommand) => Promise<ProcessOutcome>;

// Variables that select a provider account, key or endpoint. No CLI child inherits them; a child
// under API billing gets its one key set explicitly.
const ACCOUNT_VARIABLE =
  /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS|PROFILE)|CLAUDE_CODE_(OAUTH_TOKEN|USE_BEDROCK|USE_VERTEX|USE_FOUNDRY|USE_AWS)|OPENAI_(API_KEY|BASE_URL|ORG_ID|ORGANIZATION|PROJECT)|CODEX_API_KEY|AZURE_OPENAI_API_KEY|TEMRAX_[A-Z0-9_]*)$/iu;

// A copy of the launcher's base environment without account, key and endpoint variables, and
// without the variables `drop` names.
export function childEnvironment(
  base: Readonly<Record<string, string | undefined>>,
  drop: (name: string) => boolean = () => false,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base))
    if (typeof value === 'string' && !ACCOUNT_VARIABLE.test(name) && !drop(name)) env[name] = value;
  return env;
}

/** The variables that name a folder for temporary files, in any letters. */
export const namesTemporary = (name: string): boolean => /^(?:TEMP|TMP|TMPDIR)$/iu.test(name);

// The environment of a client that reviews: with the empty folder of this attempt for temporary files
// in place of the user's own, which a client may open to its model.
export function reviewEnvironment(
  base: Readonly<Record<string, string | undefined>>,
  checkout: string,
  drop: (name: string) => boolean = () => false,
): Record<string, string> {
  const folder = temporaryFolder(checkout);
  const own = childEnvironment(base, (name) => namesTemporary(name) || drop(name));
  return { ...own, TEMP: folder, TMP: folder, TMPDIR: folder };
}

// The lines of a JSON-lines stream; null when a non-empty line is not JSON.
export function jsonLines(text: string): Record<string, unknown>[] | null {
  const events: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      events.push(value as Record<string, unknown>);
    } catch {
      return null;
    }
  }
  return events;
}

export const field = (value: unknown, name: string): unknown =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined;

export const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
