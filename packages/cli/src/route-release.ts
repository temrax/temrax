import { workSettings, type EffectiveConfig, type ReadConfinement } from '@temrax/core/config';
import { providerDataOf } from '@temrax/router';
import type { ModelProfile } from '@temrax/router';
import { checkConfiguredSecrets, compileSecretPatterns } from '@temrax/schema/config';
import type { JobConfig } from './job-run.ts';
import { CliRefusal } from './outcome.ts';

// Check each trusted source before reducing it to job settings, which omit work roles.
export function requireReadRole(config: EffectiveConfig, role: string): void {
  if (workSettings(config).roles.includes(role))
    throw new CliRefusal('role_unassigned', 'this role is reserved for work');
}

// One call stays with one provider: the first profile runs, and the next one of its provider is
// its fallback. A list with further providers is a choice for other calls.
export function defaultProfiles(listed: readonly ModelProfile[]): ModelProfile[] {
  const [first, ...rest] = listed;
  if (first === undefined) return [];
  const fallback = rest.find((profile) => profile.provider === first.provider);
  return fallback === undefined ? [first] : [first, fallback];
}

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

// The base authorizes wider reads. An installation can still choose a stricter setting.
export function readConfinement(
  base: EffectiveConfig | null,
  installation: EffectiveConfig | null,
  requested: ReadConfinement | null,
): ReadConfinement {
  const effective = requested ?? (installation ?? base)?.router.readConfinement ?? 'strict';
  if (effective === 'non-strict' && base?.router.readConfinement !== 'non-strict')
    throw new CliRefusal(
      'config_refused',
      'Non-strict reading needs permission in the base configuration.',
    );
  return effective;
}
