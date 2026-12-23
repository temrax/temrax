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
// Every other verdict statement is a signal. An approval stands only when no signal differs from
// it, so the signals are collected generously: the canonical tokens anywhere, a verdict label at
// the line start or (for the unambiguous labels) anywhere in the line, a bare value line, and
// sentences from a closed list. Inline code and the contract's finding lines carry no signal.
const TOKENS = /(?<![\p{L}\p{N}_])(APPROVE|REQUEST_CHANGES)(?![\p{L}\p{N}_])/gu;
const LABEL_START =
  /^[ \t]*(?:#{1,6}[ \t]+|[-*+][ \t]+|>[ \t]*)?[*_`]*(?:final[ \t]+)?(?:verdict|decision|recommendation|result|outcome|conclusion|assessment|overall(?:[ \t]+(?:verdict|assessment|result))?)[*_`]*[ \t]*(?::|[ \t][-–—][ \t])[*_`" \t]*(.*)$/iu;
// The value is read by lookahead, so a second label inside it is found as well.
const LABEL_ANY =
  /(?<![\p{L}\p{N}_])(?:verdict|decision|recommendation|conclusion|assessment)[*_`]*[ \t]*(?::|[ \t][-–—][ \t])[*_`" \t]*(?=([^\n]*))/giu;
const PROSE_APPROVE =
  /^(?:approve|approved|approval|accept|accepted|pass|passed|lgtm)(?![\p{L}\p{N}_])/iu;
const PROSE_CHANGES =
  /^(?:request[ _-]changes|changes[ _-]requested|changes[ _-]required|needs[ _-]changes|reject|rejected|fail|failed)(?![\p{L}\p{N}_])/iu;
const BARE =
  /^[ \t]*(?:#{1,6}[ \t]+)?[*_`"]*(approve|approved|pass|passed|lgtm|request[ _-]changes|changes[ _-]requested|reject|rejected|fail|failed)[*_`"]*[ \t]*\.?[*_`"]*[ \t]*$/iu;
const NEGATION =
  "(?:not|cannot|can[ \\t]+not|can['’]t|won['’]t|wouldn['’]t|don['’]t|doesn['’]t|couldn['’]t|shouldn['’]t|mustn['’]t)";
// A negator earlier in the same clause turns a phrase off ("no further changes are required", "we
// don't need to request changes"). A clause ends at a punctuation mark or a contrasting
// conjunction, so "no tests failed, but changes are required" keeps its signal.
const NEGATOR =
  "(?:no|not|without|never|nothing|cannot|(?:do|does|did|is|are|was|were|wo|would|ca|could|should|must|need|has|have)n['’]t)";
const SAME_CLAUSE = '(?:(?!\\b(?:but|however|although|though|yet|whereas|while)\\b)[^.;:!?,])*';
const UNNEGATED = `(?<!\\b${NEGATOR}\\b${SAME_CLAUSE})`;
// Negative forms win over positive ones in the same line only by adding their own signal: a line
// with both gives both, which is a contradiction.
const SENTENCE_CHANGES = [
  /\b(?:I|we)\s+(?:(?:would|will|must|hereby|therefore|thus|still|should|have\s+to|need\s+to)\s+)*(?:request(?:ing)?\s+changes|reject|block)\b/iu,
  new RegExp(
    `\\b(?:I|we)\\s+(?:(?:would|will|must|should|can|could|do|does|still)\\s+)*${NEGATION}\\s+(?:yet\\s+)?(?:approve|accept|sign\\s+off)\\b`,
    'iu',
  ),
  new RegExp(
    `\\b(?:${NEGATION}|must\\s+not|should\\s+not|do\\s+not)\\s+(?:yet\\s+)?(?:be\\s+)?merged?\\b`,
    'iu',
  ),
  /\bnot\s+(?:yet\s+)?(?:ready|safe)\s+(?:to|for)\s+merg/iu,
  new RegExp(
    `${UNNEGATED}\\bchanges\\s+(?:are\\s+|were\\s+|is\\s+)?(?:requested|required|needed)\\b`,
    'iu',
  ),
  new RegExp(`${UNNEGATED}\\brequest(?:ing|ed)?\\s+changes\\b`, 'iu'),
];
const SENTENCE_APPROVE =
  /\b(?:I|we)\s+(?:(?:would|will|hereby|therefore|thus|can)\s+)*(?:approve|accept)\b(?!\s+(?:once|after|if|when|only))/iu;
// A blocker or major the reviewer marks in scope, in the contract's field form; the contract allows
// an approval only without one.
const SERIOUS_FINDING =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?FINDING(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\[?(?:blocker|major)\]?(?:\*\*|__)?\s*\|\s*in-scope\s*\|/iu;
const FINDING_LINE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?FINDING(?:\*\*|__)?\s*:/iu;
// A code span opens and closes with backtick runs of the same length, as in CommonMark, so a span
// in double backticks may hold single ones.
const INLINE_CODE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu;

function proseValue(value: string): Verdict | null {
  if (PROSE_APPROVE.test(value)) return 'APPROVE';
  if (PROSE_CHANGES.test(value)) return 'REQUEST_CHANGES';
  return null;
}

// Every verdict signal of a non-canonical line.
function proseVerdicts(raw: string): Verdict[] {
  const line = raw.replace(INLINE_CODE, ' ');
  const found: Verdict[] = [];
  for (const token of line.matchAll(TOKENS)) found.push(token[1] as Verdict);
  const values = [LABEL_START.exec(line)?.[1], ...[...line.matchAll(LABEL_ANY)].map((m) => m[1])];
  for (const value of values) {
    const verdict = value === undefined ? null : proseValue(value);
    if (verdict) found.push(verdict);
  }
  const bare = BARE.exec(line);
  if (bare) found.push(proseValue(bare[1]!)!);
  if (SENTENCE_CHANGES.some((pattern) => pattern.test(line))) found.push('REQUEST_CHANGES');
  if (SENTENCE_APPROVE.test(line)) found.push('APPROVE');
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
    if (FINDING_LINE.test(line)) continue;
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

export type Severity = keyof FindingCounts;

/** One finding of an answer: its severity and its line as the answer wrote it. */
export interface FindingLine {
  readonly severity: Severity;
  readonly line: string;
}

// Every finding of an answer in answer order, read by the rule above; a report lists them.
export function findingLines(text: string | null): FindingLine[] {
  const found: FindingLine[] = [];
  for (const line of proseLines(text ?? '')) {
    const severity = (FIELD_FINDING.exec(line) ?? FINDING.exec(line))?.[1]?.toLowerCase() as
      Severity | undefined;
    if (severity) found.push({ severity, line });
  }
  return found;
}

export function countFindings(text: string | null): FindingCounts {
  const counts = { blocker: 0, major: 0, minor: 0 };
  for (const { severity } of findingLines(text)) counts[severity] += 1;
  return counts;
}

/** What a call that needs a state asks for. `parseReportState` reads it. */
export const STATE_FORMAT = `## Answer format

The first line of the answer is its state, before any heading and outside any code block. It is
exactly one of these three lines:
State: finished
State: owner_needed
State: blocked
The answer itself follows after a blank line. An example:

State: finished

# Plan for the login page
...
`;

const STATE = /(finished|owner_needed|blocked)(?![\p{L}\p{N}_])/u;
const LABEL = /(?:[Ss]tate|[Ss]tatus|[Rr]eport state)[*_`]*[ \t]*:[*_` \t]*/u;
const FIRST_LINE = new RegExp(`^[ \\t]*[*_\`]*(?:${LABEL.source})?${STATE.source}(.*)$`, 'u');
/** Below the first line only a statement counts: the state ends its line or a sentence there. */
const LABELLED = new RegExp(
  `^ {0,3}[*_\`]*${LABEL.source}${STATE.source}(?=[*_\`"']*\\s*(?:[.,;:!\u2013\u2014-]|$))(.*)$`,
  'u',
);
/**
 * Another state is stated by every line that begins with a labelled one, however it goes on, also in a
 * heading, a list or a quotation. A question too many costs one call, a wrong `finished` more.
 */
const MARKS = /(?:(?:#{1,6}|[-*+>]|[0-9]{1,3}[.)])[ \t]+)*/u;
const BEGINS = new RegExp(`^ {0,3}${MARKS.source}[*_\`]*${LABEL.source}${STATE.source}(.*)$`, 'iu');
/** Only after `Status:` a word can follow that makes it a property, such as in "blocked jobs". */
const PROPERTY = new RegExp(
  `^ {0,3}${MARKS.source}[*_\`]*status[*_\`]*[ \\t]*:[*_\` \\t]*${STATE.source}[*_\`"']*\\s+[\\p{L}\\p{N}]`,
  'iu',
);
/** The rest of a line that lists the possible states and names none: two more, or one at its end. */
const NEXT = `(?:[^\\p{L}\\p{N}]*(?:(?:or|and)[^\\p{L}\\p{N}]+)?${STATE.source})`;
const LISTED = new RegExp(`^${NEXT}(?:${NEXT}|[^\\p{L}\\p{N}]*$)`, 'u');
/** A further statement in the rest of a line. */
const FURTHER = new RegExp(`(?<![\\p{L}\\p{N}_])${LABEL.source}${STATE.source}`, 'gu');
const HEADING = /^ {0,3}#{1,6}[ \t]+\S/u;

/** Every state that a line states; none for one that lists the possible states. */
function statesIn(form: RegExp, line: string | undefined): readonly ReportState[] {
  const [, state, rest = ''] = form.exec(line ?? '') ?? [];
  if (state === undefined || LISTED.test(rest)) return [];
  return [state, ...[...rest.matchAll(FURTHER)].map(([, further]) => further!)].map(
    (stated) => stated.toLowerCase() as ReportState,
  );
}

// The report state of a QA or role answer is its first line. An answer that opens with a heading
// may state it with its label on the next line that is not blank. A leading blank line, a state
// further down, a list of the possible states and two different states are no state.
export function parseReportState(text: string | null): ReportState | null {
  const [first = '', ...rest] = (text ?? '').split(/\r?\n/u);
  const opening = HEADING.test(first)
    ? statesIn(
        LABELLED,
        rest.find((line) => line.trim() !== ''),
      )
    : statesIn(FIRST_LINE, first);
  const [state = null] = opening;
  const stated = proseLines(text ?? '').flatMap((line) =>
    PROPERTY.test(line) ? [] : statesIn(BEGINS, line),
  );
  return [...opening, ...stated].some((other) => other !== state) ? null : state;
}
