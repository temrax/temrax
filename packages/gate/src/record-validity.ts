import type { EffectiveConfig } from '@temrax/core/config';
import { verdictValidity, type Validity } from '@temrax/review';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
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
    viewOf(pair: RecordPair): Promise<PairView>;
    changes(from: string, to: string): Promise<readonly string[]>;
  },
): Promise<Validity | Unavailable> {
  const { base, head } = record.binding;
  let step: Unavailable['step'] = 'view';
  try {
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
