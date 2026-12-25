// The build configuration of one target, read in a fixed form (REQ-STACK-001 build part,
// REQ-STACK-007): where the project's own compiler writes is in the project's TypeScript
// configuration, so the adapter reads exactly the part that decides it and nothing else. The
// configuration is input the compiler reads; it never names the command. Anything outside the form
// is `unread`, never a guess: a build whose destination is not known is refused, never run.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isInside } from '@temrax/core/project-files';
import { compilerOptionTypes, type OptionType } from './typescript-options.ts';

/** Why a build configuration could not be read in the fixed form. */
export type BuildConfigurationGap =
  | 'unreadable'
  | 'not_json'
  | 'unknown_key'
  | 'unknown_option'
  | 'writes_elsewhere'
  | 'invalid_value'
  | 'extends_unsupported'
  | 'extends_cycle';

export type BuildConfiguration =
  | {
      readonly outcome: 'read';
      /** Whether the compiler emits anything with this configuration. */
      readonly emits: boolean;
      /** Repository-relative output folders (`outDir`, then `declarationDir`), `null` when unset. */
      readonly outDir: string | null;
      readonly declarationDir: string | null;
      /** Every configuration file read, the target's own first, repository-relative. */
      readonly files: readonly string[];
    }
  | { readonly outcome: 'unread'; readonly gap: BuildConfigurationGap; readonly file: string };

/** At most this many bytes per configuration file and this many files in an `extends` chain. */
export const maximumConfigurationBytes = 1024 * 1024;
export const maximumExtendsDepth = 8;

const topLevelKeys = new Set([
  'compilerOptions',
  'exclude',
  'extends',
  'files',
  'include',
  'references',
]);

/** Options that write outside the output folders; named so the refusal says why. */
const writesElsewhere = new Set(['generateCpuProfile', 'generateTrace', 'out', 'outFile']);
const booleanOptions = ['composite', 'declaration', 'emitDeclarationOnly', 'incremental', 'noEmit'];
const folderOptions = ['declarationDir', 'outDir'] as const;

type Gap = { readonly gap: BuildConfigurationGap; readonly file: string };
const gap = (kind: BuildConfigurationGap, file: string): Gap => ({ gap: kind, file });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const isStrings = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Whether `value` is one TypeScript's option table allows for an option of type `type`. */
function fitsType(type: OptionType, value: unknown): boolean {
  if (typeof type !== 'string') {
    const allowed = 'enum' in type ? type.enum : type.list;
    const fits = (item: unknown) =>
      typeof item === 'string' && allowed.includes(item.toLowerCase());
    return 'enum' in type ? fits(value) : Array.isArray(value) && value.every(fits);
  }
  switch (type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0;
    case 'strings':
      return isStrings(value);
    case 'objects':
      // `plugins`: each entry names its plugin.
      return (
        Array.isArray(value) &&
        value.every((item) => isRecord(item) && typeof item['name'] === 'string')
      );
    case 'object':
      // `paths`: each pattern maps to a list of substitutions.
      return isRecord(value) && Object.values(value).every(isStrings);
  }
}

/** Whether a top-level key other than `compilerOptions` and `extends` has its own form. */
function fitsTopLevel(key: string, value: unknown): boolean {
  if (key !== 'references') return isStrings(value);
  return (
    Array.isArray(value) &&
    value.every(
      (reference) =>
        isRecord(reference) &&
        typeof reference['path'] === 'string' &&
        Object.keys(reference).every(
          (name) =>
            name === 'path' ||
            ((name === 'prepend' || name === 'circular') && typeof reference[name] === 'boolean'),
        ),
    )
  );
}

/**
 * A relative configuration path as `extends` may name it: `./` or `../`, a `.json` file. Each
 * slash ends exactly one segment, so a value is read once from left to right, however many
 * segments it has. As before, a doubled slash counts as an empty segment, except in `.//file.json`,
 * where it follows the dot prefix directly.
 */
const extendsPattern =
  /^\.\.?\/(?!\/[^/]*$)(?:[^\\/:*?"<>|\u0000-\u001f]*\/)*[^\\/:*?"<>|\u0000-\u001f]+\.json$/u;

/** Folder options as they hold after the `extends` chain: repository-relative, nearest wins. */
interface Effective {
  emitFlags: Map<string, boolean>;
  folders: Map<(typeof folderOptions)[number], string>;
}

/**
 * Reads one configuration file (repository-relative `file`) in the fixed form and folds it into
 * `effective` below what nearer files already set, then follows its `extends`.
 */
function readChain(root: string, file: string, seen: string[], effective: Effective): Gap | null {
  if (seen.includes(file)) return gap('extends_cycle', file);
  if (seen.length >= maximumExtendsDepth) return gap('extends_unsupported', file);
  seen.push(file);
  const absolute = join(root, ...file.split('/'));
  let text: string;
  try {
    // A regular file reached without a link at any step, really inside the checkout.
    const segments = file.split('/');
    for (let end = 1; end <= segments.length; end += 1) {
      const entry = lstatSync(join(root, ...segments.slice(0, end)));
      if (entry.isSymbolicLink()) return gap('unreadable', file);
      if (end === segments.length && (!entry.isFile() || entry.size > maximumConfigurationBytes))
        return gap('unreadable', file);
    }
    if (!isInside(realpathSync(root), realpathSync(absolute))) return gap('unreadable', file);
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      readFileSync(absolute),
    );
  } catch {
    return gap('unreadable', file);
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    // TypeScript also reads comments and trailing commas; the fixed form is plain JSON.
    return gap('not_json', file);
  }
  if (!isRecord(document)) return gap('not_json', file);
  for (const key of Object.keys(document)) {
    if (!topLevelKeys.has(key)) return gap('unknown_key', file);
    if (key !== 'compilerOptions' && key !== 'extends' && !fitsTopLevel(key, document[key]))
      return gap('invalid_value', file);
  }
  const folder = posix.dirname(file);
  if (Object.hasOwn(document, 'compilerOptions')) {
    const options = document['compilerOptions'];
    if (!isRecord(options)) return gap('invalid_value', file);
    for (const [key, value] of Object.entries(options)) {
      if (writesElsewhere.has(key)) return gap('writes_elsewhere', file);
      const type = compilerOptionTypes.get(key);
      if (type === undefined) return gap('unknown_option', file);
      // Every value as TypeScript's table allows it, not only the ones that decide the outputs.
      if (!fitsType(type, value)) return gap('invalid_value', file);
    }
    for (const key of booleanOptions) {
      if (!Object.hasOwn(options, key)) continue;
      const value = options[key];
      if (typeof value !== 'boolean') return gap('invalid_value', file);
      if (!effective.emitFlags.has(key)) effective.emitFlags.set(key, value);
    }
    for (const key of folderOptions) {
      if (!Object.hasOwn(options, key)) continue;
      const value = options[key];
      // A path TypeScript would expand (`${configDir}`) or that is absolute is not read.
      if (
        typeof value !== 'string' ||
        value.length === 0 ||
        value.includes('$') ||
        value.includes('\\') ||
        posix.isAbsolute(value) ||
        /^[A-Za-z]:/u.test(value)
      )
        return gap('invalid_value', file);
      // A path in an extended file is relative to that file, as TypeScript resolves it.
      if (!effective.folders.has(key)) effective.folders.set(key, posix.join(folder, value));
    }
  }
  if (!Object.hasOwn(document, 'extends')) return null;
  const parent = document['extends'];
  if (typeof parent !== 'string' || !extendsPattern.test(parent))
    return gap('extends_unsupported', file);
  const next = posix.normalize(posix.join(folder, parent));
  if (next === '..' || next.startsWith('../')) return gap('extends_unsupported', file);
  return readChain(root, next, seen, effective);
}

/**
 * The build configuration `file` (repository-relative) of the checkout at `root`, with its
 * relative `extends` chain. Output folders come back repository-relative and normalized; one that
 * climbs out of the checkout comes back as given (`..` first), for the caller to refuse.
 */
export function readBuildConfiguration(root: string, file: string): BuildConfiguration {
  const effective: Effective = { emitFlags: new Map(), folders: new Map() };
  const seen: string[] = [];
  const failed = readChain(root, file, seen, effective);
  if (failed !== null) return { outcome: 'unread', ...failed };
  const normalized = (key: (typeof folderOptions)[number]) => {
    const value = effective.folders.get(key);
    return value === undefined ? null : posix.normalize(value).replace(/\/$/u, '');
  };
  return {
    outcome: 'read',
    emits: effective.emitFlags.get('noEmit') !== true,
    outDir: normalized('outDir'),
    declarationDir: normalized('declarationDir'),
    files: [...seen],
  };
}
