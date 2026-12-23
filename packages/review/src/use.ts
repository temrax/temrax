// The family rule on a recorded use (REQ-REVIEW-003, -004, -014; REQ-GATE-003): whether the profile
// a finished review ran on was eligible for its role, judged from the record against the base
// configuration with the rule the assignment uses. Pure; the gate calls it on verdict records.
// `docs/design/gate.md` is the note.
import { fromVersion5 } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { resolveRole, unknownAuthor } from './assignment.ts';
import { judgeEntries } from './eligibility.ts';
import type { DeclaredAuthor, Disclosure, ReviewedModel, SkipCause } from './types.ts';

export interface RecordedUse {
  readonly role: string;
  /** The record's declared author set. */
  readonly authors: readonly DeclaredAuthor[];
  /** The profile the review ran on, as the record names it. */
  readonly used: {
    readonly id: string;
    readonly provider: string;
    readonly family: string;
    readonly model: string;
    readonly effort: string;
  };
  /** The family and model of every first review; read by `other-model` roles only. */
  readonly firstReviews: readonly ReviewedModel[];
}

/** Why a recorded use is not eligible. */
export type IneligibleCause =
  | 'review_unconfigured'
  | 'role_without_policy'
  | 'role_unassigned'
  | 'author_missing'
  | 'author_unknown'
  | 'first_review_missing'
  | 'profile_unlisted'
  | SkipCause;

export type UseEligibility =
  | { readonly status: 'eligible'; readonly disclosure: Disclosure }
  | { readonly status: 'ineligible'; readonly cause: IneligibleCause };

const ineligible = (cause: IneligibleCause): UseEligibility => ({ status: 'ineligible', cause });

/**
 * Whether `use.used` was eligible for `use.role` under `config`, the effective configuration of the
 * base resolved without a per-run override. The used profile must be an entry of the role's list
 * with the same provider, family and model (the effort is ignored, as in the assignment); for an
 * `other-model` role it must be eligible against every first review. A use eligible only through the
 * single-family mark answers that disclosure.
 */
export function eligibleUse(use: RecordedUse, config: EffectiveConfig): UseEligibility {
  if (!fromVersion5(config)) return ineligible('review_unconfigured');
  const role = resolveRole(config, use.role);
  if ('status' in role)
    return ineligible(
      role.reason.code === 'role_without_policy' ? 'role_without_policy' : 'role_unassigned',
    );
  // In the order of the note: the role, the first reviews, then the authors, the list and the rule.
  const firstReviews: readonly (ReviewedModel | null)[] =
    role.policy === 'other-model' ? use.firstReviews : [null];
  if (firstReviews.length === 0) return ineligible('first_review_missing');
  if (!use.authors.some((author) => author.kind === 'author')) return ineligible('author_missing');
  if (use.authors.some((author) => unknownAuthor(config, author) !== null))
    return ineligible('author_unknown');
  const { used } = use;
  const { entries } = role.listFor(use.authors);
  const listed = entries.some(
    (entry) =>
      entry.id === used.id &&
      entry.provider === used.provider &&
      entry.family === used.family &&
      entry.model === used.model,
  );
  if (!listed) return ineligible('profile_unlisted');
  let disclosure: Disclosure = null;
  for (const firstReview of firstReviews) {
    const { eligible, skipped } = judgeEntries({
      entries,
      policy: role.policy,
      familyMode: config.review.familyMode,
      authors: use.authors,
      firstReview,
    });
    const entry = eligible.find((candidate) => candidate.profile.id === used.id);
    if (!entry) {
      const skip = skipped.find((candidate) => candidate.profile === used.id);
      return ineligible(skip?.cause ?? 'profile_unlisted');
    }
    disclosure = entry.disclosure ?? disclosure;
  }
  return { status: 'eligible', disclosure };
}
