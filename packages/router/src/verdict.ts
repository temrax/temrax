import type { ReportState } from '@temrax/schema';

export type Verdict = 'APPROVE' | 'REQUEST_CHANGES';

// How a review answer states its verdict. Only `line` may become a verdict line of the result; a
// prose verdict is recorded but never read as an approval, and a contradiction is never resolved.
export type VerdictReading =
  | { readonly kind: 'line'; readonly verdict: Verdict }
  | { readonly kind: 'prose'; readonly verdict: Verdict }
  | { readonly kind: 'contradictory' }
  | { readonly kind: 'missing' };

export interface FindingCounts {
  readonly blocker: number;
  readonly major: number;
  readonly minor: number;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;

// The lines of an answer outside fenced code blocks: a quoted contract or example inside a fence
// states no verdict and no finding.
function proseLines(text: string): string[] {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/u)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      continue;
    }
    kept.push(line);
  }
  return kept;
}

// The canonical line, as the contract asks for it: `VERDICT: APPROVE` or
// `VERDICT: REQUEST_CHANGES` and nothing else on the line, apart from emphasis around the tokens, a
// heading mark and a closing period. A verdict label with any further text is prose.
const CANONICAL =
  /^[ \t]*(?:#{1,6}[ \t]+)?[*_`]*VERDICT[*_`]*[ \t]*:[*_` \t]*(APPROVE|REQUEST_CHANGES)[*_` \t]*\.?[*_` \t]*$/u;
const LABEL =
  /^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+|>[ \t]*)?[*_`]*(?:final[ \t]+)?(?:verdict|decision|recommendation|result|outcome|conclusion|assessment|overall(?:[ \t]+(?:verdict|assessment|result))?)[*_`]*[ \t]*(?::|[ \t][-–—][ \t])[*_`" \t]*(.*)$/iu;
const PROSE_APPROVE =
  /^(?:approve|approved|approval|accept|accepted|pass|passed|lgtm)(?![\p{L}\p{N}_])/iu;
const PROSE_CHANGES =
  /^(?:request[ _-]changes|changes[ _-]requested|changes[ _-]required|needs[ _-]changes|reject|rejected|fail|failed)(?![\p{L}\p{N}_])/iu;
const BARE =
  /^[ \t]*(?:#{1,6}[ \t]+)?[*_`"]*(approve|approved|pass|passed|lgtm|request[ _-]changes|changes[ _-]requested|reject|rejected|fail|failed)[*_`"]*[ \t]*\.?[*_`"]*[ \t]*$/iu;
// Verdicts stated in a sentence, anywhere in a line. Negative forms are listed first and win: a
// sentence that withholds an approval is no approval.
const SENTENCE_CHANGES = [
  /\b(?:I|we)\s+(?:(?:would|will|must|hereby|therefore|thus|still|should|have\s+to|need\s+to)\s+)*(?:request(?:ing)?\s+changes|reject|block)\b/iu,
  /\b(?:I|we)\s+(?:(?:would|will|must|should|can|could|do|does)\s*)?(?:not|n't|cannot)\s+(?:yet\s+)?(?:approve|accept)\b/iu,
  /\b(?:do\s+not|don't|should\s+not|shouldn't|must\s+not|cannot|can't)\s+(?:yet\s+)?(?:be\s+)?merged?\b/iu,
  /\bnot\s+(?:yet\s+)?(?:ready|safe)\s+(?:to|for)\s+merg/iu,
  /(?<!\bno\s)\bchanges\s+(?:are\s+)?(?:requested|required)\b/iu,
];
const SENTENCE_APPROVE =
  /\b(?:I|we)\s+(?:(?:would|will|hereby|therefore|thus|can)\s+)*(?:approve|accept)\b(?!\s+(?:once|after|if|when|only))/iu;
// A blocker or major the reviewer marks in scope, in the contract's field form; the contract allows
// an approval only without one.
const SERIOUS_FINDING =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?FINDING(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\[?(?:blocker|major)\]?(?:\*\*|__)?\s*\|\s*in-scope\s*\|/iu;

function proseValue(value: string): Verdict | null {
  if (PROSE_APPROVE.test(value)) return 'APPROVE';
  if (PROSE_CHANGES.test(value)) return 'REQUEST_CHANGES';
  return null;
}

// Every verdict a non-canonical line states: by a label, as a bare value or in a sentence.
function proseVerdicts(line: string): Verdict[] {
  const found: Verdict[] = [];
  const labelled = LABEL.exec(line);
  const value = labelled ? proseValue(labelled[1]!) : null;
  if (value) found.push(value);
  const bare = BARE.exec(line);
  if (bare) found.push(proseValue(bare[1]!)!);
  if (SENTENCE_CHANGES.some((pattern) => pattern.test(line))) found.push('REQUEST_CHANGES');
  else if (SENTENCE_APPROVE.test(line)) found.push('APPROVE');
  return found;
}

// Reads the verdict of a review answer. Only a canonical line can become the verdict; every other
// verdict statement is prose. Two different canonical verdicts, a canonical verdict beside a
// different prose verdict, and an approval beside an in-scope blocker or major are contradictions.
export function parseVerdict(text: string | null): VerdictReading {
  const canonical = new Set<Verdict>();
  const prose = new Set<Verdict>();
  let serious = false;
  for (const line of proseLines(text ?? '')) {
    const strict = CANONICAL.exec(line);
    if (strict) {
      canonical.add(strict[1] as Verdict);
      continue;
    }
    if (SERIOUS_FINDING.test(line)) serious = true;
    for (const value of proseVerdicts(line)) prose.add(value);
  }
  if (canonical.size > 1) return { kind: 'contradictory' };
  if (canonical.size === 1) {
    const only = [...canonical][0]!;
    if ([...prose].some((value) => value !== only)) return { kind: 'contradictory' };
    if (only === 'APPROVE' && serious) return { kind: 'contradictory' };
    return { kind: 'line', verdict: only };
  }
  if (prose.size > 1) return { kind: 'contradictory' };
  if (prose.size === 1) return { kind: 'prose', verdict: [...prose][0]! };
  return { kind: 'missing' };
}

// A finding is either a line in the review contract's field form, `FINDING: <severity> | ...`, or
// a line that starts with its severity and names a location: a path with a line or line range, or
// an image file; bare, in backticks or as a Markdown link. A severity without a location
// ("Major: none", "## Majors", "1 blocker, 2 major") and `FINDING: none` are no finding.
const FIELD_FINDING =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?FINDING(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\[?(blocker|major|minor)\]?(?:\*\*|__)?\s*\|/iu;
const LOCATION =
  '(?:`[^\\s`]+(?::\\d+(?:-\\d+)?|\\.(?:png|jpe?g|webp))`|\\[[^\\s\\]]+(?::\\d+(?:-\\d+)?|\\.(?:png|jpe?g|webp))\\]\\([^\\s)]+\\)|[^\\s`]+(?::\\d+(?:-\\d+)?|\\.(?:png|jpe?g|webp),?))';
const FINDING = new RegExp(
  `^\\s*(?:(?:[-*+]|\\d{1,3}[.)])\\s+)?(?:\\*\\*|__)?\\[?(blocker|major|minor)\\]?(?:\\*\\*|__)?:?\\s+${LOCATION}(?=\\s|$)`,
  'iu',
);

export function countFindings(text: string | null): FindingCounts {
  const counts = { blocker: 0, major: 0, minor: 0 };
  for (const line of proseLines(text ?? '')) {
    const severity = (FIELD_FINDING.exec(line) ?? FINDING.exec(line))?.[1]?.toLowerCase() as
      keyof FindingCounts | undefined;
    if (severity) counts[severity] += 1;
  }
  return counts;
}

const REPORT_STATE =
  /^[ \t]*[*_`]*(?:(?:[Ss]tate|[Ss]tatus|[Rr]eport state)[*_`]*[ \t]*:[*_` \t]*)?(finished|owner_needed|blocked)(?![\p{L}\p{N}_])/u;

// The report state of a QA or role answer is its first line, alone; a leading blank line is no
// state, and a state further down is no state either.
export function parseReportState(text: string | null): ReportState | null {
  const first = (text ?? '').split(/\r?\n/u)[0]!;
  return (REPORT_STATE.exec(first)?.[1] as ReportState | undefined) ?? null;
}
