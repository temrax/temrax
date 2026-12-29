// Which tests of a Rust package an ordinary run starts. Cargo leaves out what waits for a feature
// that is off, and the runner leaves out what is marked `#[ignore]`, both without a word. This reads
// attributes alone. A test it cannot place counts as one that runs.
import { posix } from 'node:path';

export interface PackageTests {
  /** Whether some test runs without a further option. */
  readonly runs: boolean;
  /** The files in which each test that waits for no feature is marked `#[ignore]`. */
  readonly ignoredFiles: readonly string[];
  /** The features that are off and that tests wait for, sorted. */
  readonly features: readonly string[];
}

/** An item of the source with the attributes in front of it. */
interface Item {
  readonly at: number;
  readonly indentation: string;
  readonly attributes: string;
  readonly text: string;
}

const testAttribute = /#\s*\[\s*(?:\w+::)*(?:test|rstest|test_case|[a-z_]+_test)\s*[\](]/u;
const testAnywhere = new RegExp(`(?:^|[;{}\\]])[ \\t]*${testAttribute.source}`, 'gmu');

/** Whether the source holds a test, whatever it waits for. */
export const holdsTest = (source: string): boolean => source.search(testAnywhere) >= 0;

/** The end of the attribute that starts at `from`. Brackets inside a text do not count. */
function attributeEnd(source: string, from: number): number {
  const pieces = /"(?:[^"\\]|\\[\s\S])*"|[[\]]/gu;
  pieces.lastIndex = from;
  let depth = 0;
  for (let piece = pieces.exec(source); piece; piece = pieces.exec(source)) {
    if (piece[0] === '[') depth += 1;
    if (piece[0] === ']') depth -= 1;
    if (depth === 0 && piece[0] === ']') return pieces.lastIndex;
  }
  return source.length;
}

function itemsIn(source: string): readonly Item[] {
  const items: Item[] = [];
  const start = /(?<=^|[;{}])([ \t]*)(?=#\s*\[)/gmu;
  for (let found = start.exec(source); found; found = start.exec(source)) {
    const at = found.index + found[0].length;
    let end = at;
    let attributes = '';
    while (/^#\s*\[/u.test(source.slice(end, end + 8))) {
      const next = attributeEnd(source, end);
      attributes += source.slice(end, next);
      // Comments may stand between two attributes.
      end = next + /^(?:\s|\/\/[^\n]*\n)*/u.exec(source.slice(next))![0].length;
    }
    const text = /^[^\n]*/u.exec(source.slice(end))![0];
    items.push({ at, indentation: found[1]!, attributes, text });
    start.lastIndex = Math.max(end, at + 1);
  }
  return items;
}

/** What a condition says: `null` for one about the platform or the compiler. */
type Truth = boolean | null;

function argumentsIn(text: string): readonly string[] {
  const parts = [''];
  let depth = 0;
  for (const character of text) {
    if (character === '(') depth += 1;
    if (character === ')') depth -= 1;
    if (character === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += character;
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

function truthOf(condition: string, isOn: (feature: string) => boolean): Truth {
  const [, operator, inside] = /^(all|any|not)\s*\(([\s\S]*)\)$/u.exec(condition) ?? [];
  if (operator === undefined) {
    if (condition === 'test') return true;
    const feature = /^feature\s*=\s*"([^"]*)"$/u.exec(condition);
    return feature === null ? null : isOn(feature[1]!);
  }
  const parts = argumentsIn(inside!).map((part) => truthOf(part, isOn));
  if (operator === 'not') return parts[0] === false ? true : parts[0] === true ? false : null;
  const deciding = operator === 'any';
  return parts.includes(deciding) ? deciding : parts.includes(null) ? null : !deciding;
}

/** The features that are off and without which the `cfg` attributes hide what follows them. */
function missingFeatures(
  attributes: string,
  isOn: (feature: string) => boolean,
): readonly string[] {
  return [...attributes.matchAll(/#!?\s*\[\s*cfg\s*\(([\s\S]*?)\)\s*\]/gu)].flatMap(([, text]) => {
    const condition = text!.trim();
    if (truthOf(condition, isOn) !== false) return [];
    const named = condition.replace(/\bnot\s*\([^()]*\)/gu, '');
    return [...named.matchAll(/\bfeature\s*=\s*"([^"]*)"/gu)]
      .map(([, feature]) => feature!)
      .filter((feature) => !isOn(feature));
  });
}

const moduleItem = /^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+(\w+)\s*([;{])/u;
const externalModDecl = /(?:^|[;{}])[ \t]*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gmu;
const pathAttribute = /#\s*\[\s*path\s*=\s*"([^"]+)"\s*\]/u;
/** Files whose modules lie beside them. Those of any other file lie in a folder with its name. */
const besideModules = /(?:^|\/)(?:lib|main|mod)\.rs$|(?:^|\/)tests\/[^/]+\.rs$/u;

function resolveExternalModule(
  path: string,
  name: string,
  explicitPath: string | null,
  sources: ReadonlyMap<string, string | null>,
): string {
  if (explicitPath !== null) {
    return posix.normalize(posix.join(posix.dirname(path), explicitPath)).replace(/\.rs$/u, '');
  }
  const childDir = besideModules.test(path) ? posix.dirname(path) : path.slice(0, -3);
  const standard = posix.join(childDir, name);
  if (sources.has(`${standard}.rs`) || sources.has(`${standard}/mod.rs`)) return standard;
  const sibling = posix.join(posix.dirname(path), name);
  if (sources.has(`${sibling}.rs`) || sources.has(`${sibling}/mod.rs`)) return sibling;
  return standard;
}

/** A part of a file or a module in another file that waits for features. */
interface Waiting {
  readonly features: readonly string[];
  readonly from: number;
  readonly to: number;
}

/**
 * Reads the `sources` of one package. `targets` holds the features that the manifest itself asks for
 * before it builds a test file.
 */
export function packageTests(
  sources: ReadonlyMap<string, string | null>,
  isOn: (feature: string) => boolean,
  targets: ReadonlyMap<string, readonly string[]>,
): PackageTests {
  const modules = new Map<string, string[]>();
  const addModuleFeatures = (target: string, extra: readonly string[]) => {
    if (extra.length === 0) return;
    const list = modules.get(target) ?? [];
    for (const feature of extra) if (!list.includes(feature)) list.push(feature);
    modules.set(target, list);
  };
  const childLinks: { readonly parent: string; readonly child: string }[] = [];
  const files = [...sources].map(([path, source]) => {
    if (source === null) return { path, items: [], waiting: [], isRead: false };
    const items = itemsIn(source);
    const whole = [
      ...missingFeatures(/^(?:\s|\/\/[^\n]*\n|#!\s*\[[^\n]*\n)*/u.exec(source)![0], isOn),
      ...(targets.get(path) ?? []).filter((feature) => !isOn(feature)),
    ];
    const waiting: Waiting[] =
      whole.length > 0 ? [{ features: whole, from: 0, to: source.length }] : [];
    const attributedExternalMods = new Set<string>();
    for (const { at, indentation, attributes, text } of items) {
      const [, name, opening] = moduleItem.exec(text) ?? [];
      if (name === undefined) continue;
      const ownFeatures = missingFeatures(attributes, isOn);
      const explicitPath = pathAttribute.exec(attributes)?.[1] ?? null;
      if (opening === '{') {
        if (ownFeatures.length > 0) {
          const end = source.indexOf(`\n${indentation}}`, at);
          if (end >= 0) waiting.push({ features: ownFeatures, from: at, to: end });
        }
      } else {
        attributedExternalMods.add(name);
        const resolved = resolveExternalModule(path, name, explicitPath, sources);
        childLinks.push({ parent: path, child: resolved });
        addModuleFeatures(resolved, [...whole, ...ownFeatures]);
      }
    }
    for (const match of source.matchAll(externalModDecl)) {
      const name = match[1]!;
      if (attributedExternalMods.has(name)) continue;
      const resolved = resolveExternalModule(path, name, null, sources);
      childLinks.push({ parent: path, child: resolved });
      if (whole.length > 0) addModuleFeatures(resolved, whole);
    }
    const tests = items.filter(({ attributes }) => testAttribute.test(attributes));
    // A test that stands where no item was found, as inside a macro, counts as one that runs.
    const isRead = [...source.matchAll(testAnywhere)].length <= countTests(tests);
    return { path, items: tests, waiting, isRead };
  });
  let changed = true;
  while (changed) {
    changed = false;
    for (const { parent, child } of childLinks) {
      const inherited = [...modules].flatMap(([module, needed]) =>
        parent === `${module}.rs` || parent.startsWith(`${module}/`) ? needed : [],
      );
      if (inherited.length === 0) continue;
      const before = modules.get(child)?.length ?? 0;
      addModuleFeatures(child, inherited);
      if ((modules.get(child)?.length ?? 0) > before) changed = true;
    }
  }
  const features = new Set<string>();
  let runs = false;
  const ignoredFiles: string[] = [];
  for (const { path, items, waiting, isRead } of files) {
    const ofModule = [...modules].flatMap(([module, needed]) =>
      path === `${module}.rs` || path.startsWith(`${module}/`) ? needed : [],
    );
    let ignored = 0;
    let started = !isRead && ofModule.length === 0 ? 1 : 0;
    for (const { at, attributes } of items) {
      const needed = [
        ...ofModule,
        ...waiting.filter(({ from, to }) => at >= from && at < to).flatMap((part) => part.features),
        ...missingFeatures(attributes, isOn),
      ];
      for (const feature of needed) features.add(feature);
      if (needed.length > 0) continue;
      if (/#\s*\[\s*ignore\b/u.test(attributes)) ignored += 1;
      else started += 1;
    }
    if (started > 0) runs = true;
    else if (ignored > 0) ignoredFiles.push(path);
  }
  return { runs, ignoredFiles, features: [...features].sort() };
}

const countTests = (items: readonly Item[]) =>
  items.reduce(
    (sum, { attributes }) =>
      sum + [...attributes.matchAll(new RegExp(testAttribute.source, 'gu'))].length,
    0,
  );

/** Advances `from` past whitespace, line comments, and nested Rust block comments. */
function skipTrivia(source: string, from: number): number {
  let at = from;
  while (at < source.length) {
    const ch = source[at]!;
    if (/\s/u.test(ch)) {
      at += 1;
      continue;
    }
    if (ch === '/' && source[at + 1] === '/') {
      const nl = source.indexOf('\n', at + 2);
      at = nl < 0 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && source[at + 1] === '*') {
      let depth = 1;
      at += 2;
      while (at < source.length && depth > 0) {
        if (source[at] === '/' && source[at + 1] === '*') {
          depth += 1;
          at += 2;
        } else if (source[at] === '*' && source[at + 1] === '/') {
          depth -= 1;
          at += 2;
        } else {
          at += 1;
        }
      }
      continue;
    }
    break;
  }
  return at;
}

/**
 * Whether crate-level inner attributes at the top of `source` enable an unstable `#![feature(...)]`
 * unconditionally or under a `cfg_attr` condition that is definitely active during ordinary tests
 * (such as `#![cfg_attr(test, feature(test))]`). Conditions like `nightly`, `docsrs`, or off
 * features stay false so stable crates are never skipped.
 */
export function hasActiveNightlyFeature(
  source: string,
  isOn: (feature: string) => boolean,
): boolean {
  let at = skipTrivia(source, 0);
  while (at < source.length && source[at] === '#') {
    const bang = skipTrivia(source, at + 1);
    if (source[bang] !== '!') break;
    const open = skipTrivia(source, bang + 1);
    if (source[open] !== '[') break;
    const end = attributeEnd(source, open);
    const inner = source.slice(open + 1, end - 1).trim();
    if (/^feature\s*\(/u.test(inner)) return true;
    const cfgAttr = /^cfg_attr\s*\(([\s\S]*)\)$/u.exec(inner);
    if (cfgAttr) {
      const args = argumentsIn(cfgAttr[1]!);
      if (
        args.length >= 2 &&
        args.slice(1).some((attr) => /^feature\s*\(/u.test(attr)) &&
        truthOf(args[0]!, isOn) === true
      )
        return true;
    }
    at = skipTrivia(source, end);
  }
  return false;
}

/** First compiled crate root of a package that requires nightly `#![feature(...)]`, or `null`. */
export function nightlyFeatureFile(
  sources: ReadonlyMap<string, string | null>,
  isOn: (feature: string) => boolean,
  crateRoots: readonly string[],
): string | null {
  for (const path of crateRoots) {
    const source = sources.get(path);
    if (source !== undefined && source !== null && hasActiveNightlyFeature(source, isOn))
      return path;
  }
  return null;
}
