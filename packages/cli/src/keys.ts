import type { EffectiveConfig } from '@temrax/core/config';
import { environmentCredentials, keyFileCredentials } from '@temrax/router';
import type { CredentialSource } from '@temrax/router';

// The key names the configuration allows: each provider's name and each profile's own name.
export function configuredKeyNames(
  config: Pick<EffectiveConfig, 'credentials' | 'models'>,
): string[] {
  const names = new Set<string>(config.credentials.names.map((entry) => entry.name));
  for (const model of config.models)
    if (model.credentialName !== undefined) names.add(model.credentialName);
  return [...names].sort();
}

/** The name of a vendor's key where the project has not chosen one. */
export const usualKeyName = (provider: string) => `TEMRAX_${provider.toUpperCase()}_API_KEY`;

// The key source of the CLI: exactly the configured variable of the environment, else the same
// name in the CLI's one key file. No other variable, file or name is read; the file is opened only
// when a key is needed. A key name of another project in it is passed over.
export function cliCredentials(input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly keyFile: string;
  readonly names: readonly string[];
}): CredentialSource {
  const fromEnvironment = environmentCredentials(input.environment);
  const fromFile = keyFileCredentials([input.keyFile], input.names);
  return {
    read(name) {
      if (!input.names.includes(name)) return undefined;
      const value = fromEnvironment.read(name);
      return value !== undefined && value !== '' ? value : fromFile.read(name);
    },
  };
}
