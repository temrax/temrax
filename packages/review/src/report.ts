// The text of a review report (REQ-REVIEW-007, -008): what a reader sees on the pull request. The
// record keeps the fixed English identifiers; the report shows display labels in English or German
// (the glossary's displays). Records alone decide; nothing reads a report back. Pure;
// `docs/design/review-command.md` is the note.
import type { FamilyPolicy, FindingLevel } from '@temrax/core/config';
import type { FindingLine } from '@temrax/router';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import { verdictOutcome } from './outcome.ts';
import type { DomainAnswer, DomainBlockCode, VerdictOutcome } from './outcome.ts';

export type Locale = 'en' | 'de';
export const LOCALES: readonly Locale[] = ['en', 'de'];

export type ReportDisclosure = 'non-strict-read-review' | 'same-family-review';

interface Labels {
  readonly verdictTitle: string;
  readonly resultTitle: string;
  readonly verdict: Record<Verdict['verdictLine'], string>;
  readonly outcome: Record<VerdictOutcome, string>;
  readonly state: Record<RoleResult['state'], string>;
  readonly operation: Record<RoleResult['operation'], string>;
  readonly severity: Record<FindingLevel, string>;
  readonly readProfile: Record<Verdict['readProfile'], string>;
  readonly effect: Record<DomainAnswer['effectLevel'], string>;
  readonly disclosure: Record<ReportDisclosure, string>;
  readonly reason: Record<DomainBlockCode, string>;
  readonly field: {
    readonly role: string;
    readonly round: string;
    readonly headLimit: string;
    readonly pullRequest: string;
    readonly base: string;
    readonly head: string;
    readonly reviewer: string;
    readonly readProfile: string;
    readonly effect: string;
    readonly wouldBlock: string;
    readonly blocksFor: string;
    readonly findings: string;
    readonly toFix: string;
    readonly disclosures: string;
    readonly record: string;
    readonly none: string;
    readonly notKept: string;
  };
}

const LABELS: Readonly<Record<Locale, Labels>> = {
  en: {
    verdictTitle: 'Temrax review',
    resultTitle: 'Temrax role result',
    verdict: { 'VERDICT: APPROVE': 'approved', 'VERDICT: REQUEST_CHANGES': 'changes requested' },
    outcome: { approve: 'no fix needed', changes: 'fixes needed' },
    state: { finished: 'finished', owner_needed: 'owner needed', blocked: 'blocked' },
    operation: { qa: 'QA', role: 'role' },
    severity: { blocker: 'Blocker', major: 'Major', minor: 'Minor' },
    readProfile: { strict: 'strict', 'non-strict': 'non-strict' },
    effect: { observing: 'observing', required: 'required' },
    disclosure: {
      'non-strict-read-review': 'non-strict read review',
      'same-family-review': 'same-family review',
    },
    reason: {
      changes_required: 'changes required',
      state_owner_needed: 'owner needed',
      state_blocked: 'blocked',
      non_strict_unaccepted: 'non-strict read not allowed',
      rounds_exhausted: 'rounds exhausted',
    },
    field: {
      role: 'Role',
      round: 'round',
      headLimit: 'head limit',
      pullRequest: 'Pull request',
      base: 'Base',
      head: 'Head',
      reviewer: 'Reviewer',
      readProfile: 'Read profile',
      effect: 'Effect level',
      wouldBlock: 'would block',
      blocksFor: 'Blocks for',
      findings: 'Findings',
      toFix: 'to fix',
      disclosures: 'Disclosures',
      record: 'Record',
      none: 'none',
      notKept: 'The finding lines are not at hand for this report.',
    },
  },
  de: {
    verdictTitle: 'Temrax-Review',
    resultTitle: 'Temrax-Rollenergebnis',
    verdict: {
      'VERDICT: APPROVE': 'freigegeben',
      'VERDICT: REQUEST_CHANGES': 'Änderungen angefordert',
    },
    outcome: { approve: 'keine Korrektur nötig', changes: 'Korrekturen nötig' },
    state: { finished: 'fertig', owner_needed: 'Owner nötig', blocked: 'blockiert' },
    operation: { qa: 'QA', role: 'Rolle' },
    severity: { blocker: 'Blocker', major: 'schwerwiegend', minor: 'geringfügig' },
    readProfile: { strict: 'strikt', 'non-strict': 'nicht strikt' },
    effect: { observing: 'mitlaufend', required: 'Pflicht' },
    disclosure: {
      'non-strict-read-review': 'Review mit nicht striktem Lesen',
      'same-family-review': 'Review derselben Familie',
    },
    reason: {
      changes_required: 'Änderungen nötig',
      state_owner_needed: 'Owner nötig',
      state_blocked: 'blockiert',
      non_strict_unaccepted: 'nicht striktes Lesen nicht erlaubt',
      rounds_exhausted: 'Runden ausgeschöpft',
    },
    field: {
      role: 'Rolle',
      round: 'Runde',
      headLimit: 'Limit für PR-Stände',
      pullRequest: 'Pull Request',
      base: 'Basis',
      head: 'Head',
      reviewer: 'Reviewer',
      readProfile: 'Leseprofil',
      effect: 'Wirkstufe',
      wouldBlock: 'würde sperren',
      blocksFor: 'Sperrt wegen',
      findings: 'Befunde',
      toFix: 'zu beheben',
      disclosures: 'Offenlegungen',
      record: 'Record',
      none: 'keine',
      notKept: 'Die Befundzeilen liegen für diesen Bericht nicht vor.',
    },
  },
};

const SEVERITIES: readonly FindingLevel[] = ['blocker', 'major', 'minor'];

export interface ReportInput {
  readonly digest: string;
  readonly record: Verdict | RoleResult;
  /** The answer's finding lines; `null` when the answer is not at hand (a report from the record). */
  readonly findings: readonly FindingLine[] | null;
  readonly answer: DomainAnswer;
  readonly rounds: number;
  readonly fixLevels: readonly FindingLevel[];
  readonly disclosures: readonly ReportDisclosure[];
  readonly locale: Locale;
}

/**
 * The disclosures of a record: a non-strict read that counts, and a first review the explicit
 * single-family mode let a model of the authors' family make (the assignment's mark, read back from
 * the record and the role's policy).
 */
export function recordDisclosures(
  record: Verdict | RoleResult,
  standing: { readonly counts: boolean; readonly disclosure?: string | null },
  policy: FamilyPolicy | null,
): ReportDisclosure[] {
  const disclosures: ReportDisclosure[] = [];
  if (standing.counts && standing.disclosure === 'non-strict-read-review')
    disclosures.push('non-strict-read-review');
  if (
    record.kind === 'verdict' &&
    record.familyMode === 'single-family' &&
    policy === 'other-family' &&
    record.binding.authors.some((author) => author.family === record.profile.used.family)
  )
    disclosures.push('same-family-review');
  return disclosures;
}

// A line of the answer as one list item: control characters become spaces, a lone surrogate the
// replacement character, and surrounding space is dropped.
const CONTROL = /[\u0000-\u001f\u007f]/gu;
const item = (line: string) => `- ${line.toWellFormed().replace(CONTROL, ' ').trim()}`;

/** The report text: a heading with the outcome, the binding, the answer, the counts and findings. */
export function renderReport(input: ReportInput): string {
  const labels = LABELS[input.locale];
  const { record, answer } = input;
  const { binding, profile } = record;
  const field = labels.field;
  const title =
    record.kind === 'verdict'
      ? `${labels.verdictTitle}: ${labels.verdict[record.verdictLine]}; ${
          labels.outcome[verdictOutcome(record, input.fixLevels).outcome]
        }`
      : `${labels.resultTitle} (${labels.operation[record.operation]}): ${labels.state[record.state]}`;
  const effect =
    labels.effect[answer.effectLevel] + (answer.wouldBlock ? `; ${field.wouldBlock}` : '');
  const lines = [
    `## ${title}`,
    '',
    `- ${field.role}: ${binding.assignment.role}, ${field.round} ${binding.assignment.round}, ${field.headLimit} ${input.rounds}`,
    `- ${field.pullRequest}: ${binding.repository} ${binding.pullRequest}`,
    `- ${field.base}: ${binding.base}`,
    `- ${field.head}: ${binding.head}`,
    `- ${field.reviewer}: ${profile.used.id} (${profile.used.family}, ${profile.used.model}, ${profile.used.effort})`,
    `- ${field.readProfile}: ${labels.readProfile[record.readProfile]}`,
    `- ${field.effect}: ${effect}`,
    `- ${field.blocksFor}: ${
      answer.reasons.length === 0
        ? field.none
        : answer.reasons.map((reason) => labels.reason[reason]).join(', ')
    }`,
    `- ${field.disclosures}: ${
      input.disclosures.length === 0
        ? field.none
        : input.disclosures.map((disclosure) => labels.disclosure[disclosure]).join(', ')
    }`,
  ];
  if (record.kind === 'verdict') {
    const counts = SEVERITIES.map(
      (severity) => `${labels.severity[severity]} ${record.findings[severity]}`,
    ).join(', ');
    const toFix = SEVERITIES.filter((severity) => input.fixLevels.includes(severity))
      .map((severity) => labels.severity[severity])
      .join(', ');
    lines.push(`- ${field.findings}: ${counts} (${field.toFix}: ${toFix || field.none})`);
  }
  lines.push(`- ${field.record}: ${record.kind} ${input.digest}`);
  if (record.kind === 'verdict') {
    if (input.findings === null) lines.push('', field.notKept);
    else
      for (const severity of SEVERITIES) {
        const found = input.findings.filter((finding) => finding.severity === severity);
        if (found.length === 0) continue;
        lines.push('', `### ${labels.severity[severity]}`, '', ...found.map((f) => item(f.line)));
      }
  }
  return `${lines.join('\n')}\n`;
}
