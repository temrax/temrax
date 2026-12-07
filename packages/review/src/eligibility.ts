// The family rule of a role as mechanics (REQ-REVIEW-003, -004, -014; claim 6). Strings compare
// exactly; the effort is ignored, so one model at another effort is the same model.
import type { FamilyMode, FamilyPolicy } from '@temrax/core/config';
import type { ModelProfile } from '@temrax/router';
import type {
  DeclaredAuthor,
  EligibleProfile,
  ReviewedModel,
  SkipCause,
  SkippedProfile,
} from './types.ts';

export interface EligibilityInput {
  readonly entries: readonly ModelProfile[];
  readonly policy: FamilyPolicy;
  readonly familyMode: FamilyMode;
  readonly authors: readonly DeclaredAuthor[];
  /** Required for `other-model`; ignored otherwise. */
  readonly firstReview: ReviewedModel | null;
}

export interface Eligibility {
  /** In the order the review should try them. */
  readonly eligible: readonly EligibleProfile[];
  readonly skipped: readonly SkippedProfile[];
}

type Verdict = EligibleProfile | SkippedProfile;
const isSkipped = (verdict: Verdict): verdict is SkippedProfile => 'cause' in verdict;
const isEligible = (verdict: Verdict): verdict is EligibleProfile => !isSkipped(verdict);
const pass = (profile: ModelProfile): EligibleProfile => ({ profile, disclosure: null });
const skip = (profile: ModelProfile, cause: SkipCause): SkippedProfile => ({
  profile: profile.id,
  cause,
});

interface AuthorSets {
  readonly families: ReadonlySet<string>;
  readonly models: ReadonlySet<string>;
}

// `other-family`: a family other than every author's; in the explicit single-family mode also a
// model of the one family all authors share that is none of their models, marked.
function otherFamily(profile: ModelProfile, authors: AuthorSets, mode: FamilyMode): Verdict {
  if (!authors.families.has(profile.family)) return pass(profile);
  if (mode !== 'single-family' || authors.families.size !== 1)
    return skip(profile, 'family_shared');
  if (authors.models.has(profile.model)) return skip(profile, 'model_shared');
  return { profile, disclosure: 'same-family-review' };
}

// `other-model`: any family, but not the first review's model while the list has another one.
function otherModel(
  profile: ModelProfile,
  entries: readonly ModelProfile[],
  first: ReviewedModel,
): Verdict {
  const listHasAnother = entries.some((entry) => entry.model !== first.model);
  return listHasAnother && profile.model === first.model
    ? skip(profile, 'first_review_model')
    : pass(profile);
}

function judge(profile: ModelProfile, input: EligibilityInput, authors: AuthorSets): Verdict {
  switch (input.policy) {
    case 'other-family':
      return otherFamily(profile, authors, input.familyMode);
    case 'other-model':
      return otherModel(profile, input.entries, input.firstReview!);
    case 'any':
      return pass(profile);
  }
}

/**
 * Each role-list entry, eligible or skipped with its cause. The eligible entries keep the list's
 * order, except that a marked single-family entry ranks after every unmarked one: the weaker
 * review takes effect only when no cross-family entry is usable.
 */
export function judgeEntries(input: EligibilityInput): Eligibility {
  const authors: AuthorSets = {
    families: new Set(input.authors.map((author) => author.family)),
    models: new Set(input.authors.map((author) => author.model)),
  };
  const verdicts = input.entries.map((profile) => judge(profile, input, authors));
  const eligible = verdicts.filter(isEligible);
  return {
    eligible: [
      ...eligible.filter((entry) => entry.disclosure === null),
      ...eligible.filter((entry) => entry.disclosure !== null),
    ],
    skipped: verdicts.filter(isSkipped),
  };
}
