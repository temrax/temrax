// An oracle for `review.writtenBy`: who reviews whose work. It is written from the acceptance text
// of the field and docs/design/review-assignment.md alone, without the implementation. It takes
// plain data, reads nothing and calls no Temrax code.
import type {
  AuthorFacts,
  Disclosure,
  EligibleEntry,
  FamilyMode,
  Policy,
  ProfileFacts,
} from './assignment-oracle.ts';

export type WrittenByFacts = {
  readonly role: string;
  readonly profiles: readonly string[];
} & ({ readonly family: string } | { readonly model: string });

export interface ReviewFacts {
  readonly role: string;
  readonly models: readonly ProfileFacts[];
  /** The role's list in `router.assignments`, after a per-run override. */
  readonly general: readonly string[];
  /** Every entry of the project, those of other roles included. */
  readonly writtenBy: readonly WrittenByFacts[];
  readonly policy: Policy;
  readonly familyMode: FamilyMode;
  readonly authors: readonly AuthorFacts[];
  readonly firstReview: { readonly family: string; readonly model: string } | null;
}

/** The list one author leads to, and what named it. */
interface Lead {
  readonly by: 'model' | 'family' | 'general';
  readonly profiles: readonly string[];
}

export type SkippedEntry = { readonly profile: string; readonly cause: string };

export type ExpectedReview =
  | { readonly status: 'blocked'; readonly code: string; readonly skipped: readonly SkippedEntry[] }
  | {
      readonly status: 'assigned';
      readonly eligible: readonly EligibleEntry[];
      readonly skipped: readonly SkippedEntry[];
    };

type Verdict = { readonly disclosure: Disclosure } | { readonly cause: string };

function leadOf(author: AuthorFacts, facts: ReviewFacts): Lead {
  const own = facts.writtenBy.filter((entry) => entry.role === facts.role);
  const ofModel = own.find((entry) => 'model' in entry && entry.model === author.model);
  if (ofModel !== undefined) return { by: 'model', profiles: ofModel.profiles };
  const ofFamily = own.find((entry) => 'family' in entry && entry.family === author.family);
  if (ofFamily !== undefined) return { by: 'family', profiles: ofFamily.profiles };
  return { by: 'general', profiles: facts.general };
}

export function isSameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** The list that counts: the one every author of kind `author` leads to, else the general one. */
export function chosenList(facts: ReviewFacts): readonly string[] {
  const lists = facts.authors
    .filter((author) => author.kind === 'author')
    .map((author) => leadOf(author, facts).profiles);
  const [first] = lists;
  if (first === undefined) return facts.general;
  return lists.every((list) => isSameList(list, first)) ? first : facts.general;
}

function profileOf(models: readonly ProfileFacts[], id: string): ProfileFacts {
  const profile = models.find((candidate) => candidate.id === id);
  if (profile === undefined) throw new Error(`the configuration reader refuses ${id}`);
  return profile;
}

function isUnknownAuthor(author: AuthorFacts, models: readonly ProfileFacts[]): boolean {
  return (
    !models.some((profile) => profile.family === author.family) ||
    models.some((profile) => profile.model === author.model && profile.family !== author.family)
  );
}

function judgeByFamily(profile: ProfileFacts, facts: ReviewFacts): Verdict {
  const families = new Set(facts.authors.map((author) => author.family));
  if (!families.has(profile.family)) return { disclosure: null };
  if (facts.familyMode === 'cross-family' || families.size > 1) return { cause: 'family_shared' };
  return facts.authors.some((author) => author.model === profile.model)
    ? { cause: 'model_shared' }
    : { disclosure: 'same-family-review' };
}

function judgeByFirstReview(
  profile: ProfileFacts,
  list: readonly ProfileFacts[],
  firstModel: string,
): Verdict {
  const hasAnotherModel = list.some((entry) => entry.model !== firstModel);
  return hasAnotherModel && profile.model === firstModel
    ? { cause: 'first_review_model' }
    : { disclosure: null };
}

/** The answer an assignment must give when its commits, view and author set are bound. */
export function expectReview(facts: ReviewFacts): ExpectedReview {
  const refused = (code: string, skipped: readonly SkippedEntry[] = []): ExpectedReview => ({
    status: 'blocked',
    code,
    skipped,
  });
  const { authors, firstReview, models, policy } = facts;
  if (!authors.some((author) => author.kind === 'author')) return refused('author_missing');
  if (authors.some((author) => isUnknownAuthor(author, models))) return refused('author_unknown');
  if (policy === 'other-model' && firstReview === null) return refused('first_review_missing');

  const list = chosenList(facts).map((id) => profileOf(models, id));
  const unmarked: EligibleEntry[] = [];
  const marked: EligibleEntry[] = [];
  const skipped: SkippedEntry[] = [];
  for (const profile of list) {
    const verdict: Verdict =
      policy === 'other-family'
        ? judgeByFamily(profile, facts)
        : policy === 'other-model'
          ? judgeByFirstReview(profile, list, firstReview!.model)
          : { disclosure: null };
    if ('cause' in verdict) skipped.push({ profile: profile.id, cause: verdict.cause });
    else (verdict.disclosure === null ? unmarked : marked).push([profile.id, verdict.disclosure]);
  }
  const eligible = [...unmarked, ...marked];
  return eligible.length === 0
    ? refused('no_eligible_profile', skipped)
    : { status: 'assigned', eligible, skipped };
}

/** What a table must reach to say something about the choice, as far as these facts reach it. */
export function outcomesOf(facts: ReviewFacts): string[] {
  const expected = expectReview(facts);
  if (expected.status === 'blocked' && expected.code !== 'no_eligible_profile')
    return [expected.code];
  const list = chosenList(facts);
  const without = expectReview({ ...facts, writtenBy: [] });
  const authors = facts.authors.filter((author) => author.kind === 'author');
  const leads = authors.map((author) => leadOf(author, facts));
  const agreed = leads.every((lead) => isSameList(lead.profiles, leads[0]!.profiles));
  const by = (source: Lead['by']) => agreed && leads.some((lead) => lead.by === source);
  const chose = by('family') || by('model');
  const otherFamilyList = facts.writtenBy.some(
    (entry) =>
      entry.role === facts.role &&
      'family' in entry &&
      authors.some((author) => author.family === entry.family) &&
      !isSameList(entry.profiles, list),
  );
  const everyoneAsAuthor = facts.authors.map((author) => ({ ...author, kind: 'author' }));
  const reached: Readonly<Record<string, boolean>> = {
    [expected.status === 'blocked' ? expected.code : 'assigned']: true,
    'a family entry chose': by('family'),
    'a model entry chose': by('model'),
    'a model entry beat a family entry': by('model') && otherFamilyList,
    'an entry chose for authors of two models':
      chose && new Set(authors.map((author) => author.model)).size > 1,
    'the general list chose without an entry': agreed && !chose,
    'the general list chose because the authors disagree': !agreed,
    'a co-author or writer leads elsewhere': !isSameList(
      chosenList({ ...facts, authors: everyoneAsAuthor }),
      list,
    ),
    'an entry changed the answer': JSON.stringify(expected) !== JSON.stringify(without),
    'an entry ended without a reviewer the general list has':
      expected.status === 'blocked' && without.status === 'assigned',
    'an entry chose a marked reviewer':
      chose &&
      expected.status === 'assigned' &&
      expected.eligible.some(([, disclosure]) => disclosure !== null),
  };
  return Object.keys(reached).filter((outcome) => reached[outcome]);
}
