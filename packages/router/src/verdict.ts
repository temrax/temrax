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
const HEADING = /^ {0,3}#{1,6}[ \t]+\S/u;
/** It opens a code block, and what stands behind it is the name of its language. */
const CODE = /^[ \t]*(?:`{3,}|~{3,})/u;

// What speaks against the opening line is read generously, because a question too many costs one call
// and a wrong `finished` more. A line is taken as its words and colons there. So neither capitals nor
// any marks of a list, a quotation, a link or emphasis hide a statement.

interface Token {
  readonly text: string;
  /** What stands between it and the one before. */
  readonly signs: string;
}

const TAGS =
  /<\/?(?:a|b|strong|i|em|u|p|br|span|code|div|li|mark|small|h[1-6])(?:\s[^<>]*)?\/?>|&nbsp;/giu;

/** The address of a link. */
const ADDRESS = /\](?:\([^()\s]*(?:\s+"[^"]*")?\)|\[[^[\]\s]*\])/gu;
/** A remark or the mark of a footnote between a label and its colon. */
const REMARK = /(stat(?:e|us)[^\p{L}\p{N}:()[\]]*)(?:\([^():]*\)|\[[^[\]:]*\])/giu;

function tokensOf(line: string): readonly Token[] {
  const text = line
    .replace(TAGS, ' ')
    .replace(ADDRESS, ']')
    .replace(REMARK, '$1')
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .toLowerCase();
  let end = 0;
  return [...text.matchAll(/\p{L}+|\p{N}+|:/gu)].map((found) => {
    const signs = text.slice(end, found.index);
    end = found.index + found[0].length;
    return { text: found[0], signs };
  });
}

interface Statement {
  readonly state: ReportState;
  /** The token behind it. */
  readonly end: number;
}

function stateAt(tokens: readonly Token[], at: number): Statement | null {
  const text = tokens[at]?.text;
  if (text === 'finished' || text === 'blocked') return { state: text, end: at + 1 };
  return text === 'owner' && tokens[at + 1]?.text === 'needed'
    ? { state: 'owner_needed', end: at + 2 }
    : null;
}

const isLabel = (token: Token | undefined) => token?.text === 'state' || token?.text === 'status';

function statementAt(tokens: readonly Token[], at: number): Statement | null {
  return isLabel(tokens[at]) && tokens[at + 1]?.text === ':' ? stateAt(tokens, at + 2) : null;
}

/** Every labelled state from the token `from` on. */
const statementsFrom = (tokens: readonly Token[], from: number): readonly ReportState[] =>
  tokens.flatMap((_, at) => (at < from ? [] : (statementAt(tokens, at)?.state ?? [])));

const namesAll = (tokens: readonly Token[]) =>
  new Set(tokens.flatMap((_, at) => stateAt(tokens, at)?.state ?? [])).size === 3;

/** What can stand in front of the label: a number, a letter, the mark of a task or one of these. */
const LEAD = /^(?:\p{N}+|\p{L}|report|final|overall|current)$/u;

/** The states of a line that begins with a labelled one; none for a row of a table. */
function statesOf(line: string): readonly ReportState[] {
  if (/^[\s>]*\|/u.test(line)) return [];
  const tokens = tokensOf(line);
  let start = 0;
  while (LEAD.test(tokens[start]?.text ?? '')) start += 1;
  const first = statementAt(tokens, start);
  if (first === null) return [];
  const next = tokens[first.end];
  // Behind `Status:` a plain word makes the state a property, such as in "blocked jobs".
  const isProperty =
    tokens[start]!.text === 'status' &&
    next !== undefined &&
    next.text !== ':' &&
    /^\s+$/u.test(next.signs);
  // The instruction itself lists the three in this order.
  const isList = first.state === 'finished' && namesAll(tokens);
  return [...(isProperty || isList ? [] : [first.state]), ...statementsFrom(tokens, first.end)];
}

const isJoint = (token: Token | undefined) => /^(?:or|and|oder|und)$/u.test(token?.text ?? '');

/** The states that stand next to each other from the first token on, and the token behind them. */
function runOf(tokens: readonly Token[]) {
  const states: ReportState[] = [];
  let end = 0;
  for (;;) {
    const next = stateAt(tokens, end);
    if (next !== null) states.push(next.state);
    else if (!isJoint(tokens[end])) return { states, end };
    end = next?.end ?? end + 1;
  }
}

/** The tokens of a line on which nothing but states stands. */
function onlyStates(line: string): readonly Token[] {
  const tokens = tokensOf(line);
  return runOf(tokens).end === tokens.length ? tokens : [];
}

/**
 * Whether `rest`, the opening line behind its state, takes the state back: it goes on with another
 * state, labels another one or names all three, also together with the two lines `below` it.
 */
function takesBack(state: ReportState, rest: string, below: readonly string[]): boolean {
  const tokens = tokensOf(rest);
  return (
    namesAll([...tokensOf(state), ...tokens, ...below.flatMap(onlyStates)]) ||
    [...runOf(tokens).states, ...statementsFrom(tokens, 0)].some((other) => other !== state)
  );
}

/** A tab goes to the next column that four divides. */
function untabbed(line: string): string {
  let column = 0;
  return line.replace(/[^]/gu, (sign) => {
    const text = sign === '\t' ? ' '.repeat(4 - (column % 4)) : sign;
    column += text.length;
    return text;
  });
}

/** What stands in front of a text: blanks and the marks of lists and quotations. */
const MARGIN = /^(?:[ >]*(?:[-*+]|[0-9]{1,9}[.)]) )*[ >]*/u;
/** The marks that open a code block, behind its margin. */
const FENCED = /^(?:`{3,}(?=[^`]*$)|~{3,})/u;
const CLOSES = /^([ >]*)(`{3,}|~{3,})\s*$/u;

// Where a block ends can be read in more than one way: at the marks that close it, or at such marks with
// anything behind them. A line that leaves the list or the quotation of its block may end it, too, and
// from there on one reading takes nothing for code. Only what is code in every reading states nothing.
const READINGS = [
  { closes: CLOSES, canLeave: false },
  { closes: CLOSES, canLeave: true },
  { closes: /^([ >]*)(`{3,}|~{3,})/u, canLeave: false },
] as const;

interface Block {
  readonly at: number;
  readonly margin: string;
  readonly marks: string;
  /** How far in the marks that close it can stand. */
  readonly limit: number;
}

/** Which lines are code in one reading. A block that nothing closes is none. */
function fencedIn(lines: readonly string[], { closes, canLeave }: (typeof READINGS)[number]) {
  const code = new Set<number>();
  let open: Block | null = null;
  // Where the text of the current item of a list begins. What stands more than three blanks behind it
  // opens nothing and goes on with the text above it. So does a list that begins with another number
  // than 1, unless a blank line comes first.
  let [item, gap] = [0, false];
  for (const [at, line] of lines.entries()) {
    if (open === null) {
      const before: string = MARGIN.exec(line)![0];
      const margin: string = before.replace(/[^ >]/gu, ' ');
      const goesOn = item === 0 && !gap && /^[ >]*(?!1[.)])[0-9]/u.test(before);
      gap = line.trim() === '';
      if (gap || goesOn || /^[ >]*/u.exec(before)![0].length > item + 3) continue;
      if (margin !== before) item = margin.length;
      else if (margin.length < item) item = 0;
      const marks = FENCED.exec(line.slice(before.length))?.[0];
      if (marks !== undefined && margin.length <= item + 3)
        open = { at, margin, marks, limit: item + 3 };
      continue;
    }
    if (canLeave && !line.startsWith(open.margin) && !open.margin.startsWith(line.trimEnd()))
      return code;
    const [, before = '', marks = ''] = closes.exec(line) ?? [];
    if (!marks.startsWith(open.marks) || before.length > open.limit) continue;
    if (before.replaceAll(' ', '') !== open.margin.replaceAll(' ', '')) continue;
    for (let inside = open.at; inside <= at; inside += 1) code.add(inside);
    open = null;
  }
  return code;
}

/** It begins like an item of a list or a quotation. */
const ITEM = /^ *(?:[-*+>•]|\p{N})/u;

/** The code blocks by indentation: behind a blank line and below text that is in no list. */
function indentedIn(lines: readonly string[]) {
  const code = new Set<number>();
  let [listed, gap] = [false, false];
  for (const [at, line] of lines.entries()) {
    if (line.trim() === '') gap = true;
    else if (!line.startsWith('    ')) {
      // A line right below an item belongs to it, wherever it begins.
      listed = ITEM.test(line) || line.startsWith(' ') || (listed && !gap);
      gap = false;
    } else if (gap && !listed && !ITEM.test(line)) code.add(at);
  }
  return code;
}

// The report state of a QA or role answer is its first line. An answer that opens with a heading
// may state it with its label on the next line that is not blank. A leading blank line, a state
// further down, a list of the possible states and two different states are no state.
export function parseReportState(text: string | null): ReportState | null {
  const lines = (text ?? '').split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/u);
  const below = HEADING.test(lines[0]!);
  const place = below ? lines.findIndex((line, at) => at > 0 && line.trim() !== '') : 0;
  const opening = lines[place] ?? '';
  const [, state, rest = ''] =
    (CODE.test(opening) ? null : (below ? LABELLED : FIRST_LINE).exec(opening)) ?? [];
  if (state === undefined) return null;
  const own = state as ReportState;
  if (takesBack(own, rest, lines.slice(place + 1, place + 3))) return null;
  const flat = lines.map(untabbed);
  const readings = READINGS.map((reading) => fencedIn(flat, reading));
  const indented = indentedIn(flat);
  const prose = lines.filter(
    (_, at) => !indented.has(at) && !readings.every((code) => code.has(at)),
  );
  return prose.flatMap(statesOf).every((other) => other === own) ? own : null;
}
