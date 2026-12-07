// Who may review what, decided before any review job runs (REQ-REVIEW-001 to -004, -014). The
// checks run in a fixed order and the first that fails decides; each failure is a refusal with a
// structured reason (REQ-CORE-012), never a throw. `docs/design/review-assignment.md` is the note.
import type { EffectiveConfig, EffectiveConfigV5, FamilyPolicy } from '@temrax/core/config';
import { changedItems, isIntactView, viewItems } from '@temrax/router';
import type { ModelProfile, ReviewView } from '@temrax/router';
import { judgeEntries } from './eligibility.ts';
import { malformedField } from './input.ts';
import { blocked } from './types.ts';
import type {
  Assigned,
  Assignment,
  AssignmentInput,
  Blocked,
  DeclaredAuthor,
  ReviewedModel,
} from './types.ts';

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The remedy an unknown author's detail names. */
const UNKNOWN_AUTHOR_REMEDY =
  'add a model profile of that family to models, or correct the declared family';

interface Role {
  readonly policy: FamilyPolicy;
  readonly entries: readonly ModelProfile[];
}

// The role's policy before its list: a role without a policy is blocked whatever the list, an
// override's included (REQ-REVIEW-003).
function resolveRole(config: EffectiveConfigV5, role: string): Role | Blocked {
  const policy = config.review.familyPolicy.find((entry) => entry.role === role);
  if (!policy) return blocked('role_without_policy', { role });
  const assignment = config.router.assignments.find((entry) => entry.role === role);
  if (!assignment) return blocked('role_unassigned', { role });
  const entries = assignment.profiles.map((id) => config.models.find((model) => model.id === id)!);
  return { policy: policy.policy, entries };
}

// The review may narrow the router's view and never widen it (REQ-REVIEW-001).
function checkView(input: AssignmentInput, scope: readonly string[]): Blocked | null {
  const { view } = input;
  if (!isIntactView(view)) return blocked('view_unbound');
  if (view.base !== input.base || view.candidate !== input.candidate)
    return blocked('view_mismatch', { base: view.base, candidate: view.candidate });
  const items = viewItems(view);
  const outside = scope.filter((item) => !items.has(item));
  return outside.length === 0 ? null : blocked('view_widened', { items: outside });
}

// An author whose family no profile has, or whose model a profile has under another family.
function unknownAuthor(
  config: EffectiveConfigV5,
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
function checkAuthors(config: EffectiveConfigV5, input: AssignmentInput): Blocked | null {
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

function releasedPaths(view: ReviewView): string[] {
  const paths = new Set([...view.files.base, ...view.files.candidate].map((file) => file.path));
  return [...paths].sort(byString);
}

/**
 * The eligible reviewer profiles of `input.role`, in the order to try them, or `blocked` with the
 * reason. `config` is the effective configuration of the base, never of the candidate.
 */
export function assignReview(input: AssignmentInput, config: EffectiveConfig): Assignment {
  if (config.schemaVersion !== 5)
    return blocked('review_unconfigured', { version: config.schemaVersion });
  const role = resolveRole(config, input.role);
  if ('status' in role) return role;
  const malformed = malformedField(input);
  if (malformed !== null) return blocked('invalid_input', { field: malformed });
  const scope = input.scope ?? (isIntactView(input.view) ? changedItems(input.view) : []);
  const refusal = checkView(input, scope) ?? checkAuthors(config, input);
  if (refusal) return refusal;
  const firstReview: ReviewedModel | null = input.firstReview ?? null;
  if (role.policy === 'other-model' && firstReview === null)
    return blocked('first_review_missing', { role: input.role });
  const { familyMode } = config.review;
  const { eligible, skipped } = judgeEntries({
    entries: role.entries,
    policy: role.policy,
    familyMode,
    authors: input.authors.entries,
    firstReview,
  });
  if (eligible.length === 0)
    return blocked('no_eligible_profile', {
      role: input.role,
      policy: role.policy,
      familyMode,
      skipped,
    });
  const assigned: Assigned = {
    status: 'assigned',
    role: input.role,
    policy: role.policy,
    familyMode,
    eligible,
    authors: sortedAuthors(input.authors.entries),
    view: { sha256: input.view.sha256, paths: releasedPaths(input.view) },
    required: [...scope],
    base: input.base,
    candidate: input.candidate,
    diff: input.diff,
  };
  return assigned;
}
