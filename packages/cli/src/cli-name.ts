// Active CLI invocation for user-facing advice: `npx temrax@<version>` when started from
// npm's `_npx` cache folder, otherwise `temrax`. One helper for all advice strings.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NPX_FOLDER = /[\\/]_npx[\\/]/iu;
const DEFAULT_MODULE_PATH = fileURLToPath(import.meta.url);
let cachedDefaultVersion: string | null | undefined;

function readVersionAt(modulePath: string): string | null {
  const folder = dirname(modulePath);
  // Source runs from `<pkg>/src/cli-name.ts` (`../package.json`); packed releases run from
  // `<pkg>/dist/src/cli-name.js` (`../../package.json`), where `dist/package.json` is absent.
  for (const candidate of [
    join(folder, '..', 'package.json'),
    join(folder, '..', '..', 'package.json'),
  ]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { readonly version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.length > 0) return parsed.version;
    } catch {
      // Try next candidate manifest location.
    }
  }
  return null;
}

function readPackageVersion(modulePath: string): string | null {
  if (modulePath !== DEFAULT_MODULE_PATH) return readVersionAt(modulePath);
  if (cachedDefaultVersion === undefined) cachedDefaultVersion = readVersionAt(modulePath);
  return cachedDefaultVersion;
}

/**
 * Returns the command prefix matching how Temrax was started: `npx temrax@<version>` when running
 * from npm's `_npx` cache folder, or `temrax` otherwise.
 */
export function temraxInvocation(
  modulePath = DEFAULT_MODULE_PATH,
  argv1 = process.argv[1],
  version?: string,
): string {
  const fromNpx =
    NPX_FOLDER.test(modulePath) || (typeof argv1 === 'string' && NPX_FOLDER.test(argv1));
  if (!fromNpx) return 'temrax';
  const resolved = version ?? readPackageVersion(modulePath);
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
