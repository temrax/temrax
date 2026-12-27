import { readFileSync, statSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { EffectiveConfig } from '@temrax/schema/config';
import { RouterRefusal } from './refusal.ts';
import type { ModelProfile } from './types.ts';

// The form of a key name in the configuration; the value never is configuration.
export const CREDENTIAL_NAME = /^TEMRAX_[A-Z][A-Z0-9_]{0,119}$/u;

// Where key values come from. `read` returns the value for a configured name, or undefined.
export interface CredentialSource {
  read(name: string): string | undefined;
}

function checkName(name: string): void {
  if (typeof name !== 'string' || !CREDENTIAL_NAME.test(name))
    throw new RouterRefusal('invalid_request', 'a key name must have the TEMRAX_ form');
}

// Reads a key from exactly the named variable of the given environment.
export function environmentCredentials(
  environment: Readonly<Record<string, string | undefined>>,
): CredentialSource {
  return {
    read(name) {
      checkName(name);
      return Object.hasOwn(environment, name) ? environment[name] : undefined;
    },
  };
}

// Reads keys from the first of the given files that exists, in dotenv form. The file is opened
// only when a key is read, and it may hold nothing but key names. Several projects share it: a name
// that this configuration does not know is passed over, and its value is not kept.
export function keyFileCredentials(
  files: readonly string[],
  names: readonly string[],
): CredentialSource {
  for (const name of names) checkName(name);
  let values: Record<string, string | undefined> | undefined;
  const load = () => {
    if (values) return values;
    const file = files.find((candidate) => {
      try {
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
    let loaded: Record<string, string | undefined> = {};
    if (file !== undefined) {
      try {
        loaded = parseEnv(readFileSync(file, 'utf8'));
      } catch {
        throw new RouterRefusal('key_file_refused', `the key file ${file} is not readable`);
      }
      if (Object.keys(loaded).some((name) => !CREDENTIAL_NAME.test(name)))
        throw new RouterRefusal(
          'key_file_refused',
          `only key names in the TEMRAX_ form are allowed in ${file}`,
        );
    }
    values = Object.fromEntries(Object.entries(loaded).filter(([name]) => names.includes(name)));
    return values;
  };
  return {
    read(name) {
      checkName(name);
      if (!names.includes(name)) return undefined;
      const loaded = load();
      return Object.hasOwn(loaded, name) ? loaded[name] : undefined;
    },
  };
}

// The usual key name of each known vendor across every project that shares the key file.
const USUAL_VENDOR_KEYS: Readonly<Record<string, string>> = {
  anthropic: 'TEMRAX_ANTHROPIC_API_KEY',
  openai: 'TEMRAX_OPENAI_API_KEY',
  google: 'TEMRAX_GOOGLE_API_KEY',
};

// The key name for a profile: its own `credentialName`, else the provider's configured name.
export function credentialName(
  config: Pick<EffectiveConfig, 'credentials'>,
  profile: ModelProfile,
): string | null {
  if (profile.credentialName !== undefined) return profile.credentialName;
  return (
    config.credentials.names.find((entry) => entry.provider === profile.provider)?.name ?? null
  );
}

/**
 * Ensures a key name belongs to `profile.provider` alone before a job reads it: never the usual
 * key name of another known vendor, and never shared with another provider in the configuration.
 */
export function assertCredentialOwnership(
  config: Pick<EffectiveConfig, 'credentials'> & Partial<Pick<EffectiveConfig, 'models'>>,
  profile: Pick<ModelProfile, 'id' | 'provider'>,
  name: string,
): void {
  for (const [vendor, usual] of Object.entries(USUAL_VENDOR_KEYS))
    if (vendor !== profile.provider && usual === name)
      throw new RouterRefusal(
        'key_name_shared',
        `profile ${profile.id} of provider ${profile.provider} names ${name}, which belongs to ${vendor}; nothing was called`,
      );
  const otherCredential = config.credentials.names.find(
    (entry) => entry.provider !== profile.provider && entry.name === name,
  );
  if (otherCredential !== undefined)
    throw new RouterRefusal(
      'key_name_shared',
      `key name ${name} is shared between ${profile.provider} and ${otherCredential.provider}; nothing was called`,
    );
  const otherModel = (config.models ?? []).find(
    (entry) => entry.provider !== profile.provider && entry.credentialName === name,
  );
  if (otherModel !== undefined)
    throw new RouterRefusal(
      'key_name_shared',
      `key name ${name} is shared between ${profile.provider} and ${otherModel.provider}; nothing was called`,
    );
}
