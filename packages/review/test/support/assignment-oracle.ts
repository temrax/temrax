// An oracle for `assignReview` and `checkUsedProfile`, written from the design note
// docs/design/review-assignment.md alone and without the implementation. It takes plain data: the
// configuration parts the note names, before the layers are merged, the facts of the view object a
// caller passes, and the router's switch chain. It reads nothing and calls no Temrax code.

export type Policy = 'other-family' | 'other-model' | 'any';
export type FamilyMode = 'cross-family' | 'single-family';
export type Disclosure = 'same-family-review' | null;

export interface ProfileFacts {
  readonly id: string;
  readonly provider: string;
  readonly family: string;
  readonly model: string;
  readonly effort: string;
}

export interface RoleList {
  readonly role: string;
  readonly profiles: readonly string[];
}

export interface ConfigFacts {
  readonly version: number;
  readonly models: readonly ProfileFacts[];
  /** `router.assignments` of the project layer. */
  readonly assignments: readonly RoleList[];
  /** `router.assignments` of the per-run override; when present it replaces the project's list. */
  readonly overrideAssignments?: readonly RoleList[];
  readonly familyPolicy: readonly { readonly role: string; readonly policy: Policy }[];
  /** `review.familyMode` of the project layer; absent when the project does not set it. */
  readonly familyMode?: FamilyMode;
}

export interface ViewFacts {
  /** Whether the object passed is one the router's `buildView` returned; such a view is frozen. */
  readonly routerBuilt: boolean;
  readonly base: string;
  readonly candidate: string;
  readonly sha256: string;
  readonly released: { readonly base: readonly string[]; readonly candidate: readonly string[] };
  readonly omissions: readonly string[];
  /** The view's changes in the view's order, with the sides on which the path exists. */
  readonly changes: readonly {
    readonly path: string;
    readonly base: boolean;
    readonly candidate: boolean;
  }[];
}

export interface AuthorFacts {
  readonly kind: string;
  readonly family: string;
  readonly model: string;
}

export interface AssignmentFacts {
  readonly role: string;
  readonly base: string;
  readonly candidate: string;
  readonly diff: string;
  readonly view: ViewFacts;
  /** Absent: the view's changed items. */
  readonly scope?: readonly unknown[];
  readonly authors: { readonly candidate: string; readonly entries: readonly AuthorFacts[] };
  /** Absent counts as `null`. */
  readonly firstReview?: { readonly family: string; readonly model: string } | null;
}

export type EligibleEntry = readonly [profileId: string, disclosure: Disclosure];

export type ExpectedAssignment =
  | {
      readonly status: 'blocked';
      readonly code: string;
      /** For `author_unknown`: the offending entries' families and models; the detail names one. */
      readonly names: readonly string[];
    }
  | {
      readonly status: 'assigned';
      readonly role: string;
      readonly policy: Policy;
      readonly familyMode: FamilyMode;
      readonly eligible: readonly EligibleEntry[];
      readonly authors: readonly AuthorFacts[];
      readonly view: { readonly sha256: string; readonly paths: readonly string[] };
      readonly required: readonly string[];
      readonly base: string;
      readonly candidate: string;
      readonly diff: string;
    };

export interface SwitchFacts {
  readonly kind: 'billing' | 'model';
  readonly from: { readonly profile: string; readonly billing: string };
  readonly to: { readonly profile: string; readonly billing: string };
}

export type ExpectedUse =
  | { readonly status: 'eligible'; readonly id: string; readonly disclosure: Disclosure }
  | { readonly status: 'blocked'; readonly code: string };

const KINDS: readonly string[] = ['author', 'co-author', 'writer'];
const MAX_AUTHOR_ENTRIES = 64;
const MAX_MODEL_CHARACTERS = 256;
const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/;
const SHA1_ID = /^[0-9a-f]{40}$/;
const SHA256_ID = /^[0-9a-f]{64}$/;

function blocked(code: string, names: readonly string[] = []): ExpectedAssignment {
  return { status: 'blocked', code, names };
}

function isPairOfOneLength(base: string, candidate: string): boolean {
  return (
    (SHA1_ID.test(base) && SHA1_ID.test(candidate)) ||
    (SHA256_ID.test(base) && SHA256_ID.test(candidate))
  );
}

// The model form of the governance records: 1 to 256 characters, none of them a control
// character.
function isModel(value: string): boolean {
  const characters = [...value];
  return (
    characters.length >= 1 &&
    characters.length <= MAX_MODEL_CHARACTERS &&
    characters.every((character) => {
      const code = character.codePointAt(0)!;
      return code >= FIRST_PRINTABLE && code !== DELETE;
    })
  );
}

function isAuthorInForm(entry: AuthorFacts): boolean {
  return KINDS.includes(entry.kind) && IDENTIFIER.test(entry.family) && isModel(entry.model);
}

function isInForm(input: AssignmentFacts): boolean {
  const entries = input.authors.entries;
  return (
    isPairOfOneLength(input.base, input.candidate) &&
    SHA256_ID.test(input.diff) &&
    entries.length >= 1 &&
    entries.length <= MAX_AUTHOR_ENTRIES &&
    entries.every(isAuthorInForm) &&
    (input.scope ?? []).every((item) => typeof item === 'string')
  );
}

function viewItems(view: ViewFacts): Set<string> {
  return new Set([
    ...view.released.base.map((path) => `base:${path}`),
    ...view.released.candidate.map((path) => `candidate:${path}`),
    ...view.omissions,
  ]);
}

function changedItems(view: ViewFacts): string[] {
  const items: string[] = [];
  for (const change of view.changes) {
    if (change.base) items.push(`base:${change.path}`);
    if (change.candidate) items.push(`candidate:${change.path}`);
  }
  return items;
}

function byCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function releasedPaths(view: ViewFacts): string[] {
  return [...new Set([...view.released.base, ...view.released.candidate])].sort(byCodeUnits);
}

function sortedAuthors(entries: readonly AuthorFacts[]): AuthorFacts[] {
  const unique = new Map<string, AuthorFacts>();
  for (const { kind, family, model } of entries)
    unique.set(JSON.stringify([kind, family, model]), { kind, family, model });
  return [...unique.values()].sort(
    (left, right) =>
      byCodeUnits(left.kind, right.kind) ||
      byCodeUnits(left.family, right.family) ||
      byCodeUnits(left.model, right.model),
  );
}

// Unknown: no configured profile has the entry's family, or a configured profile of another
// family has the entry's model.
function isUnknownAuthor(entry: AuthorFacts, models: readonly ProfileFacts[]): boolean {
  const familyKnown = models.some((profile) => profile.family === entry.family);
  const modelElsewhere = models.some(
    (profile) => profile.model === entry.model && profile.family !== entry.family,
  );
  return !familyKnown || modelElsewhere;
}

function profileOf(models: readonly ProfileFacts[], id: string): ProfileFacts {
  const profile = models.find((candidate) => candidate.id === id);
  if (profile === undefined) throw new Error(`the configuration reader refuses ${id}`);
  return profile;
}

function eligibleOtherFamily(
  mode: FamilyMode,
  profiles: readonly ProfileFacts[],
  authors: readonly AuthorFacts[],
): EligibleEntry[] {
  const families = new Set(authors.map((entry) => entry.family));
  const models = new Set(authors.map((entry) => entry.model));
  const otherFamily = profiles
    .filter((profile) => !families.has(profile.family))
    .map((profile): EligibleEntry => [profile.id, null]);
  if (mode === 'cross-family') return otherFamily;
  const sameFamily = profiles
    .filter(
      (profile) =>
        families.size === 1 && families.has(profile.family) && !models.has(profile.model),
    )
    .map((profile): EligibleEntry => [profile.id, 'same-family-review']);
  return [...otherFamily, ...sameFamily];
}

function eligibleOtherModel(
  profiles: readonly ProfileFacts[],
  firstModel: string,
): EligibleEntry[] {
  const someDiffers = profiles.some((profile) => profile.model !== firstModel);
  return profiles
    .filter((profile) => !someDiffers || profile.model !== firstModel)
    .map((profile): EligibleEntry => [profile.id, null]);
}

/** The outcome `assignReview` must give for these facts, by the note's checks in their order. */
export function expectAssignment(config: ConfigFacts, input: AssignmentFacts): ExpectedAssignment {
  if (config.version < 5) return blocked('review_unconfigured');
  const policyEntry = config.familyPolicy.find((entry) => entry.role === input.role);
  if (policyEntry === undefined) return blocked('role_without_policy');
  const roleLists = config.overrideAssignments ?? config.assignments;
  const roleList = roleLists.find((entry) => entry.role === input.role);
  if (roleList === undefined) return blocked('role_unassigned');
  if (!isInForm(input)) return blocked('invalid_input');

  const view = input.view;
  if (!view.routerBuilt) return blocked('view_unbound');
  if (view.base !== input.base || view.candidate !== input.candidate)
    return blocked('view_mismatch');
  const required =
    input.scope === undefined ? changedItems(view) : input.scope.map((item) => String(item));
  const items = viewItems(view);
  if (required.some((item) => !items.has(item))) return blocked('view_widened');

  const entries = input.authors.entries;
  if (input.authors.candidate !== input.candidate) return blocked('authors_unbound');
  if (!entries.some((entry) => entry.kind === 'author')) return blocked('author_missing');
  const unknown = entries.filter((entry) => isUnknownAuthor(entry, config.models));
  if (unknown.length > 0)
    return blocked(
      'author_unknown',
      unknown.flatMap((entry) => [entry.family, entry.model]),
    );

  const firstReview = input.firstReview ?? null;
  if (policyEntry.policy === 'other-model' && firstReview === null)
    return blocked('first_review_missing');

  const familyMode = config.familyMode ?? 'cross-family';
  const profiles = roleList.profiles.map((id) => profileOf(config.models, id));
  const eligible =
    policyEntry.policy === 'any'
      ? profiles.map((profile): EligibleEntry => [profile.id, null])
      : policyEntry.policy === 'other-model'
        ? eligibleOtherModel(profiles, firstReview!.model)
        : eligibleOtherFamily(familyMode, profiles, entries);
  if (eligible.length === 0) return blocked('no_eligible_profile');
  return {
    status: 'assigned',
    role: input.role,
    policy: policyEntry.policy,
    familyMode,
    eligible,
    authors: sortedAuthors(entries),
    view: { sha256: view.sha256, paths: releasedPaths(view) },
    required,
    base: input.base,
    candidate: input.candidate,
    diff: input.diff,
  };
}

// Whole: the first switch starts at the requested profile, every later one where the one before
// ended (profile and billing), and a billing switch keeps the profile.
function isWholeChain(requested: string, switches: readonly SwitchFacts[]): boolean {
  let previous: SwitchFacts | null = null;
  for (const change of switches) {
    const linked: boolean =
      previous === null
        ? change.from.profile === requested
        : change.from.profile === previous.to.profile &&
          change.from.billing === previous.to.billing;
    const keepsProfile = change.kind !== 'billing' || change.to.profile === change.from.profile;
    if (!linked || !keepsProfile) return false;
    previous = change;
  }
  return true;
}

/** The outcome `checkUsedProfile` must give for an assignment with this eligible list. */
export function expectUse(
  eligible: readonly EligibleEntry[],
  requested: string,
  switches: readonly SwitchFacts[],
): ExpectedUse {
  if (!isWholeChain(requested, switches))
    return { status: 'blocked', code: 'switch_chain_invalid' };
  const entryOf = (id: string) => eligible.find(([profileId]) => profileId === id);
  if (entryOf(requested) === undefined) return { status: 'blocked', code: 'requested_ineligible' };
  const last = switches.at(-1);
  const used = last === undefined ? requested : last.to.profile;
  const entry = entryOf(used);
  if (entry === undefined) return { status: 'blocked', code: 'fallback_ineligible' };
  return { status: 'eligible', id: used, disclosure: entry[1] };
}
