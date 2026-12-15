// The pnpm lockfile, read as data (row M7.6n; `docs/design/stack-node.md`, "Project tools by
// identity"): what each importer declares and the integrity of each package, the parts a project
// tool's identity needs. It is read line by line in a fixed subset of YAML and never evaluated, so
// the queue run's job P, whose tree holds no `node_modules`, reads it as a host does. Anything
// outside the subset is `unknown`, never an empty lockfile.
//
// The fixed form, version 9 as pnpm writes it. The first line is `lockfileVersion: '9.0'`. Every
// line is blank, a `key:` or `key: value` entry, or a `- value` item, at an even indent of spaces;
// a line may end in a carriage return. A key is plain (letters, digits and `. _ / @ + - ( )`, not
// starting with `@`) or single-quoted (`''` for a quote). Items are passed over with their block. The top level holds each key once. `importers` holds the
// importers (the root `.` and the workspace folders), each once, each `key:` with a block below or
// `key: {}`; under an importer, `dependencies`, `devDependencies` and `optionalDependencies` hold
// packages, each once in the block, each with exactly `specifier:` and `version:` below, both values,
// and nothing deeper; any other field of an importer is passed over with its block. `packages` holds the
// packages by `name@version`, each once; of an entry only `resolution:` is read, an integrity when it
// is exactly `{integrity: <SRI>}`, and every other field is passed over with its block. Every other
// top-level section is passed over. A value is a plain scalar (no comment, no `: `, no flow or block
// indicator in front) or a single-quoted one.

/** At most this many bytes are read: pnpm's lockfile of a large monorepo stays far below it. */
export const maximumBytes = 64 * 1024 * 1024;

export interface Lockfile {
  /** Per importer (`.` or a workspace folder), the packages it declares and the version written. */
  readonly importers: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Per package key (`name@version`), its integrity, or `null` for another resolution form. */
  readonly packages: ReadonlyMap<string, string | null>;
  /** npm indexes installations by path. Keep the lookup paths for binding after install. */
  readonly npmPaths?: ReadonlySet<string>;
  /** A bad declaration or resolution invalidates that package across all importers. */
  readonly npmGaps?: ReadonlyMap<string, LockfileGap>;
}

export type LockfileGap =
  /** Unreadable, not a regular file, oversized, invalid UTF-8 or prefixed with a byte order mark. */
  | 'unreadable'
  /** The lockfile version is not supported. */
  | 'version'
  /** A line outside the subset. */
  | 'syntax'
  /** A key twice where it must be once. */
  | 'duplicate'
  /** Competing lockfiles or a root npm lockfile beside a pnpm workspace declaration. */
  | 'mixed_lockfiles'
  | 'missing_entry'
  | 'invalid_version'
  | 'invalid_integrity'
  | 'invalid_resolution'
  | 'invalid_link';

export type LockfileRead =
  | { readonly outcome: 'read'; readonly lockfile: Lockfile }
  | {
      readonly outcome: 'unknown';
      readonly gap: LockfileGap;
      readonly line: number | null;
      readonly file?: string;
    };

class Gap extends Error {
  readonly gap: LockfileGap;
  readonly line: number | null;
  constructor(gap: LockfileGap, line: number | null) {
    super(gap);
    this.gap = gap;
    this.line = line;
  }
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// A plain key as pnpm writes it: also a package key with a colon (`vendored@file:vendor/vendored`,
// a Git or URL key), never a space, and no flow or block indicator in front.
const plainKey = /^(?![-?:,[\]{}#&*!|>'"%@`])[^\s'"]+(?<!:)$/u;
const quotedKey = /^'((?:[^']|'')+)'$/u;
// A plain value: not empty (YAML reads `key: ` as null), no indicator in front, no comment, no `: `
// inside and no blank at either end.
const plainValue = /^(?![-?:,[\]{}#&*!|>'"%@`\s])(?:(?!: | #)[^\t\r\n])+(?<![\s:])$/u;
const quotedValue = /^'((?:[^'\r\n]|'')*)'$/u;
export const integrity = /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/u;
export const dependencyKinds = new Set(['dependencies', 'devDependencies', 'optionalDependencies']);

interface Line {
  readonly number: number;
  readonly indent: number;
  readonly key: string;
  /** The value after `: `, as written and unquoted; `null` for a `key:` that opens a block. */
  readonly value: string | null;
}

function keyOf(text: string, number: number): string {
  if (plainKey.test(text)) return text;
  const quoted = quotedKey.exec(text);
  if (quoted !== null) return quoted[1]!.replaceAll("''", "'");
  throw new Gap('syntax', number);
}

function valueOf(text: string, number: number): string {
  if (plainValue.test(text)) return text;
  const quoted = quotedValue.exec(text);
  if (quoted !== null) return quoted[1]!.replaceAll("''", "'");
  throw new Gap('syntax', number);
}

/** The entries of the text, blank lines left out; any other line outside the form refuses. */
function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  const raw = text.split('\n');
  if (raw.at(-1) === '') raw.pop();
  raw.forEach((written, index) => {
    const number = index + 1;
    const line = written.endsWith('\r') ? written.slice(0, -1) : written;
    if (line === '') return;
    const indent = line.length - line.trimStart().length;
    if (indent % 2 !== 0 || line.slice(0, indent).includes('\t') || /[\t\r]/u.test(line))
      throw new Gap('syntax', number);
    const body = line.slice(indent);
    // A list item pnpm may write in a section that is passed over; nowhere else does it fit.
    if (body === '-' || body.startsWith('- ')) {
      lines.push({ number, indent, key: '-', value: body.slice(2) });
      return;
    }
    // A quoted key ends at its closing quote; a plain one, as YAML reads it, at the first `: ` or at
    // the colon that ends the line, so a colon inside it (`name@file:folder`) stays in the key.
    const separator = body.indexOf(': ');
    const end = body.startsWith("'")
      ? body.indexOf("':", 1) + 1
      : separator >= 0
        ? separator
        : body.endsWith(':')
          ? body.length - 1
          : -1;
    if (end <= 0 || body[end] !== ':') throw new Gap('syntax', number);
    const key = keyOf(body.slice(0, end), number);
    const rest = body.slice(end + 1);
    if (rest === '') lines.push({ number, indent, key, value: null });
    else if (rest.startsWith(' ')) lines.push({ number, indent, key, value: rest.slice(1) });
    else throw new Gap('syntax', number);
  });
  return lines;
}

/** The lines below the entry at `at`: those indented deeper, up to the next one that is not. */
function blockBelow(lines: readonly Line[], at: number): number {
  let end = at + 1;
  while (end < lines.length && lines[end]!.indent > lines[at]!.indent) end += 1;
  return end;
}

function readImporters(lines: readonly Line[], from: number, to: number) {
  const importers = new Map<string, ReadonlyMap<string, string>>();
  let at = from;
  while (at < to) {
    const importer = lines[at]!;
    if (importer.indent !== 2 || importer.key === '-') throw new Gap('syntax', importer.number);
    if (importers.has(importer.key)) throw new Gap('duplicate', importer.number);
    const end = blockBelow(lines, at);
    const declared = new Map<string, string>();
    if (importer.value === '{}') {
      if (end !== at + 1) throw new Gap('syntax', importer.number);
    } else if (importer.value !== null) throw new Gap('syntax', importer.number);
    let field = at + 1;
    while (field < end) {
      const kind = lines[field]!;
      if (kind.indent !== 4 || kind.key === '-') throw new Gap('syntax', kind.number);
      const fieldEnd = blockBelow(lines, field);
      if (dependencyKinds.has(kind.key)) {
        if (kind.value !== null) throw new Gap('syntax', kind.number);
        readDependencies(lines, field + 1, fieldEnd, declared);
      }
      field = fieldEnd;
    }
    importers.set(importer.key, declared);
    at = end;
  }
  return importers;
}

function readDependencies(
  lines: readonly Line[],
  from: number,
  to: number,
  declared: Map<string, string>,
) {
  let at = from;
  while (at < to) {
    const name = lines[at]!;
    if (name.indent !== 6 || name.value !== null || name.key === '-')
      throw new Gap('syntax', name.number);
    // A package declared twice, in one kind or two, leaves its version open.
    if (declared.has(name.key)) throw new Gap('duplicate', name.number);
    const fields = lines.slice(at + 1, at + 3);
    if (
      fields.length !== 2 ||
      fields.some((field) => field.indent !== 8 || field.value === null) ||
      new Set(fields.map((field) => field.key)).size !== 2 ||
      !fields.every((field) => field.key === 'specifier' || field.key === 'version') ||
      (at + 3 < to && lines[at + 3]!.indent > 6)
    )
      throw new Gap('syntax', name.number);
    // Both values must be of the form (review round 1): a specifier outside it is no lockfile this
    // reader knows, even though only the version names the package.
    for (const field of fields) valueOf(field.value!, field.number);
    const version = fields.find((field) => field.key === 'version')!;
    declared.set(name.key, valueOf(version.value!, version.number));
    at += 3;
  }
}

function readPackages(lines: readonly Line[], from: number, to: number) {
  const packages = new Map<string, string | null>();
  let at = from;
  while (at < to) {
    const entry = lines[at]!;
    if (entry.indent !== 2 || entry.value !== null || entry.key === '-')
      throw new Gap('syntax', entry.number);
    if (packages.has(entry.key)) throw new Gap('duplicate', entry.number);
    const end = blockBelow(lines, at);
    let found: string | null = null;
    let resolutions = 0;
    for (let field = at + 1; field < end; field += 1) {
      const line = lines[field]!;
      if (line.indent !== 4 || line.key !== 'resolution') continue;
      resolutions += 1;
      const match = /^\{integrity: ([^,{}\s]+)\}$/u.exec(line.value ?? '');
      found = match !== null && integrity.test(match[1]!) ? match[1]! : null;
    }
    if (resolutions > 1) throw new Gap('duplicate', entry.number);
    packages.set(entry.key, found);
    at = end;
  }
  return packages;
}

/** Reads `pnpm-lock.yaml`'s bytes in the fixed form; anything else is `unknown` with its gap. */
export function readLockfile(bytes: Uint8Array): LockfileRead {
  try {
    if (bytes.length > maximumBytes || (bytes[0] === 0xef && bytes[1] === 0xbb))
      throw new Gap('unreadable', null);
    let text: string;
    try {
      text = exactUtf8.decode(bytes);
    } catch {
      throw new Gap('unreadable', null);
    }
    const lines = linesOf(text);
    const first = lines[0];
    if (
      first === undefined ||
      first.number !== 1 ||
      first.indent !== 0 ||
      first.key !== 'lockfileVersion' ||
      first.value !== "'9.0'"
    )
      throw new Gap('version', 1);
    const sections = new Map<string, { from: number; to: number; line: Line }>();
    for (let at = 0; at < lines.length;) {
      const line = lines[at]!;
      if (line.indent !== 0 || line.key === '-') throw new Gap('syntax', line.number);
      if (sections.has(line.key)) throw new Gap('duplicate', line.number);
      const end = blockBelow(lines, at);
      sections.set(line.key, { from: at + 1, to: end, line });
      at = end;
    }
    const section = (name: string) => {
      const found = sections.get(name);
      if (found === undefined) return null;
      // An empty section pnpm writes as `name: {}`; any other value of these two is outside.
      if (found.line.value === '{}' && found.from === found.to) return null;
      if (found.line.value !== null) throw new Gap('syntax', found.line.number);
      return found;
    };
    const importers = section('importers');
    const packages = section('packages');
    return {
      outcome: 'read',
      lockfile: {
        importers:
          importers === null ? new Map() : readImporters(lines, importers.from, importers.to),
        packages: packages === null ? new Map() : readPackages(lines, packages.from, packages.to),
      },
    };
  } catch (error) {
    if (error instanceof Gap) return { outcome: 'unknown', gap: error.gap, line: error.line };
    throw error;
  }
}
