import type { EffectiveConfig } from '@temrax/core/config';
import { protectedImport, sameRequiredPaths } from './required.ts';
import { reviewContent } from './review-content.ts';
import type { ContractHead } from '@temrax/schema/verify';
import {
  compareContent,
  contentKey,
  type ContentView,
  verdictValidity,
  type Validity,
} from '@temrax/review';
import type { ReviewContentKey, RoleResult, Verdict } from '@temrax/schema/governance';
import { failureOf, type ValidityFailure } from './validity-failure.ts';

interface Pair {
  readonly base: string;
  readonly head: string;
}

export interface RecordPair extends Pair {
  readonly provider: string;
  readonly operation: 'review' | RoleResult['operation'];
}

/** The view hash and the released paths on either side, sorted. */
export interface PairView {
  readonly review?: ContentView;
  readonly sha256: string;
  readonly paths: readonly string[];
}

export type ViewReader = (pair: RecordPair, config: EffectiveConfig) => Promise<PairView>;

/** One judgement has one fixed base configuration and one release per provider at most. */
export function cachedViews(read: ViewReader, config: EffectiveConfig) {
  const views = new Map<string, Promise<PairView>>();
  return (pair: RecordPair) => {
    const { base, head, provider, operation } = pair;
    const key = JSON.stringify([base, head, provider, operation]);
    let view = views.get(key);
    if (view === undefined) {
      view = Promise.resolve().then(() => read(pair, config));
      views.set(key, view);
    }
    return view;
  };
}

interface Unavailable {
  readonly status: 'unknown';
  readonly step: 'view' | 'base_changes' | 'head_changes';
  readonly failure: ValidityFailure;
}

/** Gate and review check the same stored pair, even when the pull request has moved. */
export async function recordValidity(
  record: Verdict | RoleResult,
  subject: Pair,
  sources: {
    content?: {
      readonly config: EffectiveConfig;
      configAt(base: string): Promise<EffectiveConfig>;
      readonly contract: ContractHead | null;
      readonly merge?: string;
      readonly authored?: readonly string[] | null;
    };
    viewOf(pair: RecordPair): Promise<PairView>;
    changes(from: string, to: string): Promise<readonly string[]>;
  },
): Promise<Validity | Unavailable> {
  const { base, head } = record.binding;
  let step: Unavailable['step'] = 'view';
  try {
    const context = sources.content;
    const role = record.binding.assignment.role;
    if (record.kind === 'verdict' && context) {
      const { config, contract } = context;
      if (!contract) throw new Error('review contract unavailable');
      const used = record.profile.used;
      const pair = { provider: used.provider, operation: 'review' as const };
      let original = record.schemaVersion === 4 ? record.contentKey : null;
      if (!original) {
        // Old records have no content projection. First authenticate their exact historical
        // release, then project it. A missing pair cannot be substituted with the current one.
        const previous = await sources.viewOf({ ...pair, base, head });
        const checked = verdictValidity(record, {
          base,
          head,
          view: previous,
          baseChanges: [],
          headChanges: [],
        });
        if (checked.status === 'stale') return checked;
        if (!previous.review || previous.review.base !== base || previous.review.candidate !== head)
          throw new Error('historical review unavailable');
        original = contentKey(reviewContent(previous.review, config, role, contract), used);
      }
      // Removing a configured profile is a known change. A replacement may
      // review a disjoint refresh, just as after a change to an import.
      const profile = config.models.find((model) => model.id === used.id);
      if (!profile) {
        // The retired profile has no current projection. Empty delta forces the
        // full changed scope, including new files. Only an unchanged head may
        // use the disjoint refresh exception.
        const paths: string[] = [];
        return {
          status: 'stale',
          reasons: [
            ...(subject.head === head ? [] : [{ code: 'head_changed' as const, paths }]),
            { code: subject.base === base ? 'view_changed' : 'base_moved_in_view', paths },
          ],
          delta: { role, paths },
        };
      }
      const current = await sources.viewOf({
        ...pair,
        base: subject.base,
        head: context.merge ?? subject.head,
      });
      if (
        !current.review ||
        current.review.base !== subject.base ||
        current.review.candidate !== (context.merge ?? subject.head)
      )
        throw new Error('review content unavailable');
      const key = contentKey(
        reviewContent(current.review, config, role, contract, context.authored),
        profile,
      );
      if (base !== subject.base && !sameRequiredPaths(await context.configAt(base), config)) {
        const paths = key.judged.map((unit) => unit.path);
        return {
          status: 'stale',
          reasons: [{ code: 'base_moved_in_view', paths }],
          delta: { role, paths },
        };
      }
      // Keep the released view and stored key intact. Only v4 carries both import projections.
      const comparable = (value: ReviewContentKey) =>
        record.schemaVersion === 4
          ? {
              ...value,
              imports: value.imports.filter(
                (unit) => unit.base !== unit.candidate || protectedImport(config, unit.path),
              ),
            }
          : value;
      return compareContent(role, comparable(original), comparable(key), {
        headMoved: subject.head !== head,
        baseMoved: subject.base !== base,
      });
    }
    if (record.kind === 'verdict' && record.schemaVersion === 4)
      throw new Error('review content unavailable');
    const view = await sources.viewOf({
      base,
      head,
      provider: record.profile.used.provider,
      operation: record.kind === 'verdict' ? 'review' : record.operation,
    });
    step = 'base_changes';
    const baseChanges = await sources.changes(base, subject.base);
    step = 'head_changes';
    const headChanges = await sources.changes(head, subject.head);
    return verdictValidity(record, {
      base: subject.base,
      head: subject.head,
      view,
      baseChanges,
      headChanges,
    });
  } catch (error) {
    return { status: 'unknown', step, failure: failureOf(error) };
  }
}
