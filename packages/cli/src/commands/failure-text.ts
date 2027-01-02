// Shared formatting and sanitization for command failure messages and compile-error output tails
// (`docs/design/test-commands.md`). Used by both `answer.ts` (`verify`/`deliver`) and team
// summaries so control-character stripping, per-line secret redaction, line-boundary cutting, and
// fixed size limits live in one place.
import { hasFixedSecret } from '@temrax/schema/json-text';

export interface FailedReason {
  /** Zero-based occurrence index in `failed` so repeated names keep their exact message. */
  readonly index?: number;
  readonly name: string;
  readonly reason: string;
}

export const MAX_TEST_NAME_CHARS = 500;
export const MAX_TEST_MESSAGE_LINES = 16;
export const MAX_TEST_MESSAGE_CHARS = 1000;
export const MAX_TOTAL_MESSAGE_CHARS = 6000;
// What every shown failure keeps whatever the others say, so that a longer limit for one takes
// nothing from another: six lines and 400 characters while the first 2400 last, else 200.
const KEPT_LINES = 6;
const KEPT_CHARS = 400;
const KEPT_EARLY_CHARS = 2400;
const KEPT_LATER_CHARS = 200;
export const MAX_COMPILE_TAIL_LINES = 20;
export const MAX_COMPILE_TAIL_CHARS = 1600;
const RAW_TAIL_BYTES = 32 * 1024;

// ANSI 7-bit/8-bit OSC, 7-bit/8-bit CSI (also after U+241B, a report reader's stand-in for ESC),
// and two-byte escape sequences.
const ANSI_SEQUENCE =
  /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|[\x1b\u241b]\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/gu;
// Remaining C0/C1 control characters other than LF (`\n`).
const CONTROL_CHAR = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu;
const BEGIN_PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u;
const END_PRIVATE_KEY = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/u;

/**
 * A report reader shows a forbidden C0 control as its picture, U+2400 to U+241F. Only for the search
 * for secrets each becomes the control again, so that its sequence can be removed. What is shown
 * keeps the pictures: removing them could make an end of a key block that was not there.
 * Tab, line feed and carriage return have their place in XML, so the reader never shows them as
 * pictures: such a picture is the program's own text and stays.
 */
const withControls = (text: string): string =>
  text.replaceAll(/[\u2400-\u2408\u240b\u240c\u240e-\u241f]/gu, (found) =>
    String.fromCharCode(found.charCodeAt(0) - 0x2400),
  );

/** Removes ANSI escape sequences and control characters, preserving newlines. */
export function stripControlSequences(text: string): string {
  return text
    .replaceAll(ANSI_SEQUENCE, '')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('\t', '  ')
    .replaceAll(CONTROL_CHAR, '');
}

// What can stand unseen between two characters of a secret: controls, with tab and line breaks, and
// the pictures of controls.
const UNSEEN = /[\x00-\x1f\x7f-\x9f\u2400-\u241f]/gu;

/**
 * Copies that only the search for secrets reads: closed up over everything unseen, once as the text
 * stands and once without its colour sequences.
 */
const closedUpCopies = (text: string): readonly string[] =>
  [text, withControls(text).replaceAll(ANSI_SEQUENCE, '')].map((copy) =>
    copy.replaceAll(UNSEEN, ''),
  );

/**
 * Whether a message holds a secret that the search line by line does not find. What that search
 * withholds is left out, and the rest is read closed up, as a whole and line by line. Nobody can
 * tell which lines carry the parts of a hidden secret, so such a message is not shown at all.
 */
function hidesSecret(message: string): boolean {
  const rest = message
    .split(/\r\n|\r|\n/u)
    .filter((line) => sanitizeLines(line)[0] !== '[withheld]');
  return [rest.join('\n'), ...rest].some((text) => hasFixedSecret(closedUpCopies(text)));
}

/**
 * Splits text into display-safe lines: control sequences removed, trailing spaces trimmed, leading
 * and trailing blank lines dropped, and every secret-shaped line (or private-key block) redacted
 * individually to `[withheld]`.
 */
export function sanitizeLines(
  text: string,
  startsInPrivateKey: boolean = false,
): readonly string[] {
  const rawLines = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  const out: string[] = [];
  let inPrivateKey = startsInPrivateKey;
  for (const raw of rawLines) {
    const clean = stripControlSequences(raw).trimEnd();
    // A key block ends only where the line held the whole end header before anything was removed.
    if (inPrivateKey) {
      out.push('[withheld]');
      if (END_PRIVATE_KEY.test(raw)) inPrivateKey = false;
      continue;
    }
    if (BEGIN_PRIVATE_KEY.test(clean) || BEGIN_PRIVATE_KEY.test(raw)) {
      out.push('[withheld]');
      if (!END_PRIVATE_KEY.test(raw)) inPrivateKey = true;
      continue;
    }
    if (END_PRIVATE_KEY.test(clean) || END_PRIVATE_KEY.test(raw)) {
      out.push('[withheld]');
      continue;
    }
    if (hasFixedSecret([clean]) || hasFixedSecret([raw])) {
      out.push('[withheld]');
      continue;
    }
    out.push(clean);
  }
  let start = 0;
  while (start < out.length && out[start] === '') start += 1;
  let end = out.length;
  while (end > start && out[end - 1] === '') end -= 1;
  return out.slice(start, end);
}

/** Keeps the first sanitized lines cut cleanly at a line boundary under `maxLines` and `maxChars`. */
export function firstLinesBounded(
  text: string,
  maxLines: number = MAX_TEST_MESSAGE_LINES,
  maxChars: number = MAX_TEST_MESSAGE_CHARS,
): string {
  if (maxLines <= 0 || maxChars <= 0) return '';
  const lines = hidesSecret(text) ? ['[withheld]'] : sanitizeLines(text);
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (kept.length >= maxLines) break;
    if (kept.length === 0) {
      if (line.length > maxChars) {
        kept.push(maxChars === 1 ? '…' : `${line.slice(0, maxChars - 1)}…`);
        break;
      }
      kept.push(line);
      used = line.length;
      continue;
    }
    if (used + 1 + line.length > maxChars) break;
    kept.push(line);
    used += 1 + line.length;
  }
  return kept.join('\n');
}

/** Keeps the last sanitized lines of raw bytes cut cleanly at a line boundary under fixed limits. */
export function lastLinesBounded(
  bytes: Uint8Array,
  maxLines: number = MAX_COMPILE_TAIL_LINES,
  maxChars: number = MAX_COMPILE_TAIL_CHARS,
): string {
  if (bytes.length === 0 || maxLines <= 0 || maxChars <= 0) return '';
  const sliced = bytes.length > RAW_TAIL_BYTES;
  const chunk = sliced ? bytes.subarray(bytes.length - RAW_TAIL_BYTES) : bytes;
  let text = new TextDecoder('utf-8', { fatal: false }).decode(chunk);
  let startsInPrivateKey = false;
  if (sliced) {
    const prev = bytes[bytes.length - RAW_TAIL_BYTES - 1];
    const dropped = new TextDecoder('utf-8', { fatal: false }).decode(
      bytes.subarray(0, bytes.length - RAW_TAIL_BYTES),
    );
    const startsAtLineBoundary = prev === 10 || prev === 13;
    const firstNewline = startsAtLineBoundary ? -1 : text.search(/[\r\n]/u);
    // An incomplete mid-line fragment with no following line break could split an authenticated URL.
    if (!startsAtLineBoundary && firstNewline < 0) return '';
    const prefix = !startsAtLineBoundary ? dropped + text.slice(0, firstNewline + 1) : dropped;
    if (!startsAtLineBoundary) text = text.slice(firstNewline + 1);
    if (prefix.includes('-----')) {
      for (const raw of prefix.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')) {
        const clean = stripControlSequences(raw);
        if (startsInPrivateKey) {
          if (END_PRIVATE_KEY.test(raw)) startsInPrivateKey = false;
        } else if (
          (BEGIN_PRIVATE_KEY.test(clean) || BEGIN_PRIVATE_KEY.test(raw)) &&
          !END_PRIVATE_KEY.test(raw)
        ) {
          startsInPrivateKey = true;
        }
      }
    }
  }
  const lines = sanitizeLines(text, startsInPrivateKey);
  const reversed: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (reversed.length >= maxLines) break;
    const line = lines[i]!;
    if (reversed.length === 0) {
      if (line.length > maxChars) {
        reversed.push(maxChars === 1 ? '…' : `${line.slice(0, maxChars - 1)}…`);
        break;
      }
      reversed.push(line);
      used = line.length;
      continue;
    }
    if (used + 1 + line.length > maxChars) break;
    reversed.push(line);
    used += 1 + line.length;
  }
  return reversed.reverse().join('\n');
}

export function cleanName(name: string): string {
  const stripped = stripControlSequences(name).replaceAll('\n', ' ').trim();
  const safe = hasFixedSecret([stripped, name, ...closedUpCopies(name)]) ? '[withheld]' : stripped;
  return safe.length > MAX_TEST_NAME_CHARS ? `${safe.slice(0, MAX_TEST_NAME_CHARS)}…` : safe;
}

/**
 * Formats failure reasons beside failed test names under fixed per-test and total budgets.
 * Entries without a message, or whose occurrence index lies beyond the displayed `maxEntries`
 * cutoff, are omitted so `reasons` never describes cases excluded from `failed`.
 */
export function formatFailureReasons(
  entries: readonly { readonly index?: number; readonly name: string; readonly message: string }[],
  options: {
    readonly maxEntries?: number;
    readonly maxLinesPerTest?: number;
    readonly maxCharsPerTest?: number;
    readonly maxTotalChars?: number;
  } = {},
): readonly FailedReason[] {
  const maxEntries = options.maxEntries ?? 20;
  const maxLines = options.maxLinesPerTest ?? MAX_TEST_MESSAGE_LINES;
  const maxPerTest = options.maxCharsPerTest ?? MAX_TEST_MESSAGE_CHARS;
  let free = options.maxTotalChars ?? MAX_TOTAL_MESSAGE_CHARS;
  const told = entries
    .filter(
      ({ index, message }) =>
        (index === undefined || (index >= 0 && index < maxEntries)) &&
        firstLinesBounded(message, maxLines, maxPerTest).length > 0,
    )
    .slice(0, maxEntries);
  let early = KEPT_EARLY_CHARS;
  const kept = told.map(({ message }) => {
    const first = firstLinesBounded(
      message,
      Math.min(maxLines, KEPT_LINES),
      Math.min(maxPerTest, KEPT_CHARS, early, free),
    );
    early -= first.length;
    const later = firstLinesBounded(
      message,
      maxLines,
      Math.min(maxPerTest, KEPT_LATER_CHARS, free),
    );
    const length = Math.max(first.length, later.length);
    free -= length;
    return length;
  });
  const out: FailedReason[] = [];
  for (const [at, { index, name, message }] of told.entries()) {
    const reason = firstLinesBounded(message, maxLines, Math.min(maxPerTest, kept[at]! + free));
    if (reason.length === 0) continue;
    free -= reason.length - kept[at]!;
    out.push({ ...(index === undefined ? {} : { index }), name: cleanName(name), reason });
  }
  return out;
}

/** Renders failed test names with any matching sanitized reason right beside each occurrence. */
export function formatFailedLines(
  failed: readonly string[],
  reasons?: readonly FailedReason[],
): readonly string[] {
  if (!reasons || reasons.length === 0) return failed;
  const byIndex = new Map<number, string>();
  const byName = new Map<string, string[]>();
  for (const { index, name, reason } of reasons) {
    if (index !== undefined) {
      if (!byIndex.has(index)) byIndex.set(index, reason);
    } else {
      const list = byName.get(name) ?? [];
      list.push(reason);
      byName.set(name, list);
    }
  }
  return failed.map((name, idx) => {
    const reason = byIndex.get(idx) ?? byName.get(name)?.shift();
    if (!reason) return name;
    return reason.includes('\n') ? `${name}:\n${reason}` : `${name}: ${reason}`;
  });
}
