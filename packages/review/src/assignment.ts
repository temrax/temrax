// Who may review what, decided before any review job runs (REQ-REVIEW-001 to -004, -014). The
// checks run in a fixed order and the first that fails decides; each failure is a refusal with a
// structured reason (REQ-CORE-012), never a throw. `docs/design/review-assignment.md` is the note.
import { fromVersion5, writtenByEntries } from '@temrax/core/config';
import type { EffectiveConfig, EffectiveConfigFromV5, FamilyPolicy } from '@temrax/core/config';
import { changedItems, isIntactView, viewItems } from '@temrax/router';
import type { ModelProfile, ReviewView } from '@temrax/router';
import { judgeEntries } from './eligibility.ts';
import { checkInput, readInput } from './input.ts';
import type { CheckedInput } from './input.ts';
import { blocked } from './types.ts';
import type { Assigned, Assignment, AssignmentInput, Blocked, DeclaredAuthor } from './types.ts';

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The remedy an unknown author's detail names. */
const UNKNOWN_AUTHOR_REMEDY =
  'add a model profile of that family to models, or correct the declared family';

export interface Role {
  readonly role: string;
  readonly policy: FamilyPolicy;
  /** Who may review the work of these authors, before the family rule. */
  readonly listFor: (authors: readonly DeclaredAuthor[]) => ReviewerList;
}

export interface ReviewerList {
  /** In the order to try them. */
  readonly entries: readonly ModelProfile[];
  /** The entry of `review.writtenBy` that chose: one for a model or a family, or none. */
  readonly chosenBy: 'model' | 'family' | null;
}

/** The general list of a role, or `null`, and its lists for the work of single authors. */
function listsOf(config: EffectiveConfig, role: unknown) {
  const isOwn = (entry: { readonly role: string }) => entry.role === role;
  return {
    general: config.router.assignments.find(isOwn)?.profiles ?? null,
    writtenBy: writtenByEntries(config).filter(isOwn),
  };
}

/** Every profile that a list of the role names, whoever wrote the work. */
export function listedProfiles(config: EffectiveConfig, role: string): readonly string[] {
  const { general, writtenBy } = listsOf(config, role);
  return [...(general ?? []), ...writtenBy.flatMap(({ profiles }) => profiles)];
}

// The role's policy before its list: a role without a policy is blocked whatever the list, an
// override's included (REQ-REVIEW-003).
export function resolveRole(config: EffectiveConfigFromV5, role: unknown): Role | Blocked {
  const policy = config.review.familyPolicy.find((entry) => entry.role === role);
  if (!policy) return blocked('role_without_policy', { role });
  const { general, writtenBy } = listsOf(config, role);
  if (!general) return blocked('role_unassigned', { role });
  const isGeneral = { profiles: general, chosenBy: null } as const;
  // The entry of a model wins over the one of its family.
  const choiceFor = ({ family, model }: DeclaredAuthor) => {
    const forModel = writtenBy.find((entry) => entry.model === model);
    if (forModel) return { profiles: forModel.profiles, chosenBy: 'model' } as const;
    const forFamily = writtenBy.find((entry) => entry.family === family);
    return forFamily ? ({ profiles: forFamily.profiles, chosenBy: 'family' } as const) : isGeneral;
  };
  const listFor = (authors: readonly DeclaredAuthor[]): ReviewerList => {
    // Only authors choose. Authors with different lists have no list in common but the general one.
    const choices = authors.filter(({ kind }) => kind === 'author').map(choiceFor);
    const isShared = new Set(choices.map(({ profiles }) => JSON.stringify(profiles))).size === 1;
    const { profiles, chosenBy } = isShared ? choices[0]! : isGeneral;
    return {
      entries: profiles.map((id) => config.models.find((model) => model.id === id)!),
      chosenBy,
    };
  };
  return { role: policy.role, policy: policy.policy, listFor };
}

// The review may narrow the router's view and never widen it (REQ-REVIEW-001).
function checkView(
  view: ReviewView,
  input: CheckedInput,
  scope: readonly string[],
): Blocked | null {
  if (view.base !== input.base || view.candidate !== input.candidate)
    return blocked('view_mismatch', { base: view.base, candidate: view.candidate });
  const items = viewItems(view);
  const outside = scope.filter((item) => !items.has(item));
  return outside.length === 0 ? null : blocked('view_widened', { items: outside });
}

// An author whose family no profile has, or whose model a profile has under another family.
export function unknownAuthor(
  config: EffectiveConfigFromV5,
  author: DeclaredAuthor,
): Readonly<Record<string, unknown>> | null {
  if (!config.models.some((profile) => profile.family === author.family))
    return { family: author.family, remedy: UNKNOWN_AUTHOR_REMEDY };
  const other = config.models.find(
    (profile) => profile.model === author.model && profile.family !== author.family,
  );
  return other
    ? {
        model: author.model,
        family: author.family,
        profileFamily: other.family,
        remedy: UNKNOWN_AUTHOR_REMEDY,
      }
    : null;
}

// Every actual model author counts, co-authors and writers included (REQ-REVIEW-002).
function checkAuthors(config: EffectiveConfigFromV5, input: CheckedInput): Blocked | null {
  const { authors } = input;
  if (authors.candidate !== input.candidate)
    return blocked('authors_unbound', { declaredFor: authors.candidate });
  if (!authors.entries.some((entry) => entry.kind === 'author')) return blocked('author_missing');
  for (const author of authors.entries) {
    const unknown = unknownAuthor(config, author);
    if (unknown) return blocked('author_unknown', unknown);
  }
  return null;
}

function sortedAuthors(entries: readonly DeclaredAuthor[]): DeclaredAuthor[] {
  const key = (author: DeclaredAuthor) =>
    JSON.stringify([author.kind, author.family, author.model]);
  const unique = new Map(entries.map((author) => [key(author), author]));
  return [...unique.values()]
    .map(({ kind, family, model }) => ({ kind, family, model }))
    .sort(
      (a, b) =>
        byString(a.kind, b.kind) || byString(a.family, b.family) || byString(a.model, b.model),
    );
}

/** The sorted paths of a view's released files on either side, as a binding names them. */
export function releasedPaths(view: ReviewView): string[] {
  const paths = new Set([...view.files.base, ...view.files.candidate].map((file) => file.path));
  return [...paths].sort(byString);
}

/**
 * The eligible reviewer profiles of `input.role`, in the order to try them, or `blocked` with the
 * reason. `config` is the effective configuration of the base, never of the candidate.
 */
export function assignReview(input: AssignmentInput, config: EffectiveConfig): Assignment {
  if (!fromVersion5(config))
    return blocked('review_unconfigured', { version: config.schemaVersion });
  const read = readInput(input);
  const role = resolveRole(config, read.role);
  if ('status' in role) return role;
  const checked = checkInput(read);
  if ('field' in checked) return blocked('invalid_input', { field: checked.field });
  if (!isIntactView(checked.view)) return blocked('view_unbound');
  const { view } = checked;
  const scope = checked.scope ?? changedItems(view);
  const refusal = checkView(view, checked, scope) ?? checkAuthors(config, checked);
  if (refusal) return refusal;
  const { firstReview } = checked;
  if (role.policy === 'other-model' && firstReview === null)
    return blocked('first_review_missing', { role: role.role });
  const { familyMode } = config.review;
  const { eligible, skipped } = judgeEntries({
    entries: role.listFor(checked.authors.entries).entries,
    policy: role.policy,
    familyMode,
    authors: checked.authors.entries,
    firstReview,
  });
  if (eligible.length === 0)
    return blocked('no_eligible_profile', {
      role: role.role,
      policy: role.policy,
      familyMode,
      skipped,
    });
  const assigned: Assigned = {
    status: 'assigned',
    role: role.role,
    policy: role.policy,
    familyMode,
    eligible,
    authors: sortedAuthors(checked.authors.entries),
    view: { sha256: view.sha256, paths: releasedPaths(view) },
    required: [...scope],
    base: checked.base,
    candidate: checked.candidate,
    diff: checked.diff,
  };
  return assigned;
}
