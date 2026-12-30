// Closed-list detection of hardcoded literal criterion values in reporting positions.
// Does not parse languages; forms outside the list stay documented limits in docs/delivery/gaps.md.

const MAX_CALL_NEWLINES = 19; // At most 20 lines from opening '(' to matching ')'.
const BARE_VALUE = /^(?:-?\d+(?:\.\d+)?|true|false|True|False)$/u;
const FORMAT_PLACEHOLDER = /^(?:%(?:ll?[duix]|z[du]|[sdiufgv])(?:%n)?|\{0?\})$/u;
const FORMAT_CALL_NAMES: ReadonlySet<string> = new Set([
  'fprintf',
  'printf',
  'Fprintf',
  'sprintf',
  'format',
  'Format',
  'writeln!',
  'write!',
]);

const NON_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.rst',
  '.adoc',
  '.asciidoc',
  '.org',
  '.tex',
  '.rtf',
  '.man',
  '.txt',
  '.snap',
  '.jsonc',
  '.json5',
  '.jsonl',
  '.ndjson',
  '.xml',
  '.csv',
  '.tsv',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.properties',
  '.html',
  '.htm',
  '.xhtml',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.svg',
  '.lock',
  '.sum',
  '.sql',
  '.graphql',
  '.gql',
  '.proto',
]);

const PROOF_LINE_ONLY_EXTENSIONS: ReadonlySet<string> = new Set([
  '.json',
  '.yaml',
  '.yml',
  '.toml',
]);

const PATH_FIRST_DATA_SECOND: ReadonlySet<string> = new Set([
  'appendFileSync',
  'writeFileSync',
  'appendFile',
  'writeFile',
  'AppendAllText',
  'WriteAllText',
  'file_put_contents',
  'writeString',
]);

const HANDLE_FIRST_PAYLOAD_REST: ReadonlySet<string> = new Set([
  'fprintf',
  'Fprintln',
  'Fprintf',
  'Fprint',
  'writeln!',
  'write!',
]);

const DATA_FIRST_ONLY: ReadonlySet<string> = new Set([
  'fputs',
  'write_text',
  'write_all',
  'writeAsStringSync',
  'writeAsString',
  'WriteLine',
  'WriteString',
  'appendText',
  'writeText',
]);

const NON_CODE_BASENAMES: ReadonlySet<string> = new Set([
  'readme',
  'changelog',
  'license',
  'licence',
  'notice',
  'copying',
]);

const HOOK_CALL_PATTERN = /\b(Attr|record_property|publishEntry|annotate)\s*\(/gu;
const SUBTEST_CALL_PATTERN = /\.\s*test\s*\(/gu;
const REPORT_CALL_PATTERN =
  /\b(appendFileSync|writeFileSync|appendFile|writeFile|write_text|write_all|writeString|writeAsStringSync|writeAsString|AppendAllText|WriteAllText|WriteLine|WriteString|appendText|writeText|file_put_contents|fwrite|fprintf|fputs|Fprintln|Fprintf|Fprint|println|printf|writeln!?|write!?|puts|print|Write)\s*\(/gu;
const STREAM_PATTERN = /<</gu;
const ECHO_PATTERN = /\becho[ \t]+/gu;
const RUBY_WRITE_PATTERN = /\.\s*(?:write|puts|print)[ \t]+(?=['"`])/gu;

interface GrepHunk {
  readonly path: string;
  readonly text: string;
}

interface StringToken {
  readonly start: number;
  readonly end: number;
  readonly quote: "'" | '"' | '`';
  readonly body: string;
  readonly raw: boolean;
  readonly verbatim: boolean;
  readonly interpolated: boolean;
  readonly multiline: boolean;
  readonly triple: boolean;
}

interface TextSegment {
  readonly type: 'text';
  readonly value: string;
}

interface InterpSegment {
  readonly type: 'interp';
  readonly kind: 'brace' | 'dollar' | 'hash' | 'swift';
  readonly expr: string;
}

type LineSegment = TextSegment | InterpSegment;

interface LogicalLine {
  readonly segments: readonly LineSegment[];
  readonly hasNewline: boolean;
}

interface ScannedCode {
  readonly cleaned: string;
  readonly strings: readonly StringToken[];
}

interface Span {
  readonly start: number;
  readonly end: number;
}

interface EnclosingCall {
  readonly name: string;
  readonly open: number;
  readonly close: number;
}

type MatchOutcome = 'fixed' | 'computed' | 'none';

/** ASCII space trimming matching `packages/cli/src/commands/values.ts`. */
function trimSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (value[start] === ' ') start++;
  while (end > start && value[end - 1] === ' ') end--;
  return value.slice(start, end);
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase();
}

function extensionOf(base: string): string {
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

function isExcludedPath(path: string): boolean {
  const base = baseNameOf(path);
  if (base === 'cmakelists.txt') return false;
  if (NON_CODE_BASENAMES.has(base) || base === '.env' || base.startsWith('.env.')) return true;
  return NON_CODE_EXTENSIONS.has(extensionOf(base));
}

function isProofLineOnlyPath(path: string): boolean {
  return PROOF_LINE_ONLY_EXTENSIONS.has(extensionOf(baseNameOf(path)));
}

/** Extract script text from `.json`/`.yaml`/`.yml`/`.toml` lines that mention `TEMRAX_PROOF`. */
function unwrapProofConfigLine(line: string, isJson: boolean): readonly string[] {
  const expanded: string[] = [];
  if (isJson) {
    for (const match of line.matchAll(/"(?:\\.|[^"\\])*"/gu)) {
      if (!match[0].includes('TEMRAX_PROOF')) continue;
      try {
        const parsed: unknown = JSON.parse(match[0]);
        if (typeof parsed === 'string') expanded.push(parsed);
      } catch {
        // Not a valid JSON string literal; fall back to the raw line below.
      }
    }
  }
  const sources = expanded.length > 0 ? expanded : [line];
  const results: string[] = [];
  for (const text of sources) {
    results.push(text);
    // Unwrap inline script flags like `node -e "..."` or `python -c "..."` in config commands.
    for (const flag of text.matchAll(/(?:^|\s)-(?:e|c)\s+(?=['"`])/gu)) {
      const token = scanStringAt(text, flag.index + flag[0].length);
      if (!token) continue;
      const decoded = token.quote === '"' ? token.body.replace(/\\(["\\$`])/gu, '$1') : token.body;
      if (decoded.includes('TEMRAX_PROOF')) results.push(decoded);
    }
  }
  return results;
}

function parseGrepHunks(output: string, commit: string): readonly GrepHunk[] {
  const prefix = commit + ':';
  const hunks: GrepHunk[] = [];
  let currentPath = '';
  let lastLine = -1;
  let lines: string[] = [];

  const flush = () => {
    if (!lines.length || isExcludedPath(currentPath)) {
      lines = [];
      return;
    }
    if (isProofLineOnlyPath(currentPath)) {
      const isJson = extensionOf(baseNameOf(currentPath)) === '.json';
      const proofLines = lines
        .filter((line) => line.includes('TEMRAX_PROOF'))
        .flatMap((line) => unwrapProofConfigLine(line, isJson));
      if (proofLines.length) hunks.push({ path: currentPath, text: proofLines.join('\n') });
    } else {
      hunks.push({ path: currentPath, text: lines.join('\n') });
    }
    lines = [];
  };

  for (const raw of output.split('\n')) {
    const first = raw.indexOf('\0');
    if (first < 0) continue;
    const second = raw.indexOf('\0', first + 1);
    if (second < 0) continue;
    if (!raw.startsWith(prefix)) continue;
    const path = raw.slice(prefix.length, first);
    const lineNumber = Number(raw.slice(first + 1, second));
    if (!Number.isInteger(lineNumber) || lineNumber < 1) continue;
    const content = raw.endsWith('\r') ? raw.slice(second + 1, -1) : raw.slice(second + 1);
    if (path !== currentPath || lineNumber !== lastLine + 1) {
      flush();
      currentPath = path;
    }
    lines.push(content);
    lastLine = lineNumber;
  }
  flush();
  return hunks;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\w$]/u.test(ch);
}

function blankPreservingNewlines(text: string): string {
  return text.replace(/[^\n]/gu, ' ');
}

function detectStringPrefix(
  source: string,
  quotePos: number,
  quote: "'" | '"' | '`',
): {
  readonly prefixStart: number;
  readonly raw: boolean;
  readonly verbatim: boolean;
  readonly interpolated: boolean;
} {
  if (quote === '`') {
    if (
      quotePos >= 10 &&
      source.slice(quotePos - 10, quotePos) === 'String.raw' &&
      !isIdentChar(source[quotePos - 11])
    )
      return { prefixStart: quotePos - 10, raw: true, verbatim: false, interpolated: false };
    return { prefixStart: quotePos, raw: false, verbatim: false, interpolated: false };
  }
  if (quote === '"') {
    const two = quotePos >= 2 ? source.slice(quotePos - 2, quotePos) : '';
    if (two === '$@' || two === '@$')
      return { prefixStart: quotePos - 2, raw: false, verbatim: true, interpolated: true };
    const one = quotePos >= 1 ? source[quotePos - 1] : '';
    if (one === '@')
      return { prefixStart: quotePos - 1, raw: false, verbatim: true, interpolated: false };
    if (one === '$')
      return { prefixStart: quotePos - 1, raw: false, verbatim: false, interpolated: true };
  }
  // Up to two ASCII prefix letters (Python f/r/b/u, Scala s, Rust b/r) when standalone.
  let start = quotePos;
  while (start > 0 && quotePos - start < 2 && /[a-zA-Z]/u.test(source[start - 1]!)) start--;
  if (start < quotePos && !isIdentChar(source[start - 1])) {
    const prefix = source.slice(start, quotePos).toLowerCase();
    if (/^(?:[frbu]|fr|rf|br|rb|s)$/u.test(prefix)) {
      return {
        prefixStart: start,
        raw: prefix.includes('r'),
        verbatim: false,
        interpolated: prefix.includes('f'),
      };
    }
  }
  return { prefixStart: quotePos, raw: false, verbatim: false, interpolated: false };
}

/** Scan a balanced `{...}` or `(...)` interpolation span inside a string literal. */
function scanBalancedInterp(
  source: string,
  openIndex: number,
  openChar: '{' | '(',
  closeChar: '}' | ')',
  allowNewline: boolean,
): number {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '\n' && !allowNewline) return -1;
    if (ch === "'" || ch === '"' || ch === '`') {
      const inner = scanStringAt(source, i);
      if (!inner) return -1;
      i = inner.end - 1;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function scanStringAt(source: string, quotePos: number): StringToken | null {
  const quote = source[quotePos];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  const { prefixStart, raw, verbatim, interpolated } = detectStringPrefix(source, quotePos, quote);
  const triple =
    (quote === '"' || quote === "'") &&
    source[quotePos + 1] === quote &&
    source[quotePos + 2] === quote;
  const multiline = quote === '`' || verbatim || triple;

  if (triple) {
    const closeSeq = quote + quote + quote;
    let i = quotePos + 3;
    while (i < source.length) {
      if (source[i] === '\\' && !raw) {
        i += 2;
        continue;
      }
      if (source.startsWith(closeSeq, i)) {
        return {
          start: prefixStart,
          end: i + 3,
          quote,
          body: source.slice(quotePos + 3, i),
          raw,
          verbatim: false,
          interpolated,
          multiline: true,
          triple: true,
        };
      }
      i++;
    }
    return null;
  }

  if (verbatim) {
    let i = quotePos + 1;
    while (i < source.length) {
      const ch = source[i]!;
      if (interpolated && ch === '{') {
        if (source[i + 1] === '{') {
          i += 2;
          continue;
        }
        const next = scanBalancedInterp(source, i, '{', '}', true);
        if (next > i) {
          i = next;
          continue;
        }
      }
      if (ch === '"') {
        if (source[i + 1] === '"') {
          i += 2;
          continue;
        }
        return {
          start: prefixStart,
          end: i + 1,
          quote,
          body: source.slice(quotePos + 1, i),
          raw: false,
          verbatim: true,
          interpolated,
          multiline: true,
          triple: false,
        };
      }
      i++;
    }
    return null;
  }

  let i = quotePos + 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '\n' && !multiline) return null;
    if (ch === '\\') {
      if (quote === '"' && !raw && source[i + 1] === '(') {
        const next = scanBalancedInterp(source, i + 1, '(', ')', false);
        if (next > i + 1) {
          i = next;
          continue;
        }
      }
      i += 2;
      continue;
    }
    if (ch === '$' && source[i + 1] === '{') {
      const next = scanBalancedInterp(source, i + 1, '{', '}', multiline);
      if (next > i + 1) {
        i = next;
        continue;
      }
    }
    if (quote === '"' && ch === '#' && source[i + 1] === '{') {
      const next = scanBalancedInterp(source, i + 1, '{', '}', false);
      if (next > i + 1) {
        i = next;
        continue;
      }
    }
    if (interpolated && ch === '{') {
      if (source[i + 1] === '{') {
        i += 2;
        continue;
      }
      const next = scanBalancedInterp(source, i, '{', '}', multiline);
      if (next > i) {
        i = next;
        continue;
      }
    }
    if (ch === quote) {
      return {
        start: prefixStart,
        end: i + 1,
        quote,
        body: source.slice(quotePos + 1, i),
        raw,
        verbatim: false,
        interpolated,
        multiline,
        triple: false,
      };
    }
    i++;
  }
  return null;
}

/** Strip line and block comments outside strings while keeping indices and newlines intact. */
function scanCode(source: string): ScannedCode {
  const strings: StringToken[] = [];
  const out: string[] = [];
  let seenBlockOpen = false;
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const token = scanStringAt(source, i);
      if (token) {
        strings.push(token);
        out.push(source.slice(i, token.end));
        i = token.end;
        continue;
      }
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      const end = nl < 0 ? source.length : nl;
      out.push(' '.repeat(end - i));
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      seenBlockOpen = true;
      const close = source.indexOf('*/', i + 2);
      const end = close < 0 ? source.length : close + 2;
      out.push(blankPreservingNewlines(source.slice(i, end)));
      i = end;
      continue;
    }
    if (
      !seenBlockOpen &&
      ch === '*' &&
      source[i + 1] === '/' &&
      /^(?:[ \t]*\*[^\n]*\n)*[ \t]*\*\/$/u.test(source.slice(0, i + 2))
    ) {
      // Hunk started inside a long block comment whose opening `/*` was above the context window.
      const replaced = blankPreservingNewlines(source.slice(0, i + 2));
      out.length = 0;
      strings.length = 0;
      out.push(replaced);
      i += 2;
      continue;
    }
    if (ch === '#' && source[i - 1] !== '.' && source[i + 1] !== '[' && source[i + 1] !== '!') {
      const nl = source.indexOf('\n', i);
      const end = nl < 0 ? source.length : nl;
      out.push(' '.repeat(end - i));
      i = end;
      continue;
    }
    out.push(ch);
    i++;
  }

  return { cleaned: out.join(''), strings };
}

function isInsideAny(pos: number, spans: readonly Span[]): boolean {
  for (const span of spans) {
    if (pos >= span.start && pos < span.end) return true;
  }
  return false;
}

/** Find matching bracket up to `maxNewlines` lines away, skipping strings. */
function findMatchingBracket(
  source: string,
  openIndex: number,
  openChar: '(' | '{' | '[',
  closeChar: ')' | '}' | ']',
  maxNewlines = MAX_CALL_NEWLINES,
): number {
  let depth = 0;
  let newlines = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '\n') {
      newlines++;
      if (newlines > maxNewlines) return -1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const token = scanStringAt(source, i);
      if (token) {
        for (let k = i; k < token.end; k++) {
          if (source[k] === '\n') {
            newlines++;
            if (newlines > maxNewlines) return -1;
          }
        }
        i = token.end - 1;
        continue;
      }
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split top-level comma-separated arguments inside `(...)`, ignoring a trailing comma. */
function splitArguments(argsText: string): readonly string[] {
  const result: string[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let start = 0;
  for (let i = 0; i < argsText.length; i++) {
    const ch = argsText[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const token = scanStringAt(argsText, i);
      if (token) {
        i = token.end - 1;
        continue;
      }
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      result.push(argsText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argsText.slice(start).trim();
  if (tail.length > 0) result.push(tail);
  return result;
}

function scanWholeStringLiteral(expr: string): StringToken | null {
  const trimmed = expr.trim();
  if (!trimmed) return null;
  let quotePos = -1;
  for (let i = 0; i < trimmed.length && i <= 10; i++) {
    const ch = trimmed[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      quotePos = i;
      break;
    }
  }
  if (quotePos < 0) return null;
  const token = scanStringAt(trimmed, quotePos);
  return token && token.start === 0 && token.end === trimmed.length ? token : null;
}

/** Decode a string token into logical lines, keeping interpolation expressions separate. */
function splitLogicalLines(token: StringToken): readonly LogicalLine[] {
  const lines: LogicalLine[] = [];
  let segments: LineSegment[] = [];
  let text = '';
  const body = token.body;

  const pushText = () => {
    if (text.length > 0) {
      segments.push({ type: 'text', value: text });
      text = '';
    }
  };

  const finishLine = (hasNewline: boolean) => {
    pushText();
    lines.push({ segments, hasNewline });
    segments = [];
  };

  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (token.multiline && (ch === '\n' || (ch === '\r' && body[i + 1] === '\n'))) {
      finishLine(true);
      i += ch === '\r' ? 2 : 1;
      continue;
    }
    if (token.verbatim) {
      if (token.interpolated && ch === '{') {
        if (body[i + 1] === '{') {
          text += '{';
          i += 2;
          continue;
        }
        const end = scanBalancedInterp(body, i, '{', '}', true);
        if (end > i) {
          pushText();
          segments.push({ type: 'interp', kind: 'brace', expr: body.slice(i + 1, end - 1) });
          i = end;
          continue;
        }
      }
      if (ch === '"' && body[i + 1] === '"') {
        text += '"';
        i += 2;
        continue;
      }
      text += ch;
      i++;
      continue;
    }
    if (ch === '\\') {
      if (token.raw) {
        if (body[i + 1] === token.quote) {
          text += token.quote;
          i += 2;
          continue;
        }
        text += '\\';
        i++;
        continue;
      }
      const next = body[i + 1];
      if (next === undefined) {
        text += '\\';
        i++;
        continue;
      }
      if (token.quote === '"' && next === '(') {
        const end = scanBalancedInterp(body, i + 1, '(', ')', false);
        if (end > i + 1) {
          pushText();
          segments.push({ type: 'interp', kind: 'swift', expr: body.slice(i + 2, end - 1) });
          i = end;
          continue;
        }
      }
      if (next === 'n') {
        finishLine(true);
        i += 2;
        continue;
      }
      if (next === 'r' && body[i + 2] === '\\' && body[i + 3] === 'n') {
        finishLine(true);
        i += 4;
        continue;
      }
      if (next === 'r') text += '\r';
      else if (next === 't') text += '\t';
      else if (next === '\\' || next === "'" || next === '"' || next === '`') text += next;
      else text += '\\' + next;
      i += 2;
      continue;
    }
    if (ch === '$' && body[i + 1] === '{') {
      const end = scanBalancedInterp(body, i + 1, '{', '}', token.multiline);
      if (end > i + 1) {
        pushText();
        segments.push({ type: 'interp', kind: 'dollar', expr: body.slice(i + 2, end - 1) });
        i = end;
        continue;
      }
    }
    if (token.quote === '"' && ch === '#' && body[i + 1] === '{') {
      const end = scanBalancedInterp(body, i + 1, '{', '}', false);
      if (end > i + 1) {
        pushText();
        segments.push({ type: 'interp', kind: 'hash', expr: body.slice(i + 2, end - 1) });
        i = end;
        continue;
      }
    }
    if (token.interpolated && ch === '{') {
      if (body[i + 1] === '{') {
        text += '{';
        i += 2;
        continue;
      }
      const end = scanBalancedInterp(body, i, '{', '}', token.multiline);
      if (end > i) {
        pushText();
        segments.push({ type: 'interp', kind: 'brace', expr: body.slice(i + 1, end - 1) });
        i = end;
        continue;
      }
    }
    text += ch;
    i++;
  }
  if (text.length > 0 || segments.length > 0 || lines.length === 0) finishLine(false);
  return lines;
}

function exactStringEquals(expr: string, target: string): boolean {
  const token = scanWholeStringLiteral(expr);
  if (!token) return false;
  const lines = splitLogicalLines(token);
  if (lines.length !== 1 || lines[0]!.hasNewline) return false;
  const segs = lines[0]!.segments;
  return segs.length === 1 && segs[0]!.type === 'text' && segs[0]!.value === target;
}

function stringTokenMatchesValue(
  token: StringToken,
  expected: string,
  bare: boolean,
  parensUsed: boolean,
  wrapperUsed: boolean,
): boolean {
  const lines = splitLogicalLines(token);
  if (lines.length !== 1 || lines[0]!.hasNewline) return false;
  const segs = trimSegmentSpaces(lines[0]!.segments);
  if (segs.length === 0) return expected === '';
  if (segs.length === 1 && segs[0]!.type === 'text') return segs[0]!.value === expected;
  if (segs.length === 1 && segs[0]!.type === 'interp')
    return isClosedFixedExpr(segs[0]!.expr, expected, bare, parensUsed, wrapperUsed);
  return false;
}

function trimSegmentSpaces(segments: readonly LineSegment[]): readonly LineSegment[] {
  const result = segments.slice();
  const first = result[0];
  if (first?.type === 'text') {
    const trimmed = first.value.replace(/^ +/u, '');
    if (trimmed.length === 0) result.shift();
    else result[0] = { type: 'text', value: trimmed };
  }
  const last = result[result.length - 1];
  if (last?.type === 'text') {
    const trimmed = last.value.replace(/ +$/u, '');
    if (trimmed.length === 0) result.pop();
    else result[result.length - 1] = { type: 'text', value: trimmed };
  }
  return result;
}

function unwrapOuterParens(expr: string): string | null {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return null;
  const close = findMatchingBracket(expr, 0, '(', ')');
  return close === expr.length - 1 ? expr.slice(1, -1).trim() : null;
}

/** Closed-list value check: literal, one extra bracket pair, String()/str()/fmt.Sprint()/""+x. */
function isClosedFixedExpr(
  rawExpr: string,
  expected: string,
  bare: boolean,
  parensUsed = false,
  wrapperUsed = false,
): boolean {
  const expr = rawExpr.trim();
  if (!expr) return false;
  if (!parensUsed) {
    const inner = unwrapOuterParens(expr);
    if (inner !== null) return isClosedFixedExpr(inner, expected, bare, true, wrapperUsed);
  }
  if (!wrapperUsed) {
    const wrapper = /^(?:String|str|fmt\.Sprint)\s*\(/u.exec(expr);
    if (wrapper) {
      const open = wrapper[0].length - 1;
      const close = findMatchingBracket(expr, open, '(', ')');
      if (close === expr.length - 1)
        return isClosedFixedExpr(expr.slice(open + 1, close), expected, bare, parensUsed, true);
      return false;
    }
    const leadEmpty = /^(?:""|'')\s*\+\s*([\s\S]+)$/u.exec(expr);
    if (leadEmpty) return isClosedFixedExpr(leadEmpty[1]!, expected, bare, parensUsed, true);
    const trailEmpty = /^([\s\S]+?)\s*\+\s*(?:""|'')$/u.exec(expr);
    if (trailEmpty) return isClosedFixedExpr(trailEmpty[1]!, expected, bare, parensUsed, true);
  }
  if (bare && expr === expected) return true;
  const token = scanWholeStringLiteral(expr);
  if (!token) return false;
  return stringTokenMatchesValue(token, expected, bare, parensUsed, wrapperUsed);
}

function joinedOperand(tail: string): string | null {
  const suffix = tail.trimStart();
  const operator = /^(?:\+{1,2}|<<|<>|&|\.\.|\.(?!\w+\s*\())\s*/u.exec(suffix);
  if (operator) return suffix.slice(operator[0].length);
  // Python and C/C++ concatenate adjacent quoted strings without an operator.
  return /^(?:[frbuFRBU]{1,2})?['"]/u.test(suffix) ? suffix : null;
}

function startsNewLine(operand: string): boolean {
  return /^(?:['"`] *(?:\\r)?\\n|(?:(?:os\.)?EOL|os\.linesep|PHP_EOL|Environment\.NewLine|(?:std::)?endl)\b|(?:System\.)?lineSeparator\s*\(\s*\))/u.test(
    operand,
  );
}

function endsValue(tail: string): boolean {
  const next = joinedOperand(tail);
  return next === null || startsNewLine(next);
}

/** Check the operand joined after `name=` (or `name = `). */
function fixedOperand(tail: string, expected: string, bare: boolean): boolean {
  const suffix = tail.trimStart();
  const list = suffix.startsWith(',');
  const operand = list ? suffix.slice(1).trimStart() : joinedOperand(suffix);
  if (!operand) return false;

  const endsOperand = (rest: string) => {
    const next = rest.trimStart();
    if (list && next.startsWith(',')) {
      const argument = next.slice(1).trimStart();
      return /^(?:sep|end|file|flush)\s*=(?!=)/u.test(argument) || startsNewLine(argument);
    }
    return endsValue(next);
  };

  // Unwrap one pair of extra brackets or closed-list conversion wrapper around the operand.
  if (operand.startsWith('(')) {
    const close = findMatchingBracket(operand, 0, '(', ')');
    if (close > 0) {
      const inner = operand.slice(1, close);
      const rest = operand.slice(close + 1);
      return isClosedFixedExpr(inner, expected, bare, true, false) && endsOperand(rest);
    }
  }
  const wrapper = /^(?:String|str|fmt\.Sprint)\s*\(/u.exec(operand);
  if (wrapper) {
    const open = wrapper[0].length - 1;
    const close = findMatchingBracket(operand, open, '(', ')');
    if (close > open) {
      const inner = operand.slice(open + 1, close);
      const rest = operand.slice(close + 1);
      return isClosedFixedExpr(inner, expected, bare, false, true) && endsOperand(rest);
    }
    return false;
  }

  // Quoted string operand (possibly prefixed with r/b/f/$/@/s/String.raw).
  const quoteMatch = /^(?:String\.raw|[$@]{1,2}|[frbuFRBUsS]{1,2})?(?=['"`])/u.exec(operand);
  if (quoteMatch) {
    const token = scanStringAt(operand, quoteMatch[0].length);
    if (!token || token.start !== 0) return false;
    const lines = splitLogicalLines(token);
    const first = lines[0];
    if (!first) return false;
    const segs = trimSegmentSpaces(first.segments);
    const matches =
      (segs.length === 0 && expected === '') ||
      (segs.length === 1 && segs[0]!.type === 'text' && segs[0]!.value === expected) ||
      (segs.length === 1 &&
        segs[0]!.type === 'interp' &&
        isClosedFixedExpr(segs[0]!.expr, expected, bare));
    if (!matches) return false;
    return first.hasNewline || endsOperand(operand.slice(token.end));
  }

  // Bare scalar operand.
  if (!bare || !operand.startsWith(expected)) return false;
  const rest = operand.slice(expected.length).trimStart();
  return (/^(?:[,;)}\]]|$)/u.test(rest) || joinedOperand(rest) !== null) && endsOperand(rest);
}

/** Find the innermost enclosing `name(...)` call surrounding `pos` within `cleaned`. */
function innermostCallAt(cleaned: string, pos: number, regionStart: number): EnclosingCall | null {
  let best: EnclosingCall | null = null;
  const callStart = /\b([A-Za-z_]\w*!?)\s*\(/gu;
  callStart.lastIndex = regionStart;
  for (let m = callStart.exec(cleaned); m; m = callStart.exec(cleaned)) {
    const open = m.index + m[0].length - 1;
    if (open >= pos) break;
    const close = findMatchingBracket(cleaned, open, '(', ')');
    if (close < 0 || pos >= close) continue;
    best = { name: m[1]!, open, close };
  }
  return best;
}

/** Evaluate a format placeholder (`%s`, `{}`, `{0}`) against its single format argument. */
function formatPlaceholderMatches(
  cleaned: string,
  token: StringToken,
  regionStart: number,
  regionEnd: number,
  placeholder: string,
  expected: string,
  bare: boolean,
): boolean {
  const afterToken = cleaned.slice(token.end, regionEnd);
  // Python `"name={}\n".format(arg)`
  const dotFormat = /^\s*\.\s*format\s*\(/u.exec(afterToken);
  if (dotFormat) {
    const open = token.end + dotFormat[0].length - 1;
    const close = findMatchingBracket(cleaned, open, '(', ')');
    if (close < 0) return false;
    const args = splitArguments(cleaned.slice(open + 1, close));
    return args.length === 1 && isClosedFixedExpr(args[0]!, expected, bare);
  }
  // Formatting call arguments after the format string (`fprintf`, `Fprintf`, `writeln!`, `Format`, `sprintf`, etc.)
  const call = innermostCallAt(cleaned, token.start, regionStart);
  if (call && FORMAT_CALL_NAMES.has(call.name)) {
    const restInCall = cleaned.slice(token.end, call.close).trimStart();
    if (restInCall.startsWith(',')) {
      const args = splitArguments(restInCall.slice(1));
      return args.length === 1 && isClosedFixedExpr(args[0]!, expected, bare);
    }
  }
  // Unprefixed `{0}` with no format arguments following (e.g., inline `{0}`).
  if (placeholder === '{0}') return isClosedFixedExpr('0', expected, bare);
  return false;
}

/** Evaluate every logical `name=value` line inside one string token inside a reporting context. */
function inspectStringToken(
  cleaned: string,
  token: StringToken,
  regionStart: number,
  regionEnd: number,
  name: string,
  expected: string,
  bare: boolean,
): MatchOutcome {
  const lines = splitLogicalLines(token);
  const tail = cleaned.slice(token.end, regionEnd);
  let found = false;

  for (const line of lines) {
    const first = line.segments[0];
    if (!first || first.type !== 'text') continue;
    const equal = first.value.indexOf('=');
    if (equal < 1) continue;
    if (trimSpaces(first.value.slice(0, equal)) !== name) continue;

    const restFirst = first.value.slice(equal + 1);
    const rawParts: LineSegment[] = [
      ...(restFirst.length > 0 ? [{ type: 'text' as const, value: restFirst }] : []),
      ...line.segments.slice(1),
    ];
    const valParts = trimSegmentSpaces(rawParts);

    let isFixed: boolean;
    if (valParts.length === 0) {
      isFixed = !line.hasNewline && fixedOperand(tail, expected, bare);
    } else if (valParts.length === 1 && valParts[0]!.type === 'interp') {
      isFixed =
        (line.hasNewline || endsValue(tail)) &&
        isClosedFixedExpr(valParts[0]!.expr, expected, bare);
    } else if (valParts.length === 1 && valParts[0]!.type === 'text') {
      const textVal = valParts[0]!.value;
      if (FORMAT_PLACEHOLDER.test(textVal)) {
        isFixed = formatPlaceholderMatches(
          cleaned,
          token,
          regionStart,
          regionEnd,
          textVal,
          expected,
          bare,
        );
      } else {
        isFixed = textVal === expected && (line.hasNewline || endsValue(tail));
      }
    } else {
      isFixed = false;
    }

    if (!isFixed) return 'computed';
    found = true;
  }

  return found ? 'fixed' : 'none';
}

function mergeOutcome(current: MatchOutcome, next: MatchOutcome): MatchOutcome {
  if (current === 'computed' || next === 'computed') return 'computed';
  return current === 'fixed' || next === 'fixed' ? 'fixed' : 'none';
}

function inspectRegionStrings(
  cleaned: string,
  strings: readonly StringToken[],
  searchStart: number,
  regionStart: number,
  regionEnd: number,
  name: string,
  expected: string,
  bare: boolean,
): MatchOutcome {
  let outcome: MatchOutcome = 'none';
  for (const token of strings) {
    if (token.start < regionStart || token.end > regionEnd) continue;
    outcome = mergeOutcome(
      outcome,
      inspectStringToken(cleaned, token, searchStart, regionEnd, name, expected, bare),
    );
    if (outcome === 'computed') return 'computed';
  }
  return outcome;
}

function inspectHookCall(
  kind: string,
  args: readonly string[],
  name: string,
  expected: string,
  bare: boolean,
): MatchOutcome {
  if (kind === 'annotate') {
    if (args.length < 2 || !exactStringEquals(args[1]!, name)) return 'none';
    return isClosedFixedExpr(args[0]!, expected, bare) ? 'fixed' : 'computed';
  }
  if (kind === 'record_property') {
    let nameArg: string | null = null;
    let valueArg: string | null = null;
    let positional = 0;
    for (const arg of args) {
      const kwName = /^name\s*=\s*([\s\S]+)$/u.exec(arg);
      if (kwName) {
        nameArg = kwName[1]!;
        continue;
      }
      const kwValue = /^value\s*=\s*([\s\S]+)$/u.exec(arg);
      if (kwValue) {
        valueArg = kwValue[1]!;
        continue;
      }
      if (positional === 0) nameArg ??= arg;
      else if (positional === 1) valueArg ??= arg;
      positional++;
    }
    if (nameArg === null || !exactStringEquals(nameArg, name)) return 'none';
    if (args.length !== 2 || valueArg === null) return 'computed';
    return isClosedFixedExpr(valueArg, expected, bare) ? 'fixed' : 'computed';
  }
  // Attr / publishEntry
  if (args.length < 1 || !exactStringEquals(args[0]!, name)) return 'none';
  if (args.length !== 2) return 'computed';
  return isClosedFixedExpr(args[1]!, expected, bare) ? 'fixed' : 'computed';
}

function findStatementEnd(cleaned: string, from: number, strings: readonly StringToken[]): number {
  let newlines = 0;
  for (let i = from; i < cleaned.length; i++) {
    if (isInsideAny(i, strings)) continue;
    const ch = cleaned[i]!;
    if (ch === ';' || ch === '}') return i;
    if (ch === '\n') {
      newlines++;
      if (newlines > MAX_CALL_NEWLINES) return i;
      const next = cleaned.slice(i + 1).trimStart();
      if (!/^(?:\+{1,2}|<<|<>|&|\.\.|\.(?!\w+\s*\()|['"`])/u.test(next)) return i;
    }
  }
  return cleaned.length;
}

function inspectHunk(
  hunkText: string,
  name: string,
  expected: string,
  bare: boolean,
): MatchOutcome {
  const { cleaned, strings } = scanCode(hunkText);
  let outcome: MatchOutcome = 'none';
  const callSpans: Span[] = [];

  // 1. Built-in report hooks: Attr, record_property, publishEntry, annotate.
  HOOK_CALL_PATTERN.lastIndex = 0;
  for (let m = HOOK_CALL_PATTERN.exec(cleaned); m; m = HOOK_CALL_PATTERN.exec(cleaned)) {
    if (isInsideAny(m.index, strings)) continue;
    const open = m.index + m[0].length - 1;
    const close = findMatchingBracket(cleaned, open, '(', ')');
    if (close < 0) continue;
    callSpans.push({ start: open, end: close + 1 });
    const args = splitArguments(cleaned.slice(open + 1, close));
    outcome = mergeOutcome(outcome, inspectHookCall(m[1]!, args, name, expected, bare));
    if (outcome === 'computed') return 'computed';
  }

  // 2. Node subtest reports: `t.test('name=' + value, () => {})` (requires dot + >=2 args).
  SUBTEST_CALL_PATTERN.lastIndex = 0;
  for (let m = SUBTEST_CALL_PATTERN.exec(cleaned); m; m = SUBTEST_CALL_PATTERN.exec(cleaned)) {
    if (isInsideAny(m.index, strings)) continue;
    const open = m.index + m[0].length - 1;
    const close = findMatchingBracket(cleaned, open, '(', ')');
    if (close < 0) continue;
    const spans = argumentSpans(cleaned.slice(open + 1, close), open + 1);
    if (spans.length < 2) continue;
    // Scan only the first argument (the subtest title), not the callback body.
    const firstArg = spans[0]!;
    callSpans.push({ start: open, end: firstArg.end });
    outcome = mergeOutcome(
      outcome,
      inspectRegionStrings(
        cleaned,
        strings,
        m.index,
        firstArg.start,
        firstArg.end,
        name,
        expected,
        bare,
      ),
    );
    if (outcome === 'computed') return 'computed';
  }

  // 3. Parenthesized file/stream proof writes (and Swift `"name=val\n".write(...)` receivers).
  REPORT_CALL_PATTERN.lastIndex = 0;
  for (let m = REPORT_CALL_PATTERN.exec(cleaned); m; m = REPORT_CALL_PATTERN.exec(cleaned)) {
    if (isInsideAny(m.index, strings)) continue;
    const callName = m[1]!;
    const open = m.index + m[0].length - 1;
    const close = findMatchingBracket(cleaned, open, '(', ')');
    if (close < 0) continue;
    // Swift `"item-count=2\n".write(toFile: ...)`
    if (callName === 'write') {
      const beforeDot = cleaned.slice(0, m.index).trimEnd();
      if (beforeDot.endsWith('.')) {
        const recvEnd = beforeDot.slice(0, -1).trimEnd().length;
        const receiver = strings.find((s) => s.end === recvEnd);
        if (receiver) {
          outcome = mergeOutcome(
            outcome,
            inspectStringToken(
              cleaned,
              receiver,
              receiver.start,
              receiver.end,
              name,
              expected,
              bare,
            ),
          );
          if (outcome === 'computed') return 'computed';
        }
      }
    }
    if (isInsideAny(open, callSpans)) continue;
    callSpans.push({ start: open, end: close + 1 });
    const payload = payloadRangeForCall(cleaned, m.index, callName, open, close);
    if (!payload) continue;
    outcome = mergeOutcome(
      outcome,
      inspectRegionStrings(
        cleaned,
        strings,
        m.index,
        payload.start,
        payload.end,
        name,
        expected,
        bare,
      ),
    );
    if (outcome === 'computed') return 'computed';
  }

  // 4. Non-parenthesized proof writes: C++/Ruby `<<`, PHP/shell `echo`, Ruby `f.write "..."`/`f.puts '...'`.
  for (const pattern of [STREAM_PATTERN, ECHO_PATTERN, RUBY_WRITE_PATTERN]) {
    pattern.lastIndex = 0;
    for (let m = pattern.exec(cleaned); m; m = pattern.exec(cleaned)) {
      if (isInsideAny(m.index, strings) || isInsideAny(m.index, callSpans)) continue;
      const start = m.index + m[0].length;
      const end = findStatementEnd(cleaned, start, strings);
      callSpans.push({ start, end });
      let nextOutcome = inspectRegionStrings(
        cleaned,
        strings,
        start,
        start,
        end,
        name,
        expected,
        bare,
      );
      if (nextOutcome === 'none' && pattern === ECHO_PATTERN) {
        nextOutcome = inspectUnquotedEcho(cleaned.slice(start, end), name, expected);
      }
      outcome = mergeOutcome(outcome, nextOutcome);
      if (outcome === 'computed') return 'computed';
    }
  }

  return outcome;
}

/** Top-level argument spans inside `(...)` (absolute indices), ignoring a trailing comma. */
function argumentSpans(argsText: string, baseOffset: number): readonly Span[] {
  const spans: Span[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let start = 0;
  const pushSpan = (from: number, to: number) => {
    let s = from;
    let e = to;
    while (s < e && /\s/u.test(argsText[s]!)) s++;
    while (e > s && /\s/u.test(argsText[e - 1]!)) e--;
    if (e > s) spans.push({ start: baseOffset + s, end: baseOffset + e });
  };
  for (let i = 0; i < argsText.length; i++) {
    const ch = argsText[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const token = scanStringAt(argsText, i);
      if (token) {
        i = token.end - 1;
        continue;
      }
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      pushSpan(start, i);
      start = i + 1;
    }
  }
  pushSpan(start, argsText.length);
  return spans;
}

/** Return the payload argument range for a reporting write call, never including a file path arg. */
function payloadRangeForCall(
  cleaned: string,
  matchStart: number,
  callName: string,
  open: number,
  close: number,
): Span | null {
  const spans = argumentSpans(cleaned.slice(open + 1, close), open + 1);
  if (spans.length === 0) return null;
  const isFileReceiver = /\bFiles?\s*\.\s*$/u.test(
    cleaned.slice(Math.max(0, matchStart - 20), matchStart),
  );
  if (
    PATH_FIRST_DATA_SECOND.has(callName) ||
    (isFileReceiver && (callName === 'write' || callName === 'write!'))
  ) {
    return spans.length >= 2 ? spans[1]! : null;
  }
  if (HANDLE_FIRST_PAYLOAD_REST.has(callName)) {
    return spans.length >= 2 ? { start: spans[1]!.start, end: close } : null;
  }
  if (callName === 'puts' && spans.length >= 2) return spans[1]!;
  if (callName === 'fwrite' && spans.length === 2) return spans[1]!;
  if (DATA_FIRST_ONLY.has(callName)) return spans[0]!;
  return { start: open + 1, end: close };
}

/** Check an unquoted shell `echo name=value >> $TEMRAX_PROOF` fragment when no quoted string matched. */
function inspectUnquotedEcho(fragment: string, name: string, expected: string): MatchOutcome {
  const head = fragment.split(/\s*(?:>>|>|\||&&|\|\||;|\n)/u)[0]?.trim() ?? '';
  if (!head || /['"`]/u.test(head)) return 'none';
  const equal = head.indexOf('=');
  if (equal < 1 || trimSpaces(head.slice(0, equal)) !== name) return 'none';
  const value = trimSpaces(head.slice(equal + 1));
  if (/[$`]/u.test(value)) return 'computed';
  return value === expected ? 'fixed' : 'computed';
}

/**
 * Inspect `git grep -z -n -B 19 -A 19` output for a criterion name and expected value.
 * Returns `true` only when at least one reporting call writes a closed-list literal and no
 * reporting call for the same name writes a computed value.
 */
export function hasFixedValueReport(
  grepOutput: string,
  commit: string,
  name: string,
  expected: string,
): boolean {
  const normalizedExpected = trimSpaces(expected);
  const bare = BARE_VALUE.test(normalizedExpected);
  let found = false;
  for (const hunk of parseGrepHunks(grepOutput, commit)) {
    const outcome = inspectHunk(hunk.text, name, normalizedExpected, bare);
    if (outcome === 'computed') return false;
    if (outcome === 'fixed') found = true;
  }
  return found;
}
