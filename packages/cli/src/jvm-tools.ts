// Folders left by Gradle and Maven plugins, by the file that declares them.
import { posix } from 'node:path';
import { tokenizeGradle } from './presets/java-gradle-settings.ts';
import { declarations } from './presets/rust.ts';

export const JVM_FOLDERS: readonly string[] = ['.kotlin', '.quarkus'];

const GRADLE_FILE = /^(?:build|settings)\.gradle(?:\.kts)?$/u;
const CATALOG = /\.versions\.toml$/u;
const CATALOG_FIELD = /[{,]\s*(id|module|group|name)\s*=\s*["']([^"']+)["']/gu;
const KOTLIN = 'org.jetbrains.kotlin';
const KOTLIN_PLUGIN = /^org\.jetbrains\.kotlin:kotlin-gradle-plugin(?::|$)/u;

/** The ids of the plugins that a build applies. A library with such a name brings no plugin. */
function pluginsIn(name: string, text: string): readonly string[] {
  if (name === 'pom.xml')
    return [
      ...text
        .replace(/<!--[\s\S]*?-->/gu, '')
        .matchAll(/<artifactId>\s*([\w.-]+)\s*<\/artifactId>/gu),
    ].map((found) => found[1]!);
  return CATALOG.test(name) ? catalogPlugins(text) : gradlePlugins(text);
}

function catalogPlugins(text: string): string[] {
  const ids: string[] = [];
  let plugins = false;
  for (const line of declarations(text) ?? []) {
    if (line.startsWith('[')) {
      plugins = /^\[\s*plugins\s*\]$/u.test(line);
      continue;
    }
    const plain = /^[^=]+=\s*["']([^"']+)["']$/u.exec(line)?.[1];
    const { id, module, group, name } = Object.fromEntries(
      [...line.matchAll(CATALOG_FIELD)].map((match) => [match[1]!, match[2]!]),
    );
    const plugin = id ?? plain?.split(':')[0];
    if (plugins && plugin) ids.push(plugin);
    if (KOTLIN_PLUGIN.test(plain ?? module ?? `${group}:${name}`)) ids.push(KOTLIN);
  }
  return ids;
}

function gradlePlugins(text: string): string[] {
  const ids: string[] = [];
  const blocks: string[] = [];
  const tokens = tokenizeGradle(text);
  const code = tokens.map((token) => (token.kind === 'string' ? '' : token.value));
  for (const [i, token] of tokens.entries()) {
    const previous = tokens[i - 1];
    if (code[i] === '{') blocks.push(previous?.kind === 'ident' ? previous.value : '');
    if (code[i] === '}') blocks.pop();
    const inPlugins = blocks.at(-1) === 'plugins';
    const before = (...words: string[]) =>
      words.every((word, j) => code[i - words.length + j] === word);
    // Groovy may leave out the bracket.
    const call = (...words: string[]) => before(...words) || before(...words, '(');
    if (inPlugins && code[i] === '`' && before('`', 'kotlin', '-', 'dsl')) ids.push(KOTLIN);
    if (token.kind !== 'string') continue;
    if (KOTLIN_PLUGIN.test(token.value)) ids.push(KOTLIN);
    if (token.dynamic || code[i + 1] === '+' || !/^[\w.-]+$/u.test(token.value)) continue;
    if (before('kotlin', '(') && (inPlugins || token.value === 'gradle-plugin')) ids.push(KOTLIN);
    if (
      (inPlugins && call('id')) ||
      before('apply', 'plugin', ':') ||
      before('apply', '(', 'plugin', ':') ||
      before('apply', '(', 'plugin', '=') ||
      (blocks.at(-1) === 'apply' && call('plugin')) ||
      call('plugins', '.', 'apply') ||
      call('pluginManager', '.', 'apply')
    )
      ids.push(token.value);
  }
  return ids;
}

/** The folders that the declared plugins fill, each in the root of its build. */
export function buildFolders(
  path: string,
  paths: ReadonlySet<string>,
  read: (path: string) => string | null,
): readonly string[] {
  const name = posix.basename(path);
  const maven = name === 'pom.xml';
  if (!maven && !GRADLE_FILE.test(name) && !CATALOG.test(name)) return [];
  const plugins = pluginsIn(name, read(path) ?? '');
  const found = [
    // The Kotlin plugin for Maven leaves no such folder.
    ...(!maven &&
    plugins.some((id) => /^(?:org\.jetbrains\.kotlin(?:\.|$)|kotlin(?:-|$))/u.test(id))
      ? ['.kotlin']
      : []),
    ...(plugins.some((id) => id === 'io.quarkus' || id === 'quarkus-maven-plugin')
      ? ['.quarkus']
      : []),
  ];
  if (found.length === 0) return [];
  let build = posix.dirname(path);
  const isRoot = (folder: string) =>
    ['settings.gradle', 'settings.gradle.kts'].some((file) => paths.has(posix.join(folder, file)));
  if (!maven)
    for (let at = build; ; at = posix.dirname(at)) {
      if (isRoot(at)) build = at;
      if (isRoot(at) || at === '.') break;
    }
  return found.map((folder) => posix.join(build, folder));
}
