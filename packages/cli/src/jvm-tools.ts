// Which folders the plugins of a Gradle or Maven build leave in the project, by the file that declares the plugin.
import { posix } from 'node:path';

export const JVM_FOLDERS: readonly string[] = ['.kotlin', '.quarkus'];

const GRADLE_FILE = /^(?:(?:build|settings)\.gradle(?:\.kts)?|.+\.versions\.toml)$/u;
const KOTLIN = /\borg\.jetbrains\.kotlin\b|\bkotlin\s*\(\s*["'][\w.-]+["']\s*\)/u;
const QUARKUS = /\bio\.quarkus\b/u;

/** The text without comments. An address such as `https://` starts none. */
const withoutComments = (name: string, text: string) =>
  name === 'pom.xml'
    ? text.replace(/<!--[\s\S]*?-->/gu, '')
    : name.endsWith('.toml')
      ? text.replace(/^\s*#.*$/gmu, '')
      : text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:])\/\/.*$/gmu, '$1');

/** The folders that the declared plugins fill, each in the root of its build. */
export function buildFolders(
  path: string,
  paths: ReadonlySet<string>,
  read: (path: string) => string | null,
): readonly string[] {
  const name = posix.basename(path);
  const maven = name === 'pom.xml';
  if (!maven && !GRADLE_FILE.test(name)) return [];
  const text = withoutComments(name, read(path) ?? '');
  const found = [
    // The plugin for Maven leaves no such folder.
    ...(!maven && KOTLIN.test(text) ? ['.kotlin'] : []),
    ...(QUARKUS.test(text) ? ['.quarkus'] : []),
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
