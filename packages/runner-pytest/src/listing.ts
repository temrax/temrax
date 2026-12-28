// pytest's listing, read exactly: the stdout of `pytest --collect-only --verbosity -1` as pytest 9
// writes it. One node ID per collected case, an empty line, then the summary `N test(s) collected in
// <duration>` (pytest's `_printcollecteditems` and `summary_stats`). Only the declared marker filter permits a selected/total
// summary. A collection error, no case or any other text blocks the start.

export type PytestListingRefusal = 'unreadable_listing' | 'foreign_case';

export type PytestListing =
  | {
      readonly outcome: 'read';
      /** Only a selected/total summary states that pytest deselected cases. */
      readonly deselected?: true;
      /** The listed node IDs in pytest's order. */
      readonly cases: readonly string[];
      /** The listed node IDs per member, every member present. */
      readonly files: ReadonlyMap<string, readonly string[]>;
    }
  | { readonly outcome: 'refused'; readonly reason: PytestListingRefusal };

/** 32 MiB of UTF-8, the supervisor's bound on one stream. */
export const maximumListingBytes = 32 * 1024 * 1024;

/** pytest's session duration: `S.SSs`, from a minute on followed by ` (H:MM:SS)`. */
const summaryPattern =
  /^([1-9][0-9]{0,15}) (tests?) collected in [0-9]{1,15}\.[0-9]{2}s(?: \([0-9]{1,6}:[0-5][0-9]:[0-5][0-9]\))?$/u;
const selectedPattern =
  /^([1-9][0-9]{0,15})\/([1-9][0-9]{0,15}) tests collected \(([1-9][0-9]{0,15}) deselected\) in [0-9]{1,15}\.[0-9]{2}s(?: \([0-9]{1,6}:[0-5][0-9]:[0-5][0-9]\))?$/u;

function summaryKind(line: string, listed: number, marker: boolean): 'plain' | 'selected' | null {
  const plain = summaryPattern.exec(line);
  if (plain)
    return Number(plain[1]) === listed && plain[2] === (listed === 1 ? 'test' : 'tests')
      ? 'plain'
      : null;
  const selected = marker && selectedPattern.exec(line);
  if (!selected || Number(selected[1]) !== listed) return null;
  return BigInt(selected[2]!) - BigInt(selected[1]!) === BigInt(selected[3]!) ? 'selected' : null;
}

// No line may hold a control character; pytest escapes them in parameter IDs.
const controlCharacter = /[\u0000-\u001f\u007f]/u;

function refused(reason: PytestListingRefusal): PytestListing {
  return { outcome: 'refused', reason };
}

/** The lines of `text`, all ended alike by CR LF or by LF; `null` for mixed or missing endings. */
function linesOf(text: string): string[] | null {
  if (!text.endsWith('\n')) return null;
  const parts = text.slice(0, -1).split('\n');
  const crlf = text.endsWith('\r\n');
  const lines: string[] = [];
  for (const part of parts) {
    if (crlf !== part.endsWith('\r')) return null;
    const line = crlf ? part.slice(0, -1) : part;
    if (line.includes('\r')) return null;
    lines.push(line);
  }
  return lines;
}

/**
 * Reads a saved listing for a step with `members`: every case is a node ID `<member>::<name>`,
 * unique, and the summary counts exactly the listed cases.
 */
export function readPytestListing(
  bytes: Uint8Array,
  members: readonly string[],
  marker = false,
): PytestListing {
  if (bytes.byteLength > maximumListingBytes) return refused('unreadable_listing');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refused('unreadable_listing');
  }
  const lines = linesOf(text);
  if (lines === null || lines.length < 3) return refused('unreadable_listing');
  const cases = lines.slice(0, -2);
  const summary = summaryKind(lines.at(-1)!, cases.length, marker);
  if (lines.at(-2) !== '' || summary === null) return refused('unreadable_listing');
  const files = new Map<string, string[]>(members.map((member) => [member, []]));
  const seen = new Set<string>();
  for (const nodeId of cases) {
    if (controlCharacter.test(nodeId) || seen.has(nodeId)) return refused('unreadable_listing');
    seen.add(nodeId);
    const separator = nodeId.indexOf('::');
    if (separator <= 0 || separator + 2 === nodeId.length) return refused('unreadable_listing');
    const listed = files.get(nodeId.slice(0, separator));
    // A case of a file that is not a member: pytest collects what the step does not account for.
    if (listed === undefined) return refused('foreign_case');
    listed.push(nodeId);
  }
  return { outcome: 'read', cases, files, ...(summary === 'selected' ? { deselected: true } : {}) };
}
