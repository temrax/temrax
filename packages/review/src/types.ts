import type { FamilyMode, FamilyPolicy } from '@temrax/core/config';
import type { ModelProfile, ReviewView, Switch } from '@temrax/router';
import type { DeclaredAuthor } from '@temrax/schema/governance';

export type { DeclaredAuthor };

/** The declared author set of one candidate (REQ-REVIEW-002); that it is true is a text rule. */
export interface AuthorDeclaration {
  readonly candidate: string;
  readonly entries: readonly DeclaredAuthor[];
}

/** The family and model of the profile a first review ran on. */
export interface ReviewedModel {
  readonly family: string;
  readonly model: string;
}

export interface AssignmentInput {
  readonly role: string;
  readonly base: string;
  readonly candidate: string;
  /** SHA-256 of the retained original diff. */
  readonly diff: string;
  /** The router's view of `base` and `candidate`. */
  readonly view: ReviewView;
  /** The view items the review requires; absent, the view's changed items. */
  readonly scope?: readonly string[];
  readonly authors: AuthorDeclaration;
  /** Read by `other-model` roles only; absent means none. */
  readonly firstReview?: ReviewedModel | null;
}

/** The mark of an entry eligible only through the explicit single-family mode (REQ-REVIEW-014). */
export type Disclosure = 'same-family-review' | null;

export interface EligibleProfile {
  readonly profile: ModelProfile;
  readonly disclosure: Disclosure;
}

/** Why a role-list entry is not eligible. */
export type SkipCause = 'family_shared' | 'model_shared' | 'first_review_model';

export interface SkippedProfile {
  readonly profile: string;
  readonly cause: SkipCause;
}

export type BlockCode =
  | 'review_unconfigured'
  | 'role_without_policy'
  | 'role_unassigned'
  | 'invalid_input'
  | 'view_unbound'
  | 'view_mismatch'
  | 'view_widened'
  | 'authors_unbound'
  | 'author_missing'
  | 'author_unknown'
  | 'first_review_missing'
  | 'no_eligible_profile'
  | 'switch_chain_invalid'
  | 'requested_ineligible'
  | 'fallback_ineligible';

/** A refusal with its structured reason (REQ-CORE-012). */
export interface Blocked {
  readonly status: 'blocked';
  readonly reason: { readonly code: BlockCode; readonly detail: Readonly<Record<string, unknown>> };
}

export interface Assigned {
  readonly status: 'assigned';
  readonly role: string;
  readonly policy: FamilyPolicy;
  readonly familyMode: FamilyMode;
  /** In the order the review should try them. */
  readonly eligible: readonly EligibleProfile[];
  /** Sorted by kind, family and model; no duplicates. */
  readonly authors: readonly DeclaredAuthor[];
  /** The router's view hash and the sorted paths of its released files on either side. */
  readonly view: { readonly sha256: string; readonly paths: readonly string[] };
  readonly required: readonly string[];
  readonly base: string;
  readonly candidate: string;
  readonly diff: string;
}

export type Assignment = Assigned | Blocked;

/** The router's switch chain of one job: the profile it asked for and every switch after it. */
export interface SwitchChain {
  readonly requested: string;
  readonly switches: readonly Switch[];
}

export interface UsedReviewer {
  readonly status: 'eligible';
  readonly used: {
    readonly id: string;
    readonly provider: string;
    readonly family: string;
    readonly model: string;
    readonly effort: string;
  };
  readonly disclosure: Disclosure;
}

export type UsedProfile = UsedReviewer | Blocked;

export function blocked(code: BlockCode, detail: Readonly<Record<string, unknown>> = {}): Blocked {
  return { status: 'blocked', reason: { code, detail } };
}
