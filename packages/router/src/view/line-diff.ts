// A unified diff of two released texts, rendered from their lines only, so a diff can never carry
// bytes the view does not release. Lines are split at "\n"; a "\r" stays part of its line.

const CONTEXT = 3;
// Above this many cells the longest-common-subsequence table is not built and the changed middle
// is shown as one replacement; the diff stays correct, only less minimal.
const MAX_TABLE_CELLS = 4_000_000;
const NO_NEWLINE = '\\ No newline at end of file';

interface Lines {
  readonly lines: readonly string[];
  // Whether the text ends without a newline (and is not empty).
  readonly open: boolean;
}

function splitLines(text: string): Lines {
  if (text === '') return { lines: [], open: false };
  const lines = text.split('\n');
  const open = lines.at(-1) !== '';
  if (!open) lines.pop();
  return { lines, open };
}

type Operation = { readonly kind: ' ' | '-' | '+'; readonly line: string; readonly last: boolean };

// The edit script between two line lists: equal prefix and suffix first, then the table.
function editScript(before: Lines, after: Lines): Operation[] {
  const a = before.lines;
  const b = after.lines;
  // A last line differs in its newline even when the text is equal.
  const same = (i: number, j: number) =>
    a[i] === b[j] && (i === a.length - 1 && before.open) === (j === b.length - 1 && after.open);
  let start = 0;
  while (start < a.length && start < b.length && same(start, start)) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && same(endA - 1, endB - 1)) {
    endA -= 1;
    endB -= 1;
  }
  const op = (kind: ' ' | '-' | '+', index: number): Operation =>
    kind === '+'
      ? { kind, line: b[index]!, last: index === b.length - 1 && after.open }
      : { kind, line: a[index]!, last: index === a.length - 1 && before.open };
  const script: Operation[] = [];
  for (let i = 0; i < start; i += 1) script.push(op(' ', i));
  const n = endA - start;
  const m = endB - start;
  if ((n + 1) * (m + 1) > MAX_TABLE_CELLS) {
    for (let i = start; i < endA; i += 1) script.push(op('-', i));
    for (let j = start; j < endB; j += 1) script.push(op('+', j));
  } else {
    // table[i][j]: length of the longest common subsequence of a[start+i..] and b[start+j..].
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1)
      for (let j = m - 1; j >= 0; j -= 1)
        table[i * width + j] = same(start + i, start + j)
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && same(start + i, start + j)) {
        script.push(op(' ', start + i));
        i += 1;
        j += 1;
      } else if (i < n && (j === m || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
        // Removals before additions, as Git orders them.
        script.push(op('-', start + i));
        i += 1;
      } else {
        script.push(op('+', start + j));
        j += 1;
      }
    }
  }
  for (let i = endA; i < a.length; i += 1) script.push(op(' ', i));
  return script;
}

const range = (first: number, count: number) =>
  count === 1 ? `${first}` : `${count === 0 ? first - 1 : first},${count}`;

// The hunks of an edit script with CONTEXT lines around each change.
function hunks(script: readonly Operation[]): string[] {
  const output: string[] = [];
  const changed = script.map((operation) => operation.kind !== ' ');
  let index = 0;
  while (index < script.length) {
    if (!changed[index]) {
      index += 1;
      continue;
    }
    const from = Math.max(0, index - CONTEXT);
    let to = index;
    // Extend while another change lies within twice the context.
    for (;;) {
      while (to < script.length && changed[to]) to += 1;
      let next = to;
      while (next < script.length && !changed[next] && next - to < 2 * CONTEXT) next += 1;
      if (next < script.length && changed[next] && next - to <= 2 * CONTEXT) to = next;
      else break;
    }
    const end = Math.min(script.length, to + CONTEXT);
    let lineA = 1;
    let lineB = 1;
    for (let k = 0; k < from; k += 1) {
      if (script[k]!.kind !== '+') lineA += 1;
      if (script[k]!.kind !== '-') lineB += 1;
    }
    const body = script.slice(from, end);
    const countA = body.filter((operation) => operation.kind !== '+').length;
    const countB = body.filter((operation) => operation.kind !== '-').length;
    output.push(`@@ -${range(lineA, countA)} +${range(lineB, countB)} @@`);
    for (const operation of body) {
      output.push(`${operation.kind}${operation.line}`);
      if (operation.last) output.push(NO_NEWLINE);
    }
    index = end;
  }
  return output;
}

// The diff of one path; `before` or `after` is null for an added or deleted file.
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const header = [
    `diff ${path}`,
    before === null ? '--- /dev/null' : `--- base/${path}`,
    after === null ? '+++ /dev/null' : `+++ candidate/${path}`,
  ];
  const script = editScript(splitLines(before ?? ''), splitLines(after ?? ''));
  return [...header, ...hunks(script)].join('\n') + '\n';
}
