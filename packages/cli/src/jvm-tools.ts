// Which folders the plugins of a Gradle or Maven build leave in the project, by the file that declares the plugin.
import { posix } from 'node:path';
import { declarations } from './presets/rust.ts';

export const JVM_FOLDERS: readonly string[] = ['.kotlin', '.quarkus'];

const GRADLE_FILE = /^(?:build|settings)\.gradle(?:\.kts)?$/u;
const CATALOG = /\.versions\.toml$/u;

/** The ids of the plugins that a build applies. A library with such a name brings no plugin. */
function pluginsIn(name: string, text: string): readonly string[] {
  if (name === 'pom.xml')
    return [
      ...text
        .replace(/<!--[\s\S]*?-->/gu, '')
        .matchAll(/<artifactId>\s*([\w.-]+)\s*<\/artifactId>/gu),
    ].map((found) => found[1]!);
  if (CATALOG.test(name)) {
    let table = '';
    return (declarations(text) ?? []).flatMap((line) => {
      const header = /^\[\s*([\w.-]+)\s*\]$/u.exec(line);
      if (header) table = header[1]!;
      return table === 'plugins' || line.includes('kotlin-gradle-plugin')
        ? [...line.matchAll(/["']([^"':]+)/gu)].map((found) => found[1]!)
        : [];
    });
  }
  // A string can hold what looks like a comment, such as "**/*.kt".
  const code = text.replace(
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu,
    '$1',
  );
  const blocks = [...code.matchAll(/\bplugins\s*\{([^{}]*)\}/gu)]
    .map((found) => found[1]!)
    .join('\n');
  return [
    ...[...blocks.matchAll(/\bid\s*\(?\s*["']([\w.-]+)["']/gu)].map((found) => found[1]!),
    // `kotlin("jvm")` and `kotlin-dsl` in backquotes are names of their own there.
    ...(/\bkotlin\s*\(\s*["']|`kotlin-dsl`/u.test(blocks) ? ['org.jetbrains.kotlin'] : []),
    ...[...code.matchAll(/\bapply\s*\(?\s*plugin\s*[:=]\s*["']([\w.-]+)["']/gu)].map(
      (found) => found[1]!,
    ),
    ...(/["']org\.jetbrains\.kotlin:kotlin-gradle-plugin\b/u.test(code)
      ? ['org.jetbrains.kotlin']
      : []),
  ];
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
