import {
  ObserverEventRefusal,
  type EventContext,
  type ObserverEventV2,
} from './observer-event-types.ts';

function requireFact(condition: boolean): void {
  if (!condition) throw new ObserverEventRefusal('invalid_document');
}

function sameWidth(first: string, ...others: (string | null)[]): boolean {
  return others.every((id) => id === null || id.length === first.length);
}

const recordAdapters = new Set([
  'review-verdict',
  'role-result',
  'verify-result',
  'verify-step',
  'gate-local',
  'gate-queue',
  'git-merge',
]);

function checkRecordGap(event: Extract<ObserverEventV2, { kind: 'gap' }>): void {
  const {
    context,
    payload: { dimension, reason },
  } = event;
  requireFact(context.cut === undefined && context.session === undefined);
  requireFact(context.run === undefined || /^[0-9a-f]{64}$/u.test(context.run));
  requireFact(
    dimension === 'source' || (dimension === 'attribution' && reason === 'missing_source'),
  );
  requireFact(['invalid_record', 'unknown_format_version', 'missing_source'].includes(reason));
}

function hasContext(context: EventContext, ...fields: (keyof EventContext)[]): boolean {
  return (
    Object.keys(context).length === fields.length &&
    fields.every((field) => Object.hasOwn(context, field))
  );
}

function checkReview(event: Extract<ObserverEventV2, { kind: 'review_outcome' }>): void {
  const {
    context,
    source: { adapter, formatVersion },
    payload,
    occurredAt,
  } = event;
  requireFact(occurredAt === null);
  const { record, binding, round, profile, roleState } = payload;
  if (adapter === 'router-result') {
    requireFact(context.client === 'router' && (formatVersion === '1' || formatVersion === '3'));
    requireFact([record, binding, round, profile, roleState].every((value) => value === null));
    return;
  }
  requireFact(formatVersion === '1');
  requireFact(hasContext(context, 'delivery', 'role') && payload.status === 'finished');
  requireFact(record !== null && round !== null && profile !== null);
  requireFact(binding !== null && sameWidth(binding.head, binding.base));
  if (adapter === 'review-verdict')
    requireFact(payload.operation === 'review' && roleState === null);
  else
    requireFact(adapter === 'role-result' && payload.operation !== 'review' && roleState !== null);
}

function checkVerification(
  event: Extract<ObserverEventV2, { kind: 'verification_outcome' | 'verification_step' }>,
): void {
  const {
    context,
    source: { adapter, formatVersion },
    occurredAt,
  } = event;
  requireFact(hasContext(context, 'delivery', 'client') && context.client === 'verify');
  if (event.kind === 'verification_step') {
    requireFact(adapter === 'verify-step' && formatVersion === '1');
    requireFact((event.payload.origin === 'fresh') === (occurredAt !== null));
    return;
  }
  const { candidate, mode, gateValid, base, tree } = event.payload;
  requireFact(adapter === 'verify-result' && sameWidth(candidate, base, tree));
  if (formatVersion === 'recorded-1') requireFact(mode === null && occurredAt === null);
  else {
    requireFact(
      formatVersion === '1' &&
        (mode !== null || gateValid !== null) &&
        base !== null &&
        tree !== null &&
        occurredAt !== null,
    );
    requireFact(mode !== 'observing' || gateValid === null);
  }
}

function checkGate(
  event: Extract<ObserverEventV2, { kind: 'gate_reason' | 'gate_decision' }>,
): void {
  const {
    context,
    source: { adapter, formatVersion },
  } = event;
  const queue = adapter === 'gate-queue';
  requireFact(event.occurredAt === null && (queue || adapter === 'gate-local'));
  requireFact(formatVersion === (queue ? 'queue-run-1' : '1'));
  if (queue) {
    requireFact(hasContext(context, 'delivery', 'run') && /^[0-9a-f]{64}$/u.test(context.run!));
  } else requireFact(hasContext(context, 'delivery'));
  if (event.kind === 'gate_decision') {
    const { origin, subject, group } = event.payload;
    requireFact(
      (origin === 'queue') === queue && sameWidth(subject.head, subject.base, subject.tree, group),
    );
  }
}

function checkRouterStep(event: Extract<ObserverEventV2, { kind: 'router_step' }>): void {
  const { context, source, payload } = event;
  requireFact(source.adapter === 'router-job-record' && source.formatVersion === '2');
  requireFact(event.occurredAt === null && context.client === 'router');
  if (payload.step === 'probe_outcome') requireFact(!payload.passed || payload.outcome === null);
  else requireFact(payload.from !== payload.to);
}

/** Cross-field bindings of a structurally valid event. Record digests are verified at the source. */
export function checkVersion2(event: ObserverEventV2): void {
  const { source, context } = event;
  const structural = source.adapter === 'claude-transcript' || source.adapter === 'codex-rollout';
  if (structural) {
    requireFact(
      source.formatVersion === 'structure-1' ||
        (event.kind === 'gap' && source.formatVersion === null),
    );
    if (event.kind !== 'gap') {
      requireFact(context.session !== undefined);
      requireFact(
        context.client === (source.adapter === 'claude-transcript' ? 'claude-code' : 'codex'),
      );
    }
  } else requireFact(source.clientVersion === null);

  switch (event.kind) {
    case 'review_outcome':
      return checkReview(event);
    case 'verification_outcome':
    case 'verification_step':
      return checkVerification(event);
    case 'gate_decision':
    case 'gate_reason':
      return checkGate(event);
    case 'merge': {
      const { delivery, commit, base, tree } = event.payload;
      requireFact(source.adapter === 'git-merge' && source.formatVersion === 'git-1');
      requireFact(hasContext(context, 'delivery') && context.delivery === delivery);
      requireFact(event.occurredAt !== null && sameWidth(commit, base, tree));
      return;
    }
    case 'router_step':
      return checkRouterStep(event);
    case 'gap':
      if (recordAdapters.has(source.adapter)) checkRecordGap(event);
      return;
    case 'usage': {
      const { cacheWriteTiers, tokens } = event.payload;
      if (cacheWriteTiers !== null)
        requireFact(cacheWriteTiers.fiveMinutes + cacheWriteTiers.oneHour === tokens.cacheWrite);
      break;
    }
  }
  requireFact(!recordAdapters.has(source.adapter));
}
