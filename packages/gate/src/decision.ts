// The decision (REQ-GATE-008, -019) and its record (REQ-GATE-001, REQ-CORE-012): the effect level of
// the base turns a judgement into `merge`/`block` or, observing, `would-merge`/`would-block` with
// the disclosure that the merge guarantee does not hold. The record holds no time, so a replay of
// the same inputs gives the same text and digest. `docs/design/gate.md` is the note.
import type { Disclosure, GateDecision } from '@temrax/schema/governance';
import { canonicalJson, sha256 } from '@temrax/verify';
import type { Judgement, Subject } from './types.ts';

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export type EffectLevel = GateDecision['effectLevel'];

/** The digests the record names beside the judgement's. */
export interface DecisionInputs {
  /** The delivery's contract digest. */
  readonly contract: string;
  /** SHA-256 of the base configuration's bytes. */
  readonly configuration: string;
  /** `diffDigest(changed)`. */
  readonly diff: string;
}

export interface DecisionRecordInput {
  readonly judgement: Judgement;
  /** The base configuration's `mergeGovernance.gate.effectLevel`. */
  readonly effectLevel: EffectLevel;
  readonly subject: Subject;
  readonly inputs: DecisionInputs;
}

/** SHA-256 of the canonical JSON text of the changed paths: the record's `diff` input. */
export function diffDigest(changed: readonly string[]): string {
  return sha256(canonicalJson([...changed]));
}

/** The decision record of a judgement under an effect level. Pure. */
export function decisionRecord(input: DecisionRecordInput): GateDecision {
  const { judgement, effectLevel, subject, inputs } = input;
  const observing = effectLevel === 'observing';
  const decision = observing
    ? judgement.open
      ? 'would-merge'
      : 'would-block'
    : judgement.open
      ? 'merge'
      : 'block';
  const disclosures: Disclosure[] = [...judgement.disclosures];
  // An observing gate says what it would do; nothing may merge on it.
  if (observing) disclosures.push('observing-no-merge-guarantee');
  return {
    schemaVersion: 1,
    kind: 'gate-decision',
    decision,
    effectLevel,
    subject: {
      repository: subject.repository,
      pullRequest: subject.pullRequest,
      base: subject.base,
      head: subject.head,
      tree: subject.tree,
    },
    inputs: {
      contract: inputs.contract,
      configuration: inputs.configuration,
      diff: inputs.diff,
      verify: judgement.verify,
      verdicts: [...judgement.counted.verdicts],
      results: [...judgement.counted.results],
      acceptances: [...judgement.counted.acceptances],
    },
    required: {
      assignments: judgement.required.assignments.map((assignment) => ({
        role: assignment.role,
        paths: assignment.paths,
        tags: [...assignment.tags],
      })),
      acceptances: [...judgement.required.acceptances],
    },
    disclosures: [...new Set(disclosures)].sort(byString),
    reasons: judgement.reasons.map((entry) => ({
      code: entry.code,
      role: entry.role,
      surface: entry.surface,
      record: entry.record,
    })),
  };
}
