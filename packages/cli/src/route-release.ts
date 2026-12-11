import type { EffectiveConfig } from '@temrax/core/config';
import { providerDataOf } from '@temrax/router';
import { checkConfiguredSecrets, compileSecretPatterns } from '@temrax/schema/config';
import type { JobConfig } from './job-run.ts';

// Both inputs have passed their versioned readers. Take the installation settings by name so
// its release cannot survive a missing base release, even on an older configuration.
export function routeJobConfig(
  installation: EffectiveConfig,
  base: EffectiveConfig | null,
): JobConfig {
  const { router, models, credentials } = installation;
  const { exclude, secretPatterns, readProfile } = installation.security;
  const providerData = base === null ? null : providerDataOf(base.security);
  // The base reader checked its own patterns. The job also uses the installation's patterns.
  if (providerData !== null)
    checkConfiguredSecrets({ security: { providerData } }, compileSecretPatterns(secretPatterns));
  const security = {
    exclude,
    secretPatterns,
    readProfile,
    ...(providerData === null ? {} : { providerData }),
  };
  return { router, models, credentials, security };
}
