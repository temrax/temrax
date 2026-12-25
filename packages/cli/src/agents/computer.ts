// What this computer has for the agents of a project: clients, the subscriptions its owner allowed
// and the names of keys. It reads no key file and keeps no value.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { environmentCredentials, inspectPersonalHost } from '@temrax/router';
import { installedProgram } from '../deliver.ts';
import { personalHostPlace } from '../host.ts';
import type { Host } from '../host.ts';
import { onPath } from '../init.ts';
import { placesOf } from '../places.ts';

/**
 * The providers Temrax has adapters for, the client of each, the family its models carry and the name
 * `--writers` takes for it.
 */
export const PROVIDERS = {
  anthropic: {
    label: 'Anthropic',
    family: 'claude',
    client: 'Claude Code',
    writer: 'claude',
    program: 'claude',
  },
  openai: { label: 'OpenAI', family: 'gpt', client: 'Codex', writer: 'codex', program: 'codex' },
  google: {
    label: 'Google',
    family: 'gemini',
    client: 'Antigravity',
    writer: 'antigravity',
    program: 'agy',
  },
} as const;
type Program = (typeof PROVIDERS)[keyof typeof PROVIDERS]['program'];

export const providerOf = (id: string) =>
  Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id as keyof typeof PROVIDERS] : null;
/** The profile that makes a writing family known. Temrax never calls it. */
export const authorId = (family: string) => `${family}-author`;
/** Such a name with a number makes an author known and does not say that the family writes. */
export const isNumberedAuthor = (id: string, family: string) =>
  id.replace(/-\d+$/u, '') === authorId(family) && id !== authorId(family);
export const labelOf = (id: string) => providerOf(id)?.label ?? id;
/** Who wrote a work, in words: the vendor, or the family when Temrax does not know its vendor. */
export const authorLabel = ({
  provider,
  family,
}: {
  readonly provider: string | null;
  readonly family: string;
}) => (provider === null ? `the family ${family}` : labelOf(provider));

export interface Computer {
  readonly clients: Readonly<Record<Program, boolean>>;
  /** The providers whose subscription may be used here; none in a CI run. */
  readonly subscriptions: readonly string[];
  readonly ci: boolean;
  /** `unknown`: not in the environment, and a key file exists, which only a job opens. */
  readonly keys: Readonly<Record<string, 'set' | 'not_set' | 'unknown'>>;
}

// Beside the search path: the places where Temrax itself starts a client from.
function isInstalled(host: Host, program: Program): boolean {
  const { home, platform } = host;
  const windows = platform === 'win32';
  const own = {
    claude: [join(home, '.local', 'bin', windows ? 'claude.exe' : 'claude')],
    codex: [],
    agy: windows ? [join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')] : [],
  }[program];
  return onPath(host, program) || installedProgram(own) !== undefined;
}

/** The facts for the key names a configuration allows. */
export function readComputer(host: Host, keyNames: readonly string[]): Computer {
  const mark = inspectPersonalHost(personalHostPlace(host));
  const environment = environmentCredentials(host.environment);
  const keyFile = lstatSync(placesOf(host.home).keyFile, { throwIfNoEntry: false });
  const stateOf = (name: string) =>
    environment.read(name)?.trim() ? 'set' : keyFile ? 'unknown' : 'not_set';
  return {
    clients: {
      claude: isInstalled(host, 'claude'),
      codex: isInstalled(host, 'codex'),
      agy: isInstalled(host, 'agy'),
    },
    subscriptions: mark.state === 'marked' ? mark.record.subscription : [],
    ci: mark.state === 'ci',
    keys: Object.fromEntries([...new Set(keyNames)].sort().map((name) => [name, stateOf(name)])),
  };
}
