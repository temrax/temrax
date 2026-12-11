import type { ProviderRelease } from '@temrax/schema/config';
import type { Operation } from './types.ts';
import type { SecurityRules } from './view/release-rules.ts';

/** Why the project's data release allows no send. */
export type ReleaseRefusal = 'provider_data_missing' | 'provider_data_unreleased';

/** The release of one provider for one operation, or why there is none. */
export type ReleaseAnswer =
  | { readonly released: true; readonly release: ProviderRelease }
  | { readonly released: false; readonly refusal: ReleaseRefusal };

// The security section as every configuration version holds it; only version 6 and later can name a
// release.
type SecuritySection = {
  readonly exclude: readonly string[];
  readonly secretPatterns: readonly string[];
  readonly providerData?: readonly ProviderRelease[];
};

/** The project's data release of a configuration, or null where it has none (versions 1 to 5). */
export function providerDataOf(security: SecuritySection): readonly ProviderRelease[] | null {
  return security.providerData ?? null;
}

/**
 * Whether the project's data release allows a provider to receive the requests of an operation
 * (REQ-SEC-003): without a release nothing is sent (`provider_data_missing`); a provider the release
 * does not name, or an operation it does not list for it, is `provider_data_unreleased`.
 */
export function releaseFor(
  providerData: readonly ProviderRelease[] | null,
  provider: string,
  operation: Operation,
): ReleaseAnswer {
  if (providerData === null) return { released: false, refusal: 'provider_data_missing' };
  const release = providerData.find((entry) => entry.provider === provider);
  if (release === undefined || !release.operations.includes(operation))
    return { released: false, refusal: 'provider_data_unreleased' };
  return { released: true, release };
}

/**
 * The release rules a view for this provider is built under: the global exclusions and secret
 * patterns, then, on the files they release, the provider's own exclusions and its released sides.
 * They only narrow.
 */
export function releasedSecurity(
  security: SecuritySection,
  release: ProviderRelease,
): SecurityRules {
  return {
    exclude: [...security.exclude],
    secretPatterns: [...security.secretPatterns],
    sides: [...release.sides],
    ...(release.exclude === undefined || release.exclude.length === 0
      ? {}
      : { providerExclude: [...release.exclude] }),
  };
}
