// The three setups `temrax agents apply` can write, as a change of one configuration file. Pure. It
// touches the review and QA agents and what those need, and nothing else.
import { reviewDefaults } from '@temrax/core/config';
import type { ConfigLayer, FamilyPolicyEntry, WrittenBy } from '@temrax/core/config';
import { authorId, isNumberedAuthor, providerOf, PROVIDERS } from './computer.ts';
import { canRunQaProvider, IMAGE_ROLE, LONG_EFFORTS, LONG_REVIEW_MS } from './hints.ts';
import type { Setup } from './matrix.ts';
import { usualKeyName } from '../keys.ts';

export type ConfigFile = Omit<Extract<ConfigLayer, { schemaVersion: 11 }>, 'schemaVersion'> & {
  readonly schemaVersion: number;
};
type ModelProfile = NonNullable<ConfigFile['models']>[number];
type Release = NonNullable<NonNullable<ConfigFile['security']>['providerData']>[number];
type Paths = 'repository' | readonly string[];

/** A model at an effort, with the provider that runs it. */
export interface Unit extends Setup {
  readonly provider: string;
  readonly family: string;
}

export const SETUPS = ['verify', 'review', 'review-and-qa'] as const;

/** What the caller chose. What is absent stays as the file has it, or takes the suggestion. */
export interface Choice {
  readonly setup: (typeof SETUPS)[number];
  /** The model families that write here. */
  readonly writers: readonly string[];
  readonly reviewers?: readonly Unit[] | undefined;
  readonly qa?: Unit | undefined;
  readonly scope?: Paths | undefined;
  readonly pay?: 'subscription' | 'api' | undefined;
  /** The model of `temrax image check`; `null` takes the role out. */
  readonly image?: Unit | null | undefined;
}

export const OWN_FILE = 'temrax.config.json';
/** What one job may cost over an API key, in USD, when the project has not said. */
export const BUDGET_USD = 10;
/**
 * How often a role may review a change when the project has not said. The default of two holds one
 * correction, and a single user has no approver who could allow another review.
 */
export const REVIEW_ROUNDS = 4;
const SOL = { provider: 'openai', family: 'gpt', model: 'gpt-6.1-sol', effort: 'xhigh' };
const OPUS = { provider: 'anthropic', family: 'claude', model: 'claude-opus-5-6', effort: 'high' };
const FABLE = { ...OPUS, model: 'claude-fable-5-2' };
export const IMAGE_CHECKER: Unit = { ...SOL, model: 'gpt-6.1-terra', effort: 'max' };
/** The profile that makes a writing family known. Temrax never calls it. */
const AUTHORS: Readonly<Record<string, Unit>> = {
  claude: OPUS,
  gpt: { ...SOL, model: 'gpt-6.3-astra', effort: 'high' },
  gemini: { provider: 'google', family: 'gemini', model: 'gemini-4-neon', effort: 'high' },
};
/** Who reviews for a vendor when the file names nobody. */
export const SUGGESTED: Readonly<Record<string, Unit>> = { ...AUTHORS, gpt: SOL };
const AUTHOR_IDS: ReadonlySet<string> = new Set(
  Object.values(PROVIDERS).map(({ family }) => authorId(family)),
);
/** The names these commands give to profiles, with the number of a second one. */
const GIVEN_IDS: ReadonlySet<string> = new Set([
  ...AUTHOR_IDS,
  ...Object.keys(PROVIDERS).flatMap((provider) => [`${provider}-review`, `${provider}-qa`]),
]);
const isGivenId = (id: string) => GIVEN_IDS.has(id.replace(/-\d+$/u, ''));
/** Whether a profile has a name for authors, with the number of a second one or without. */
const isAuthorName = ({ id, family }: ModelProfile) =>
  AUTHOR_IDS.has(id) || id === authorId(family) || isNumberedAuthor(id, family);

export const reviewRoleOf = (file: ConfigFile) => file.review?.required?.[0]?.role ?? 'review';
export const secondRoleOf = (file: ConfigFile) =>
  file.review?.second?.role ?? reviewDefaults.second.role;
export const qaRoleOf = (file: ConfigFile) => file.qa?.required[0]?.role ?? 'qa-engineer';
/** The agent whose plans the file requires. Another one may have its usual name. */
const plannersOf = (file: ConfigFile) => (file.qa?.required ?? []).map(({ role }) => role);

/** Whether the file asks for more than one review role and one QA role, which no setup covers. */
export const exceedsSetups = (file: ConfigFile) =>
  (file.review?.required?.length ?? 0) > 1 ||
  (file.qa?.required.length ?? 0) > 1 ||
  (file.review?.second?.tags?.length ?? 0) > 0;

const profilesOf = (file: ConfigFile, role: string): ModelProfile[] =>
  (file.router?.assignments ?? [])
    .filter((entry) => entry.role === role)
    .flatMap(({ profiles }) => profiles)
    .map((id) => file.models!.find((profile) => profile.id === id)!);

/** The one that writes the plans. `temrax qa` never starts the others of the list. */
const plannerIn = (file: ConfigFile, role: string) =>
  profilesOf(file, role)
    .slice(0, 1)
    // `temrax qa` starts no other one.
    .filter(({ provider }) => canRunQaProvider(provider));

const writtenByOf = (file: ConfigFile): readonly WrittenBy[] => file.review?.writtenBy ?? [];

/** The second review, if there is one: a review by hand may have its name, and its policy says so. */
export function secondRolesOf(file: ConfigFile): readonly string[] {
  const second = secondRoleOf(file);
  const rule = file.review?.familyPolicy?.find(({ role }) => role === second);
  const isSecond = rule
    ? rule.policy === 'other-model'
    : writtenByOf(file).some(({ role }) => role === second);
  return isSecond ? [second] : [];
}

/** The profiles of all lists of a role: the general one and those for single authors. */
const allProfilesOf = (file: ConfigFile, role: string): ModelProfile[] => [
  ...profilesOf(file, role),
  ...writtenByOf(file)
    .filter((entry) => entry.role === role)
    .flatMap(({ profiles }) => profiles)
    .map((id) => file.models!.find((profile) => profile.id === id)!),
];

/** The same without those that the family policy skips for every work of their list. */
function usableProfilesOf(file: ConfigFile, role: string): ModelProfile[] {
  const isStrict =
    file.review?.familyMode !== 'single-family' &&
    file.review?.familyPolicy?.some(
      (entry) => entry.role === role && entry.policy === 'other-family',
    );
  if (!isStrict) return allProfilesOf(file, role);
  const own = writtenByOf(file)
    .filter((entry) => entry.role === role)
    .flatMap((entry) => {
      const { family } = file.models!.find((profile) => isAuthorOf(entry, profile))!;
      return entry.profiles
        .map((id) => file.models!.find((profile) => profile.id === id)!)
        .filter((profile) => profile.family !== family);
    });
  return [...profilesOf(file, role), ...own];
}

export const sameUnit = (a: Unit, b: Unit) =>
  a.provider === b.provider &&
  a.family === b.family &&
  a.model === b.model &&
  a.effort === b.effort;

/** The given reviewers, or the present ones and a suggestion for each writer nobody may review. */
function reviewersFor(file: ConfigFile, choice: Choice): readonly Unit[] {
  if (choice.reviewers) return choice.reviewers;
  const role = reviewRoleOf(file);
  const reviewers: Unit[] = profilesOf(file, role);
  // The list for an author counts, not the general one.
  const hasOwn = (writer: string) =>
    writtenByOf(file).some((entry) => entry.role === role && entry.family === writer);
  for (const writer of choice.writers)
    if (!hasOwn(writer) && !reviewers.some(({ family }) => family !== writer))
      reviewers.push(writer === SOL.family ? OPUS : SOL);
  return reviewers;
}

/** The list with the entry of a role replaced in its place, added at the end or taken out. */
function withRole<T extends { readonly role: string }>(
  list: readonly T[] = [],
  role: string,
  entry: T | null,
): readonly T[] | undefined {
  const at = list.findIndex((item) => item.role === role);
  const next = entry === null ? [] : [entry];
  if (at < 0) return entry === null && list.length === 0 ? undefined : [...list, ...next];
  const changed = list.toSpliced(at, 1, ...next);
  return changed.length === 0 ? undefined : changed;
}

const isAuthorOf = ({ family, model }: WrittenBy, profile: ModelProfile) =>
  profile.family === family || profile.model === model;

export function newId(models: readonly ModelProfile[], base: string, first = 1): string {
  for (let next = first; ; next += 1) {
    const id = next === 1 ? base : `${base}-${next}`;
    if (!models.some((profile) => profile.id === id)) return id;
  }
}

/**
 * The profiles that say who writes: those made for it, else those that no agent reads. A helper in a
 * client is no sign that its family writes changes.
 */
function writingIn(file: ConfigFile): readonly ModelProfile[] {
  const models = file.models ?? [];
  const own = models.filter(({ id, family }) => id === authorId(family));
  if (own.length > 0) return own;
  const lists = (file.router?.assignments ?? []).filter(
    ({ role }) => !file.work?.roles?.includes(role),
  );
  const read = new Set(
    [...lists, ...writtenByOf(file), ...(file.agents ?? [])].flatMap(
      ({ profiles = [] }) => profiles,
    ),
  );
  return models.filter(({ id }) => !read.has(id));
}
/** The families that write here, as the file says. */
export const writersIn = (file: ConfigFile): readonly string[] => [
  ...new Set(writingIn(file).map(({ family }) => family)),
];

/** The file with a profile for each of these writers, unless it says already that they write. */
function withWriters(file: ConfigFile, writers: readonly string[]): ConfigFile {
  const models = file.models ?? [];
  const missing = writers.filter((family) => !models.some(({ id }) => id === authorId(family)));
  const made = missing.map((family): ModelProfile => {
    const id = authorId(family);
    const unit = AUTHORS[family];
    return unit ? { id, ...unit } : { ...models.find((profile) => profile.family === family)!, id };
  });
  return { ...file, models: [...models, ...made] };
}

/**
 * The file without a sign that any other family writes. A profile that a helper or a list still needs
 * stays with them under a name that says nothing.
 */
function withoutOtherWriters(file: ConfigFile, writers: readonly string[]): ConfigFile {
  const models = [...(file.models ?? [])];
  const names = new Map<string, string>();
  for (const [at, profile] of models.entries()) {
    const { id, family } = profile;
    if (id !== authorId(family) || writers.includes(family)) continue;
    names.set(id, newId(models, id, 2));
    models[at] = { ...profile, id: names.get(id)! };
  }
  if (names.size === 0) return file;
  const renamed = <T extends { readonly profiles?: readonly string[] }>(list?: readonly T[]) =>
    list?.map((entry) =>
      entry.profiles
        ? { ...entry, profiles: entry.profiles.map((id) => names.get(id) ?? id) }
        : entry,
    );
  return {
    ...file,
    models,
    router: { ...file.router, assignments: renamed(file.router?.assignments) },
    review: { ...file.review, writtenBy: renamed(file.review?.writtenBy) },
    agents: renamed(file.agents),
  };
}

/** The ids for the units of one list, in their order. Of two profiles with one model the first of the list stays. */
function profilesFor(
  models: ModelProfile[],
  units: readonly Unit[],
  agent: { role: string; job: string; list: readonly string[] },
  file: ConfigFile,
  writers: readonly string[],
): string[] {
  return [...new Set(units.map((unit) => profileFor(models, unit, agent, file, writers)))];
}

/** The id of the profile that runs this unit. A new one joins `models`. */
function profileFor(
  models: ModelProfile[],
  unit: Unit,
  { role, job, list }: { role: string; job: string; list: readonly string[] },
  file: ConfigFile,
  writers: readonly string[],
): string {
  // The profile of a writer stays one. As a reviewer's it would leave with the review.
  const writing = new Set(
    writingIn(file).flatMap(({ id, family }) => (writers.includes(family) ? [id] : [])),
  );
  const same = models.filter(
    (profile) => !isAuthorName(profile) && !writing.has(profile.id) && sameUnit(unit, profile),
  );
  // The one that this list has already, then that of another list of the agent or of another one, so that a
  // second call finds what the first one wrote. A client can have a profile of the same model beside it.
  const own = new Set(allProfilesOf(file, role).map(({ id }) => id));
  const used = usedProfiles(file);
  const known =
    list.flatMap((id) => same.find((profile) => profile.id === id) ?? [])[0] ??
    same.find(({ id }) => own.has(id)) ??
    same.find(({ id }) => used.has(id)) ??
    same[0];
  if (known) return known.id;
  const { provider, family, model, effort } = unit;
  // Another effort of a model keeps the way in which the project reaches it.
  const { credentialName, endpoint } =
    file.models?.find((profile) => sameUnit({ ...profile, effort }, unit)) ?? {};
  const id = newId(models, `${provider}-${job}`);
  models.push({
    ...{ id, provider, family, model, effort },
    ...(credentialName === undefined ? {} : { credentialName }),
    ...(endpoint === undefined ? {} : { endpoint }),
  });
  return id;
}

/** A list for an author holds only while a profile makes this author known. */
function keepAuthors(models: ModelProfile[], written: readonly WrittenBy[], file: ConfigFile) {
  for (const entry of written) {
    const isKnown = (profile: ModelProfile) => isAuthorOf(entry, profile);
    const former = file.models?.find(isKnown);
    if (former && !models.some(isKnown)) models.push(former);
  }
}

const usedProfiles = (file: ConfigFile) =>
  new Set(
    [...(file.router?.assignments ?? []), ...writtenByOf(file), ...(file.agents ?? [])].flatMap(
      ({ profiles = [] }) => profiles,
    ),
  );

/** The file with other profiles for some roles; `null` takes the role out. */
function withProfiles(
  file: ConfigFile,
  roles: ReadonlyMap<string, { readonly units: readonly Unit[]; readonly job: string } | null>,
  writers: readonly string[],
): ConfigFile {
  const assignments = file.router?.assignments ?? [];
  const usedBy = (inside: boolean) =>
    assignments
      .filter(({ role }) => roles.has(role) === inside)
      .flatMap(({ profiles }) => profiles);
  // The lists for single authors leave with their role.
  const [written, leaving] = [false, true].map((isLeaving) =>
    writtenByOf(file).filter(({ role }) => (roles.get(role) === null) === isLeaving),
  ) as [WrittenBy[], WrittenBy[]];
  const own = new Set([...usedBy(true), ...leaving.flatMap(({ profiles }) => profiles)]);
  const others = new Set([
    ...usedBy(false),
    ...[...(file.agents ?? []), ...written].flatMap(({ profiles = [] }) => profiles),
  ]);
  const wanted = [...roles.values()].flatMap((entry) => entry?.units ?? []);
  // Profiles that only these roles used leave with them, and the profile of a dropped writer.
  const models = (file.models ?? []).filter((profile) => {
    if (others.has(profile.id)) return true;
    if (AUTHOR_IDS.has(profile.id)) return writers.includes(profile.family);
    // It only made the author of a list known. Without the list it would look like that of a writer.
    if (isGivenId(profile.id) && leaving.some((entry) => isAuthorOf(entry, profile))) return false;
    return !own.has(profile.id) || wanted.some((unit) => sameUnit(unit, profile));
  });
  keepAuthors(models, written, file);
  let changed = file.router?.assignments;
  for (const [role, entry] of roles) {
    const list = profilesOf(file, role).map(({ id }) => id);
    const job = { role, job: entry?.job ?? '', list };
    const ids = profilesFor(models, entry?.units ?? [], job, file, writers);
    changed = withRole(changed, role, entry && { role, profiles: ids });
  }
  const listed = new Set((changed ?? []).flatMap(({ profiles }) => profiles));
  const isDropped = (profile: ModelProfile) => {
    const { id, family } = profile;
    if (others.has(id) || listed.has(id)) return false;
    if (!isAuthorName(profile)) return own.has(id);
    // Without named writers a family that only the project knows keeps its own.
    if (id === authorId(family) && !AUTHOR_IDS.has(id) && writers.length === 0) return false;
    return isNumberedAuthor(id, family) || !writers.includes(family);
  };
  // A new reviewer can make the author of a list known, too. Then a dropped writer leaves after all.
  for (const profile of models.filter(isDropped)) {
    const rest = models.filter((other) => other !== profile);
    const isKnown = (entry: WrittenBy) => rest.some((other) => isAuthorOf(entry, other));
    if (written.every((entry) => !isAuthorOf(entry, profile) || isKnown(entry)))
      models.splice(models.indexOf(profile), 1);
  }
  const next: ConfigFile = {
    ...file,
    router: { ...file.router, assignments: changed },
    models,
    review: { ...file.review, writtenBy: written.length > 0 ? written : undefined },
  };
  // A later call without --writers has to read the same ones.
  const read = new Set(writersIn(next));
  const isSaid = writers.length === 0 || read.symmetricDifference(new Set(writers)).size === 0;
  return isSaid
    ? inOrderOf(file, next)
    : withoutOtherWriters(inOrderOf(file, withWriters(next, writers)), writers);
}

/** The same models in the order in which the file had them. The new ones follow. */
function inOrderOf(file: ConfigFile, next: ConfigFile): ConfigFile {
  const models = next.models ?? [];
  const former = (file.models ?? []).flatMap(
    ({ id }) => models.find((model) => model.id === id) ?? [],
  );
  const ordered = [...former, ...models.filter((model) => !former.includes(model))];
  return { ...next, models: ordered.length > 0 ? ordered : undefined };
}

type Operation = 'review' | 'qa';

/** Ending review may leave QA with the base alone, but cannot grant a new side. */
export function remainingSides(
  release: Release,
  operations: Release['operations'],
): Release['sides'] {
  return operations.length < release.operations.length &&
    operations.every((name) => name === 'qa') &&
    release.sides.includes('base')
    ? ['base']
    : release.sides;
}

/** What each provider may receive: what these jobs need more, and what they no longer need less. */
function releasesOf(
  before: ConfigFile,
  after: ConfigFile,
  roles: Readonly<Record<Operation, readonly string[]>>,
  editedReviews?: readonly Reviewers[],
) {
  const providers = (file: ConfigFile, operation: Operation, listed = allProfilesOf) =>
    new Set(roles[operation].flatMap((role) => listed(file, role)).map(({ provider }) => provider));
  // Roles that somebody starts by hand. A worker needs another release.
  const others = [...Object.values(roles).flat(), ...(after.work?.roles ?? [])];
  const byHand = (after.router?.assignments ?? []).filter(({ role }) => !others.includes(role));
  // One that must be of another family or model reviews, so it is no reason to keep a release for plans.
  const onlyReviews = (role: string) =>
    after.review?.familyPolicy?.some((entry) => entry.role === role && entry.policy !== 'any');
  const providersOf = (assignments: typeof byHand) =>
    new Set(
      assignments.flatMap(({ role }) => allProfilesOf(after, role)).map(({ provider }) => provider),
    );
  const elsewhere = {
    review: providersOf(byHand),
    qa: providersOf(byHand.filter(({ role }) => !onlyReviews(role))),
  };
  const old = { review: providers(before, 'review'), qa: providers(before, 'qa') };
  const now = {
    review: providers(after, 'review', usableProfilesOf),
    qa: providers(after, 'qa'),
  };
  // Nobody gets a release for a job that it never does. What the project released stays while it is listed.
  // Editing one author's lists must not restore access withheld from another
  // reviewer or a QA planner. Only a whole setup grants all required access.
  const named = editedReviews?.flatMap(({ by, second }) => [...by, ...(second ?? [])]);
  const needed = named
    ? { review: now.review.intersection(new Set(named.map(({ provider }) => provider))), qa: [] }
    : { review: now.review, qa: providers(after, 'qa', plannerIn) };
  const releases = (before.security?.providerData ?? []).flatMap((release): Release[] => {
    const { provider } = release;
    const ended = (['review', 'qa'] as const).filter(
      (operation) =>
        old[operation].has(provider) &&
        !now[operation].has(provider) &&
        !elsewhere[operation].has(provider),
    );
    const operations = release.operations.filter((name) => !ended.some((other) => other === name));
    if (operations.length === release.operations.length) return [release];
    if (operations.length === 0) return [];
    return [{ ...release, operations, sides: remainingSides(release, operations) }];
  });
  const withheld = [
    ...new Set((before.security?.providerData ?? []).flatMap(({ exclude = [] }) => exclude)),
  ];
  const need = (provider: string, operation: Operation, sides: Release['sides']) => {
    const at = releases.findIndex((release) => release.provider === provider);
    const release = releases[at];
    if (!release) {
      releases.push({
        ...{ provider, operations: [operation], sides, attachments: false },
        // What the project withholds from one provider it withholds from a new one too.
        ...(withheld.length > 0 ? { exclude: withheld } : {}),
      });
      return;
    }
    const joined = <T>(present: readonly T[], more: readonly T[]) => [
      ...new Set([...present, ...more]),
    ];
    releases[at] = {
      ...release,
      operations: joined(release.operations, [operation]),
      sides: joined(release.sides, sides),
    };
  };
  for (const provider of needed.review) need(provider, 'review', ['base', 'candidate']);
  for (const provider of needed.qa) need(provider, 'qa', ['base']);
  return releases.length > 0 ? releases : undefined;
}

/** A name for the key of each provider an API job uses. The key itself never enters the file. */
function credentialsOf(file: ConfigFile, profiles: readonly ModelProfile[]) {
  const names = [...(file.credentials?.names ?? [])];
  for (const { provider, credentialName } of profiles)
    if (credentialName === undefined && !names.some((entry) => entry.provider === provider))
      names.push({ provider, name: usualKeyName(provider) });
  return names.length > 0 ? { ...file.credentials, names } : file.credentials;
}

/** Without the members this change left undefined, and without sections it emptied. */
function tidy(before: ConfigFile, after: ConfigFile): ConfigFile {
  const plain = JSON.parse(JSON.stringify(after)) as Record<string, unknown>;
  const old = before as unknown as Record<string, unknown>;
  const isEmpty = (value: unknown) => JSON.stringify(value) === '{}';
  return Object.fromEntries(
    Object.entries(plain).filter(([key, value]) => !isEmpty(value) || isEmpty(old[key])),
  ) as unknown as ConfigFile;
}

/** Verify only: the required roles leave, with everything that only they needed. */
function withoutReview(file: ConfigFile): ConfigFile {
  // An agent by hand may have the usual name of a required one. Only what is required ends.
  const first = (file.review?.required ?? []).map(({ role }) => role);
  // Without a first review there is no second one.
  const reviews = first.length > 0 ? [...first, ...secondRolesOf(file)] : [];
  const roles = [...reviews, ...plannersOf(file)];
  if (roles.length === 0) return file;
  const byHand = (file.review?.familyPolicy ?? []).some(({ role }) => !roles.includes(role));
  // A review by hand still needs to know who writes, under every policy.
  const writers = (file.models ?? []).flatMap(({ id, family }) =>
    byHand && AUTHOR_IDS.has(id) ? [family] : [],
  );
  const bare = withProfiles(file, new Map(roles.map((role) => [role, null])), writers);
  const policies = roles.reduce(
    (list, role) => withRole(list, role, null),
    file.review?.familyPolicy,
  );
  return {
    ...bare,
    security: {
      ...file.security,
      providerData: releasesOf(file, bare, { review: reviews, qa: plannersOf(file) }),
    },
    review: {
      ...bare.review,
      // A review by hand keeps the number, which may be the project's own.
      rounds: file.review?.rounds === REVIEW_ROUNDS && !byHand ? undefined : file.review?.rounds,
      familyPolicy: policies,
      required: undefined,
    },
    qa: undefined,
    mergeGovernance: { ...file.mergeGovernance, verdict: undefined },
  };
}

/** Preserve an existing job's implicit API route. New setups default to subscriptions. */
export function routeAfter(file: ConfigFile, { setup, pay }: Pick<Choice, 'setup' | 'pay'>) {
  const existing = setup === 'verify' ? file.router?.assignments : file.review?.required;
  const route = pay
    ? ({ subscription: 'subscription-only', api: 'api-first' } as const)[pay]
    : (file.router?.route ?? (existing?.length ? undefined : 'subscription-only'));
  return {
    route,
    payment: route === 'subscription-only' ? ('subscription' as const) : ('api' as const),
  };
}

/** What these jobs need to start: who pays, the names of the keys, a budget and enough time. */
function startOf(
  file: ConfigFile,
  jobs: readonly ModelProfile[],
  { route, payment }: ReturnType<typeof routeAfter>,
): Pick<ConfigFile, 'router' | 'credentials'> {
  const byKey = payment === 'api';
  const limit = file.router?.timeoutMs;
  const tooShort =
    limit !== undefined &&
    limit < LONG_REVIEW_MS &&
    jobs.some(({ effort }) => LONG_EFFORTS.has(effort));
  return {
    router: {
      ...file.router,
      ...(route ? { route } : {}),
      ...(tooShort ? { timeoutMs: LONG_REVIEW_MS } : {}),
      // Without a budget the router starts nothing over an API key.
      ...(byKey && file.router?.maxBudgetUsd === undefined ? { maxBudgetUsd: BUDGET_USD } : {}),
    },
    ...(byKey ? { credentials: credentialsOf(file, jobs) } : {}),
  };
}

/** The image checker beside any setup. Pictures count as attachments, which a release names apart. */
function withImage(
  file: ConfigFile,
  { image }: Choice,
  route: ReturnType<typeof routeAfter>,
): ConfigFile {
  if (image === undefined) return file;
  const writers = (file.models ?? [])
    .filter(({ id }) => AUTHOR_IDS.has(id))
    .map(({ family }) => family);
  const next = withProfiles(
    file,
    new Map([[IMAGE_ROLE, image && { units: [image], job: 'image' }]]),
    writers,
  );
  const familyPolicy = withRole<FamilyPolicyEntry>(
    file.review?.familyPolicy,
    IMAGE_ROLE,
    image && { role: IMAGE_ROLE, policy: 'any' },
  );
  const old = new Set(profilesOf(file, IMAGE_ROLE).map(({ provider }) => provider));
  const plans = (file.qa?.required ?? []).map(({ role }) => role);
  const reads = new Set(
    (next.router?.assignments ?? [])
      .filter(({ role }) => !plans.includes(role) && !file.work?.roles?.includes(role))
      .flatMap(({ role }) => allProfilesOf(next, role))
      .map(({ provider }) => provider),
  );
  // What the role leaves behind: no pictures for its provider, and no review nobody asks for.
  const releases = (file.security?.providerData ?? []).flatMap((release): Release[] => {
    if (image !== null || !old.has(release.provider)) return [release];
    const operations = reads.has(release.provider)
      ? release.operations
      : release.operations.filter((name) => name !== 'review');
    return operations.length === 0 ? [] : [{ ...release, operations, attachments: false }];
  });
  const withheld = [
    ...new Set((file.security?.providerData ?? []).flatMap(({ exclude = [] }) => exclude)),
  ];
  if (image !== null) {
    const at = releases.findIndex(({ provider }) => provider === image.provider);
    const present = releases[at];
    const operations = present?.operations ?? [];
    const release: Release = {
      // The check reads its rules from the main branch and no change.
      ...(present ?? {
        provider: image.provider,
        sides: ['base'],
        ...(withheld.length > 0 ? { exclude: withheld } : {}),
      }),
      operations: operations.includes('review') ? operations : [...operations, 'review'],
      attachments: true,
    };
    releases.splice(at < 0 ? releases.length : at, at < 0 ? 0 : 1, release);
  }
  return {
    ...next,
    ...(image === null ? {} : startOf(next, profilesOf(next, IMAGE_ROLE), route)),
    security: { ...file.security, providerData: releases.length > 0 ? releases : undefined },
    review: { ...file.review, familyPolicy },
  };
}
function withReview(
  file: ConfigFile,
  choice: Choice,
  route: ReturnType<typeof routeAfter>,
): ConfigFile {
  const roles = { review: reviewRoleOf(file), qa: qaRoleOf(file) };
  const plans = choice.setup === 'review-and-qa';
  const isOn = (file.review?.required?.length ?? 0) > 0;
  // A later change of these agents must meet the review it could switch off.
  const chosen = Array.isArray(choice.scope)
    ? [...new Set([...choice.scope, OWN_FILE])].sort()
    : choice.scope;
  const own = { review: file.review?.required?.[0]?.paths, qa: file.qa?.required[0]?.paths };
  const paths = {
    review: chosen ?? own.review ?? own.qa ?? 'repository',
    qa: chosen ?? own.qa ?? own.review ?? 'repository',
  };
  const units = reviewersFor(file, choice);
  const planners = choice.qa ? [choice.qa] : profilesOf(file, roles.qa);
  // An agent by hand may have the usual name of the one that plans.
  const hadPlans = plannersOf(file).length > 0;
  const next = withProfiles(
    file,
    new Map([
      [roles.review, { units, job: 'review' }],
      ...(plans || hadPlans
        ? [
            [
              roles.qa,
              plans ? { units: planners.length > 0 ? planners : [FABLE], job: 'qa' } : null,
            ] as const,
          ]
        : []),
    ]),
    choice.writers,
  );
  const jobs = [
    ...[roles.review, ...secondRolesOf(next)].flatMap((role) => allProfilesOf(next, role)),
    ...(plans ? plannerIn(next, roles.qa) : []),
  ];
  const reviewed = withRole<FamilyPolicyEntry>(file.review?.familyPolicy, roles.review, {
    role: roles.review,
    policy: 'other-family',
  });
  const hasRule = plans && reviewed?.some(({ role }) => role === roles.qa);
  const review: ConfigFile['review'] = {
    ...next.review,
    ...(file.review?.familyMode === 'single-family' ? { familyMode: 'cross-family' } : {}),
    familyPolicy: hasRule
      ? reviewed
      : plans
        ? withRole(reviewed, roles.qa, { role: roles.qa, policy: 'any' })
        : hadPlans
          ? withRole(reviewed, roles.qa, null)
          : reviewed,
    required: [{ role: roles.review, paths: paths.review }],
    rounds: file.review?.rounds ?? REVIEW_ROUNDS,
  };
  return {
    ...next,
    // Version 8 brought the QA plan.
    schemaVersion: plans ? Math.max(file.schemaVersion, 8) : file.schemaVersion,
    ...startOf(next, jobs, route),
    security: {
      ...file.security,
      providerData: releasesOf(
        file,
        { ...next, review },
        { review: [roles.review], qa: plans ? [roles.qa] : plannersOf(file) },
      ),
    },
    review,
    qa: plans ? { required: [{ role: roles.qa, paths: paths.qa }] } : undefined,
    // Once review is on, the levels are the project's own decision.
    mergeGovernance: isOn
      ? file.mergeGovernance
      : {
          ...file.mergeGovernance,
          gate: { effectLevel: 'required' },
          verdict: { effectLevel: 'required' },
        },
  };
}

/** Who reviews the work of one author: a family, or one model of it. */
export interface Reviewers {
  readonly family: string;
  readonly model: string | null;
  readonly by: readonly Unit[];
  /** The list of the second review; `null` leaves it as it is. */
  readonly second: readonly Unit[] | null;
}

/**
 * The unit a vendor reviews with: the first of its profiles in the list of this author, in the general
 * one or in the others, else the one a setup suggests. `named` stand beside the vendor already.
 */
export function reviewerOf(
  file: ConfigFile,
  provider: string,
  author: Pick<Reviewers, 'family' | 'model'>,
  isSecond: boolean,
  named: readonly Unit[],
): Unit | null {
  const roles = [...(isSecond ? [secondRoleOf(file)] : []), reviewRoleOf(file)];
  const isOwn = (entry: WrittenBy) =>
    author.model === null ? entry.family === author.family : entry.model === author.model;
  const listed = roles
    .flatMap((role) => [
      ...writtenByOf(file)
        .filter((entry) => entry.role === role && isOwn(entry))
        .flatMap(({ profiles }) => profiles)
        .map((id) => file.models!.find((profile) => profile.id === id)!),
      ...allProfilesOf(file, role),
    ])
    .find(
      (profile) => profile.provider === provider && !named.some((unit) => sameUnit(unit, profile)),
    );
  if (listed) return listed;
  const family = providerOf(provider)?.family;
  return (family && SUGGESTED[family]) || null;
}

/** The file with a list of its own for each author. The same input gives the same answer. */
export function withReviewers(file: ConfigFile, rows: readonly Reviewers[]): ConfigFile {
  const [review, second] = [reviewRoleOf(file), secondRoleOf(file)];
  const writers = writersIn(file);
  const models = [...(file.models ?? [])];
  let entries = writtenByOf(file);
  const write = (role: string, { family, model }: Reviewers, units: readonly Unit[]) => {
    const author: Pick<WrittenBy, 'family' | 'model'> = model === null ? { family } : { model };
    const at = entries.findIndex(
      (entry) =>
        entry.role === role && entry.family === author.family && entry.model === author.model,
    );
    const job = { role, job: 'review', list: entries[at]?.profiles ?? [] };
    const profiles = profilesFor(models, units, job, file, writers);
    entries = entries.toSpliced(at < 0 ? entries.length : at, 1, { role, ...author, profiles });
    return profiles;
  };
  let assignments = file.router?.assignments;
  for (const row of rows) {
    const { family, model } = row;
    write(review, row, row.by);
    if (row.second) {
      const profiles = write(second, row, row.second);
      // An author without a list of its own needs the general one.
      if (!assignments?.some(({ role }) => role === second))
        assignments = [...(assignments ?? []), { role: second, profiles }];
    }
    const known = models.find((profile) =>
      model === null ? profile.family === family : profile.model === model,
    );
    const author = AUTHORS[family];
    if (!known && author)
      models.push({
        ...author,
        ...(model === null ? {} : { model }),
        // A list for one model does not say that its family writes. That is what the plain name says.
        id: newId(models, authorId(family), model === null ? 1 : 2),
      });
  }
  const familyPolicy = file.review?.familyPolicy ?? [];
  const isNew = rows.some((row) => row.second) && !familyPolicy.some(({ role }) => role === second);
  const changed: ConfigFile = {
    ...file,
    schemaVersion: Math.max(file.schemaVersion, 10),
    router: { ...file.router, assignments },
    review: {
      ...file.review,
      familyPolicy: [
        ...familyPolicy,
        ...(isNew ? [{ role: second, policy: 'other-model' } as const] : []),
      ],
      writtenBy: entries,
    },
  };
  // A profile that only a replaced list used leaves with it. It would count as a writer's.
  const [before, after] = [file, changed].map(usedProfiles) as [Set<string>, Set<string>];
  const needed = models.filter(({ id }) => !before.has(id) || after.has(id));
  keepAuthors(needed, entries, file);
  const kept: ConfigFile = { ...changed, models: needed };
  // The first profile made for a writer says nothing about those whom the project named itself, and one
  // that only makes a model known makes no writer.
  const read = writersIn(kept);
  const isNamed = (family: string) =>
    rows.some((row) => row.family === family && row.model === null);
  const isSaid =
    writers.every((family) => read.includes(family)) &&
    read.every((family) => writers.includes(family) || isNamed(family));
  const next = inOrderOf(file, isSaid ? kept : withWriters(kept, writers));
  // A call that names a second review needs its releases, whatever its policy is.
  const reviewing = [review, ...(rows.some((row) => row.second) ? [second] : secondRolesOf(next))];
  const jobs = reviewing.flatMap((role) => allProfilesOf(next, role));
  return tidy(file, {
    ...next,
    ...startOf(next, jobs, routeAfter(file, { setup: 'review' })),
    security: {
      ...file.security,
      providerData: releasesOf(file, next, { review: reviewing, qa: plannersOf(file) }, rows),
    },
  });
}

/** The file with the chosen setup. The same input gives the same answer. */
export function applyTemplate(file: ConfigFile, choice: Choice): ConfigFile {
  const route = routeAfter(file, choice);
  const next = choice.setup === 'verify' ? withoutReview(file) : withReview(file, choice, route);
  return tidy(file, withImage(next, choice, route));
}
