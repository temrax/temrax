import { createHash } from 'node:crypto';
import { viewUnits, type ReviewView } from '@temrax/router';
import type {
  ReviewContentKey,
  ReviewerProfile,
  ReviewUnit,
  Verdict,
  DeclaredAuthor,
} from '@temrax/schema/governance';
import type { Validity, StaleCause } from './verdict-types.ts';

export type ReviewContent = Omit<ReviewContentKey, 'profile'>;
export type ContentView = ReviewView;

export function reviewedFiles(
  view: ReviewView,
  judged: readonly string[],
  authored: readonly string[],
  order: string,
): ReviewContent {
  return { ...viewUnits(view, judged, authored), rules: view.rules, order };
}

export function contentKey(
  content: ReviewContent,
  used: ReviewerProfile['used'],
): ReviewContentKey {
  const { id, provider, family, model, effort } = used;
  const profile = createHash('sha256')
    .update(JSON.stringify([id, provider, family, model, effort]))
    .digest('hex');
  return { ...content, profile };
}

export function changedUnits(before: readonly ReviewUnit[], after: readonly ReviewUnit[]) {
  const prior = new Map(before.map((unit) => [unit.path, unit]));
  const changes = new Set<string>();
  for (const unit of after) {
    const was = prior.get(unit.path);
    if (!was || unit.base !== was.base || unit.candidate !== was.candidate) changes.add(unit.path);
    prior.delete(unit.path);
  }
  return [...changes, ...prior.keys()].sort();
}

/**
 * The pull request's own files whose entry differs between the reviewed head and the head now, with
 * their entries now. Each view starts at the merge base of its head, so its changes are the pull
 * request's own.
 */
export function correctedUnits(before: ContentView, now: ContentView): ReviewUnit[] {
  const own = [...new Set([...before.changes, ...now.changes].map(({ path }) => path))].sort();
  const entries = (view: ContentView) =>
    new Map(viewUnits(view, own, own).judged.map((unit) => [unit.path, unit]));
  const prior = entries(before);
  const current = entries(now);
  return own
    .map((path) => current.get(path) ?? { path, base: null, candidate: null })
    .filter(({ path, candidate }) => candidate !== (prior.get(path)?.candidate ?? null));
}

// A different reviewer is subject to the authors of the same work as well.
// Repository and pull identity are checked before combining attestations.
export function declaredFor(
  record: Verdict,
  records: readonly Verdict[],
  extra: readonly DeclaredAuthor[] = [],
): DeclaredAuthor[] {
  const authors = [...record.binding.authors, ...extra];
  if (record.schemaVersion === 4) {
    for (const other of records) {
      if (
        other === record ||
        other.schemaVersion !== 4 ||
        other.binding.repository !== record.binding.repository ||
        other.binding.pullRequest !== record.binding.pullRequest
      )
        continue;
      if (
        other.contentKey.order === record.contentKey.order &&
        changedUnits(record.contentKey.judged, other.contentKey.judged).length === 0
      )
        authors.push(...other.binding.authors);
    }
  }
  return [
    ...new Map(
      authors.map((author) => [JSON.stringify([author.kind, author.family, author.model]), author]),
    ).values(),
  ];
}

export function compareContent(
  role: string,
  before: ReviewContentKey,
  now: ReviewContentKey,
  pair: { baseMoved: boolean; headMoved: boolean },
): Validity {
  const changes = changedUnits(before.judged, now.judged);
  const imports = changedUnits(before.imports, now.imports);
  const reasons: StaleCause[] = [];
  if (before.rules !== now.rules || before.order !== now.order || before.profile !== now.profile)
    reasons.push({ code: 'view_changed', paths: now.judged.map((unit) => unit.path) });
  const paths = [...new Set([...changes, ...imports])].sort();
  if (paths.length) {
    if (pair.headMoved) reasons.push({ code: 'head_changed', paths });
    if (pair.baseMoved) reasons.push({ code: 'base_moved_in_view', paths });
    if (!pair.headMoved && !pair.baseMoved) reasons.push({ code: 'view_changed', paths });
  }
  if (!reasons.length) return { status: 'effective' };
  return {
    status: 'stale',
    reasons,
    delta: { role, paths: [...new Set(reasons.flatMap((r) => r.paths))].sort() },
  };
}
