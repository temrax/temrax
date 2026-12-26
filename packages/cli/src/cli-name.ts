// Active CLI invocation for user-facing advice: `npx temrax@<version>` when started from
// npm's `_npx` cache folder, otherwise `temrax`. One helper for all advice strings.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NPX_FOLDER = /[\\/]_npx[\\/]/iu;
const manifestUrl = new URL('../package.json', import.meta.url);
let cachedVersion: string | null | undefined;

function readPackageVersion(): string | null {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const parsed = JSON.parse(readFileSync(manifestUrl, 'utf8')) as { readonly version?: unknown };
    cachedVersion =
      typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : null;
  } catch {
    cachedVersion = null;
  }
  return cachedVersion;
}

/**
 * Returns the command prefix matching how Temrax was started: `npx temrax@<version>` when running
 * from npm's `_npx` cache folder, or `temrax` otherwise.
 */
export function temraxInvocation(
  modulePath = fileURLToPath(import.meta.url),
  argv1 = process.argv[1],
  version?: string,
): string {
  const fromNpx =
    NPX_FOLDER.test(modulePath) || (typeof argv1 === 'string' && NPX_FOLDER.test(argv1));
  if (!fromNpx) return 'temrax';
  const resolved = version ?? readPackageVersion();
  return resolved ? `npx temrax@${resolved}` : 'npx temrax';
}

/** Formats a Temrax subcommand with the active invocation prefix (e.g. `npx temrax@1.1.0 init`). */
export function temraxCommand(
  subcommand: string,
  modulePath?: string,
  argv1?: string,
  version?: string,
): string {
  return `${temraxInvocation(modulePath, argv1, version)} ${subcommand}`;
}
