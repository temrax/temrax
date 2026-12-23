// The gate's report (REQ-GATE-008, -019): a decision record as English Markdown, with every
// disclosure and what it means. Command omissions come from the bound base and diff.
import type { Disclosure, GateDecision } from '@temrax/schema/governance';
import type { CommandSelection } from '@temrax/verify';

const outcomes: Readonly<Record<GateDecision['decision'], string>> = {
  merge: 'merge',
  block: 'block',
  'would-merge': 'would merge',
  'would-block': 'would block',
};

const meanings: Readonly<Record<Disclosure, string>> = {
  'observing-no-merge-guarantee':
    '**Observing: no merge guarantee.** The gate is observing. It records what it would decide, ' +
    'and nothing may merge on this decision.',
  'same-family-review':
    '**Same-family review.** A counted first code review came from the model family of the ' +
    'authors under the configured single-family mode, a weaker guarantee than a review from ' +
    'another family.',
  'non-strict-read-review':
    '**Non-strict read review.** A counted review ran under the explicitly allowed non-strict ' +
    'read profile, for which the data release of the strict profile is not guaranteed.',
};

const code = (text: string) => '`' + text + '`';
const listOr = (items: readonly string[], none: string) =>
  items.length === 0 ? [none] : items.map((item) => `- ${item}`);

/** The report of the decision record `decision`, stored under `digest`. */
export function renderGateReport(
  decision: GateDecision,
  digest: string,
  skipped: CommandSelection['skipped'] = [],
): string {
  const { subject, inputs, required } = decision;
  const reasons = decision.reasons.map((reason) => {
    const parts = [
      reason.role === null ? null : `role ${code(reason.role)}`,
      reason.surface === null ? null : `surface ${code(reason.surface)}`,
      reason.record === null ? null : `record ${code(reason.record)}`,
    ].filter((part) => part !== null);
    return parts.length === 0 ? code(reason.code) : `${code(reason.code)}: ${parts.join(', ')}`;
  });
  const assignments = required.assignments.map((assignment) => {
    const bases = [
      assignment.paths ? 'a path class' : null,
      assignment.tags.length > 0 ? `tags ${assignment.tags.map(code).join(', ')}` : null,
    ].filter((part) => part !== null);
    return `${code(assignment.role)}, needed by ${bases.join(' and ')}`;
  });
  const digests = (name: string, list: readonly string[]) =>
    `- ${name}: ${list.length === 0 ? 'none' : list.map(code).join(', ')}`;
  return [
    `# Gate decision: ${outcomes[decision.decision]}`,
    '',
    `- Effect level: ${decision.effectLevel}`,
    `- Repository: ${code(subject.repository)}, pull request ${subject.pullRequest}`,
    `- Base: ${code(subject.base)}`,
    `- Head: ${code(subject.head)}`,
    `- Merge tree: ${code(subject.tree)}`,
    `- Decision record: ${code(digest)}`,
    '',
    '## Disclosures',
    '',
    ...listOr(
      decision.disclosures.map((disclosure) => meanings[disclosure]),
      'None.',
    ),
    '',
    '## Reasons',
    '',
    ...listOr(reasons, 'None.'),
    '',
    '## Required',
    '',
    ...listOr(assignments, 'No assignment.'),
    `- Acceptances: ${required.acceptances.length === 0 ? 'none' : required.acceptances.map(code).join(', ')}`,
    '',
    '## Inputs',
    '',
    `- Contract: ${code(inputs.contract)}`,
    `- Configuration: ${code(inputs.configuration)}`,
    `- Diff: ${code(inputs.diff)}`,
    `- Verify: ${inputs.verify === null ? 'none' : code(inputs.verify)}`,
    ...skipped.map(({ name, reason }) => `- Skipped ${code(name)}. ${reason}`),
    digests('Verdicts', inputs.verdicts),
    digests('Results', inputs.results),
    digests('Acceptances', inputs.acceptances),
    '',
  ].join('\n');
}
