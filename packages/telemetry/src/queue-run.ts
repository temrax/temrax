import { isDeepStrictEqual } from 'node:util';
import type { TelemetryRecord } from '@temrax/core/observation';
import {
  governanceRecordDigest,
  parseRecordTips,
  type GateDecision,
} from '@temrax/schema/governance';
import { pseudonym } from './event-line.ts';
import { decisionOf, gateLines } from './governance-record.ts';
import {
  checkRecord,
  exactObject,
  gitId,
  numberedVersion,
  recordLimit,
  recordSource,
} from './record-source.ts';
import { isCountToken, isPlainObject, readJsonObject, type JsonRecord } from './record.ts';

const format = 'queue-run-1';
// The configured ref form applies to empty stores too, omitted from the recorded tips.
const publishedRef =
  /^(?=.{6,255}$)(?!.*\.lock(?:\/|$))refs\/(?!(?:heads|tags|remotes|notes)\/)(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/){0,15}[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const keys =
  'command subcommand exit outcome repository run base group pullRequest head tree entry content records contract decision verify reasons views judgements';

function positive(json: JsonRecord, holder: Record<string, unknown>, key: string) {
  const value = holder[key];
  checkRecord(
    typeof value === 'number' && value > 0 && isCountToken(json.numberToken(holder, key)),
  );
  return value;
}

function currentEntry(json: JsonRecord, read: unknown, decision: GateDecision) {
  exactObject(read, 'outcome entry');
  const { entry } = read;
  exactObject(entry, 'entry pull head');
  checkRecord(
    read.outcome === 'current' &&
      typeof entry.entry === 'string' &&
      /^[A-Za-z0-9_=-]{1,100}$/u.test(entry.entry) &&
      entry.head === decision.subject.head &&
      positive(json, entry, 'pull') === decision.subject.pullRequest,
  );
  return entry.entry;
}

function checkRecords(json: JsonRecord, records: unknown, repository: string) {
  exactObject(records, 'tips counts recorded');
  const { tips, counts, recorded } = records;
  checkRecord(Array.isArray(tips) && isPlainObject(counts));
  const published = parseRecordTips(JSON.stringify(recorded));
  checkRecord(
    published.repository === repository &&
      isPlainObject(recorded) &&
      positive(json, recorded, 'schemaVersion') === 1,
  );
  const refs = new Set<string>();
  for (const tip of tips) {
    exactObject(tip, 'ref commit');
    checkRecord(
      typeof tip.ref === 'string' &&
        publishedRef.test(tip.ref) &&
        !refs.has(tip.ref) &&
        isCountToken(json.numberToken(counts, tip.ref)) &&
        (tip.commit === null || (typeof tip.commit === 'string' && gitId.test(tip.commit))),
    );
    refs.add(tip.ref);
  }
  const present = tips
    .filter((tip) => tip.commit !== null)
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  checkRecord(
    Object.keys(counts).length === refs.size && isDeepStrictEqual(published.tips, present),
  );
}

function checkVerify(verify: unknown) {
  if (verify === null) return;
  checkRecord(isPlainObject(verify));
  switch (verify.status) {
    case 'failed':
      return exactObject(verify, 'status');
    case 'verified':
      exactObject(verify, 'status green');
      return checkRecord(typeof verify.green === 'string' && /^[0-9a-f]{64}$/u.test(verify.green));
    case 'refused':
      exactObject(verify, 'status code');
      return checkRecord(typeof verify.code === 'string');
    case 'confirmation_stale':
      exactObject(verify, 'status detail');
      return checkRecord(typeof verify.detail === 'string');
    case 'growth_blocked':
      exactObject(verify, 'status reason');
      return checkRecord(typeof verify.reason === 'string');
    default:
      checkRecord(false);
  }
}

function checkViews(json: JsonRecord, views: unknown) {
  checkRecord(Array.isArray(views));
  for (const view of views) {
    exactObject(view, 'record base head step cause class operation helper');
    checkRecord(
      typeof view.record === 'string' &&
        /^[0-9a-f]{64}$/u.test(view.record) &&
        typeof view.base === 'string' &&
        gitId.test(view.base) &&
        typeof view.head === 'string' &&
        gitId.test(view.head) &&
        typeof view.step === 'string' &&
        ['view', 'base_changes', 'head_changes'].includes(view.step) &&
        typeof view.cause === 'string' &&
        typeof view.class === 'string' &&
        (view.operation === null || typeof view.operation === 'string'),
    );
    const { helper } = view;
    if (helper === null) continue;
    exactObject(helper, 'call program code status signal');
    checkRecord(
      typeof helper.call === 'string' &&
        typeof helper.program === 'string' &&
        [helper.code, helper.signal].every(
          (value) => value === null || typeof value === 'string',
        ) &&
        (helper.status === null || isCountToken(json.numberToken(helper, 'status'))),
    );
  }
}

function checkReport(json: JsonRecord, decision: GateDecision) {
  const { content, records, verify, views, reasons, outcome, exit } = json.document;
  exactObject(content, 'kind rule product');
  const paths = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((path) => typeof path === 'string');
  checkRecord(paths(content.rule) && paths(content.product));
  const kind = content.rule.length
    ? content.product.length
      ? 'mixed'
      : 'rule'
    : content.product.length
      ? 'product'
      : 'none';
  checkRecord(
    content.kind === kind &&
      isDeepStrictEqual(
        reasons,
        kind === 'mixed'
          ? [
              {
                code: 'mixed_rule_change',
                detail: { rule: content.rule, product: content.product },
              },
            ]
          : [],
      ),
  );
  const blocked =
    kind === 'mixed' || decision.decision === 'block' || decision.decision === 'would-block';
  checkRecord(
    outcome === (blocked ? 'blocked' : 'passed') &&
      exit === (blocked ? 1 : 0) &&
      isCountToken(json.numberToken(json.document, 'exit')) &&
      positive(json, json.document, 'judgements') <= 3,
  );
  checkRecords(json, records, decision.subject.repository);
  checkVerify(verify);
  checkViews(json, views);
}

/** Both entry reads and the decision must name the same reviewed head on the same base. */
export function queueBinding(record: TelemetryRecord, paired: TelemetryRecord) {
  const json = readJsonObject(record, recordLimit);
  const body = json.document;
  exactObject(body, keys);
  const decision = decisionOf(paired);
  const { repository, pullRequest, base, head, tree } = decision.subject;
  const { run, group, entry } = body;
  exactObject(run, 'id attempt');
  exactObject(entry, 'first last');
  checkRecord(
    body.command === 'gate' &&
      body.subcommand === 'queue-run' &&
      body.repository === repository &&
      positive(json, body, 'pullRequest') === pullRequest &&
      body.head === head &&
      body.base === base &&
      body.contract === decision.inputs.contract &&
      typeof group === 'string' &&
      gitId.test(group) &&
      group.length === head.length &&
      isDeepStrictEqual(body.tree, { group: tree, merge: tree }) &&
      currentEntry(json, entry.first, decision) === currentEntry(json, entry.last, decision),
  );
  const { effectLevel, reasons, disclosures, required } = decision;
  checkRecord(
    isDeepStrictEqual(body.decision, {
      decision: decision.decision,
      effectLevel,
      digest: governanceRecordDigest(decision),
      reasons,
      disclosures,
      required,
    }),
  );
  checkReport(json, decision);
  return {
    decision,
    group,
    attempt: positive(json, run, 'attempt'),
    run: pseudonym(
      'queue-run',
      pseudonym('repository', repository),
      String(positive(json, run, 'id')),
    ),
  };
}

/** Only the unnumbered wrapper paired with decision v1 is queue-run-1. */
export function queueGateSourceFor(paired: TelemetryRecord) {
  return recordSource(
    'gate-queue',
    format,
    (record, frame) => {
      const binding = queueBinding(record, paired);
      checkRecord(frame.telemetry.context.run === binding.run);
      return gateLines(frame, binding.decision, binding);
    },
    (record) => {
      const wrapper = numberedVersion(record);
      if (wrapper !== null) return wrapper;
      const version = numberedVersion(paired);
      return version === '1' ? format : version;
    },
  );
}
