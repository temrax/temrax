// The workspace declaration of a Node project: the member folders that `pnpm-workspace.yaml` or the
// manifest's `workspaces` field names. Stack and runner adapters share it through the kernel, since
// they never import each other (dependency table row 3). A declaration is read only in a fixed
// literal form and never evaluated: whatever lies outside the form is `unknown`, never "no
// workspaces", so no adapter can answer for a project whose members it did not read.
//
// The fixed form. `pnpm-workspace.yaml` is read line by line in a small subset of YAML in which
// every line is blank, a comment, a `key: value` entry or a `- value` item, each value a plain word
// on one line or a quoted string without escapes, so no line can continue another. Its top level
// holds unique plain keys; `packages` has no value of its own and a block list of at least one
// pattern, indented and with nothing below its items. The manifest's `workspaces` field is a
// non-empty array of pattern strings. A pattern is a relative path whose segments are literal
// names or exactly `*` (no `**`, negation, brace, class or `?`); `*` matches one folder name.
// A member is a folder a pattern matches that holds a regular `package.json`; it is read below the
// root without following a link. pnpm and npm leave hidden folders, `node_modules` and
// `bower_components` out of a `*` match: where such a folder would lead to a member, the reading
// is unknown rather than a guess at that rule.
import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { dependsOn, readProjectManifest } from './project-files.ts';

export type WorkspaceSource = 'pnpm-workspace.yaml' | 'package.json';
export type WorkspaceUnknownReason =
  /** The project's `package.json` is missing or is not a JSON object. */
  | 'manifest_unread'
  /** `pnpm-workspace.yaml` or the `workspaces` field lies outside the fixed form. */
  | 'declaration_unread'
  /** Both `pnpm-workspace.yaml` and a `workspaces` field: which one counts is the tool's choice. */
  | 'two_declarations'
  /** `lerna.json` or `rush.json`, which declare members in a form this reader does not read. */
  | 'foreign_declaration'
  /** A pattern outside the pattern grammar. */
  | 'pattern_unread'
  /** A folder on a pattern's way that is a link, unreadable, hidden or ignored, or a name a step cannot carry. */
  | 'folder_unread';
export type WorkspaceDeclaration =
  /** The project declares no workspace. */
  | { readonly outcome: 'none' }
  /** The member folders, relative to the root with `/`, sorted; the root itself is no member. */
  | {
      readonly outcome: 'found';
      readonly source: WorkspaceSource;
      readonly members: readonly string[];
    }
  | { readonly outcome: 'unknown'; readonly reason: WorkspaceUnknownReason };

/** At most this many bytes of `pnpm-workspace.yaml`. */
const maximumDeclarationBytes = 1024 * 1024;
/** At most this many members, the bound of one step's members. */
const maximumMembers = 4096;
/** Files that declare members in forms this reader does not read. */
const foreignDeclarations = ['lerna.json', 'rush.json'];
/** Folders pnpm and npm leave out of a `*` match. */
const ignoredFolders = new Set(['node_modules', 'bower_components']);

class Unread extends Error {
  readonly reason: WorkspaceUnknownReason;
  constructor(reason: WorkspaceUnknownReason) {
    super(reason);
    this.name = 'WorkspaceUnread';
    this.reason = reason;
  }
}

/** A folder or file name a step can carry: no `.` or `..`, no leading `-` or `+`. */
const carriedName = /^(?![-+])(?!\.\.?$)[A-Za-z0-9._+-]+$/u;

/** The segments of a pattern, each a carried literal name or `*`. */
function patternSegments(pattern: string): readonly string[] {
  const segments = pattern.split('/');
  if (
    !segments.every(
      (segment) => segment === '*' || (carriedName.test(segment) && !ignoredFolders.has(segment)),
    )
  )
    throw new Unread('pattern_unread');
  return segments;
}

// The YAML subset. Plain words start with a character that opens no other YAML node and hold no
// `: `, ` #` or trailing `:`; quoted strings hold no escape and end on their line.
const plainWord = String.raw`[A-Za-z0-9._/^~<=](?:[A-Za-z0-9._/*+@^~<>=-]|:(?=[^ ])| (?=[^ #]))*`;
const singleQuoted = String.raw`'[^']*'`;
const doubleQuoted = String.raw`"[^"\\]*"`;
const scalar = `(?:${plainWord}|${singleQuoted}|${doubleQuoted})`;
const comment = String.raw`(?: +#.*)?`;
const blankLine = /^ *(?:#.*)?$/u;
const entryLine = new RegExp(String.raw`^( *)(${scalar}):(?: +(${scalar}))?${comment}$`, 'u');
const itemLine = new RegExp(String.raw`^( +)- +(${scalar})${comment}$`, 'u');
const plainKey = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;
/**
 * Plain words YAML reads as no string, in its core schema or in YAML 1.1: null, booleans, numbers,
 * infinities, dates. pnpm refuses such a package item, so the reading is unknown; a quoted word is a
 * string.
 */
const nonStringWord =
  /^(?:~|null|true|false|yes|no|on|off|y|n|[-+.]?[0-9].*|[-+]?\.(?:inf|nan))$/iu;
/** Code points that break a line in some YAML version, besides the control characters, and a byte-order mark. */
const lineBreakingCodes: ReadonlySet<number> = new Set([0x7f, 0x85, 0x2028, 0x2029, 0xfeff]);
/** Whether the line holds a control character, a character that breaks a line, or a byte-order mark. */
function breaksLine(line: string): boolean {
  for (const character of line) {
    const code = character.codePointAt(0)!;
    if (code < 0x20 || lineBreakingCodes.has(code)) return true;
  }
  return false;
}

const unquoted = (value: string) =>
  value.startsWith("'") || value.startsWith('"') ? value.slice(1, -1) : value;

/** The patterns of `pnpm-workspace.yaml` in the fixed form. */
function pnpmPatterns(bytes: Uint8Array): readonly string[] {
  if (bytes.length > maximumDeclarationBytes) throw new Unread('declaration_unread');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new Unread('declaration_unread');
  }
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const keys = new Set<string>();
  let patterns: string[] | null = null;
  let current: string | null = null;
  let itemIndent: number | null = null;
  for (const line of lines) {
    if (breaksLine(line)) throw new Unread('declaration_unread');
    if (blankLine.test(line)) continue;
    const entry = entryLine.exec(line);
    const item = entry === null ? itemLine.exec(line) : null;
    if (entry === null && item === null) throw new Unread('declaration_unread');
    const indent = (entry ?? item)![1]!.length;
    if (indent === 0) {
      // A top-level entry: a plain key, once.
      const key = entry === null ? null : entry[2]!;
      if (key === null || !plainKey.test(key) || keys.has(key))
        throw new Unread('declaration_unread');
      keys.add(key);
      current = key;
      if (key === 'packages') {
        if (entry![3] !== undefined) throw new Unread('declaration_unread');
        patterns = [];
      }
      continue;
    }
    if (current === null) throw new Unread('declaration_unread');
    if (current !== 'packages') continue;
    // Below `packages`: only items, all at one indentation.
    if (item === null || (itemIndent !== null && indent !== itemIndent))
      throw new Unread('declaration_unread');
    itemIndent = indent;
    const value = item[2]!;
    const quoted = value.startsWith("'") || value.startsWith('"');
    if (!quoted && nonStringWord.test(value)) throw new Unread('declaration_unread');
    patterns!.push(unquoted(value));
  }
  if (patterns === null || patterns.length === 0) throw new Unread('declaration_unread');
  return patterns;
}

/** The patterns of the manifest's `workspaces` field, `null` when it has none. */
function manifestPatterns(manifest: Readonly<Record<string, unknown>>): readonly string[] | null {
  if (!Object.hasOwn(manifest, 'workspaces')) return null;
  const field = manifest['workspaces'];
  if (
    !Array.isArray(field) ||
    field.length === 0 ||
    !field.every((pattern) => typeof pattern === 'string')
  )
    throw new Unread('declaration_unread');
  return field as string[];
}

/** What `lstat` says of `path`, `null` when nothing is there; other errors are unreadable. */
function entryAt(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Unread('folder_unread');
  }
}

function entriesOf(root: string, folder: string): readonly Dirent[] {
  try {
    return readdirSync(join(root, folder), { withFileTypes: true });
  } catch {
    throw new Unread('folder_unread');
  }
}

const below = (folder: string, name: string) => (folder === '' ? name : `${folder}/${name}`);

/** Whether `folder` holds a regular `package.json`; a link or another kind there is unreadable. */
function holdsManifest(root: string, folder: string): boolean {
  const entry = entryAt(join(root, folder, 'package.json'));
  if (entry === null) return false;
  if (!entry.isFile()) throw new Unread('folder_unread');
  return true;
}

/**
 * The members the segments match from `folder`. A link on the way is unreadable. A hidden or
 * ignored folder that `*` meets, or a name a step cannot carry, is unreadable only when the rest of
 * the pattern would find a member through it.
 */
function membersMatching(root: string, folder: string, segments: readonly string[]): string[] {
  if (segments.length === 0) return holdsManifest(root, folder) ? [folder] : [];
  const [segment, ...rest] = segments as [string, ...string[]];
  const found: string[] = [];
  for (const entry of entriesOf(root, folder)) {
    if (segment !== '*' && entry.name !== segment) {
      // A file system that ignores case may let the tool match a name the pattern spells otherwise.
      if (entry.name.toLowerCase() === segment.toLowerCase()) throw new Unread('folder_unread');
      continue;
    }
    if (entry.isSymbolicLink()) throw new Unread('folder_unread');
    if (!entry.isDirectory()) continue;
    const members = membersMatching(root, below(folder, entry.name), rest);
    const ordinary =
      segment !== '*' ||
      (!entry.name.startsWith('.') &&
        !ignoredFolders.has(entry.name) &&
        carriedName.test(entry.name));
    if (ordinary) found.push(...members);
    else if (members.length > 0) throw new Unread('folder_unread');
  }
  return found;
}

function readDeclaration(root: string): WorkspaceDeclaration {
  const manifest = readProjectManifest(root);
  if (manifest === null) return { outcome: 'unknown', reason: 'manifest_unread' };
  for (const name of foreignDeclarations)
    if (entryAt(join(root, name)) !== null)
      return { outcome: 'unknown', reason: 'foreign_declaration' };
  const fromManifest = manifestPatterns(manifest);
  const file = entryAt(join(root, 'pnpm-workspace.yaml'));
  if (file !== null && fromManifest !== null)
    return { outcome: 'unknown', reason: 'two_declarations' };
  let source: WorkspaceSource;
  let patterns: readonly string[];
  if (file !== null) {
    if (!file.isFile()) throw new Unread('declaration_unread');
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(join(root, 'pnpm-workspace.yaml'));
    } catch {
      throw new Unread('declaration_unread');
    }
    source = 'pnpm-workspace.yaml';
    patterns = pnpmPatterns(bytes);
  } else if (fromManifest !== null) {
    source = 'package.json';
    patterns = fromManifest;
  } else return { outcome: 'none' };
  const members = new Set<string>();
  for (const pattern of patterns)
    for (const member of membersMatching(root, '', patternSegments(pattern))) members.add(member);
  if (members.size > maximumMembers) throw new Unread('folder_unread');
  return { outcome: 'found', source, members: [...members].sort() };
}

/**
 * The workspace declaration of the project at `root` (an absolute path): none, its members, or
 * unknown with the reason the fixed form gave.
 */
export function readWorkspaces(root: string): WorkspaceDeclaration {
  try {
    return readDeclaration(root);
  } catch (error) {
    if (error instanceof Unread) return { outcome: 'unknown', reason: error.reason };
    throw error;
  }
}

export type PackageDeclarations =
  | {
      readonly outcome: 'read';
      /** Whether the root's manifest declares the package. */
      readonly atRoot: boolean;
      /** Every workspace member, sorted; none without a workspace declaration. */
      readonly members: readonly string[];
      /** The members whose manifests declare the package, sorted. */
      readonly declaring: readonly string[];
    }
  | { readonly outcome: 'unknown'; readonly reason: 'manifest_unread' | 'workspace_unread' };

/** Dependency fields npm reads that this reading does not count as a declaration. */
const unreadDependencyFields = ['peerDependencies', 'optionalDependencies'];

/**
 * Whether a manifest declares `name` among its dependencies or development dependencies (as
 * `dependsOn` reads them); `null` when a dependency field is broken or `name` stands in a field
 * this reading does not count.
 */
function declares(manifest: Readonly<Record<string, unknown>>, name: string): boolean | null {
  const uses = dependsOn(manifest, name);
  if (uses === null) return null;
  for (const field of unreadDependencyFields) {
    if (!Object.hasOwn(manifest, field)) continue;
    const entries = manifest[field];
    if (
      typeof entries !== 'object' ||
      entries === null ||
      Array.isArray(entries) ||
      Object.hasOwn(entries, name)
    )
      return null;
  }
  return uses;
}

/**
 * Where the project at `root` declares the package `name`: in the root's manifest and in which
 * workspace members' manifests, read completely or not at all. A broken manifest, `name` in a
 * peer or optional dependency field, or a workspace declaration outside its fixed form is
 * unknown, so "declared nowhere" is an answer only after every manifest was read.
 */
export function readDeclarations(root: string, name: string): PackageDeclarations {
  const manifest = readProjectManifest(root);
  const atRoot = manifest === null ? null : declares(manifest, name);
  if (atRoot === null) return { outcome: 'unknown', reason: 'manifest_unread' };
  const workspaces = readWorkspaces(root);
  if (workspaces.outcome === 'unknown') return { outcome: 'unknown', reason: 'workspace_unread' };
  const members = workspaces.outcome === 'found' ? workspaces.members : [];
  const declaring: string[] = [];
  for (const member of members) {
    const own = readProjectManifest(join(root, ...member.split('/')));
    const memberDeclares = own === null ? null : declares(own, name);
    if (memberDeclares === null) return { outcome: 'unknown', reason: 'manifest_unread' };
    if (memberDeclares) declaring.push(member);
  }
  return { outcome: 'read', atRoot, members, declaring };
}
