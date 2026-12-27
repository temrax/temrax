/**
 * An absolute path as one word of a command that Temrax prints. Shells disagree about most signs, so only
 * a path of letters, digits, dots, hyphens, underscores, spaces and separators is printed. Any other is
 * `null`, and the caller names the folder in a sentence.
 */
export function printedPath(path: string, platform: NodeJS.Platform): string | null {
  const isWindows = platform === 'win32';
  // Windows takes forward slashes too, and no shell changes them.
  const shown = isWindows ? path.replaceAll('\\', '/') : path;
  const names = isWindows ? shown.replace(/^[A-Za-z]:/u, '') : shown;
  if (!/^[\p{L}\p{N}._ /-]+$/u.test(names)) return null;
  return shown.includes(' ') ? `"${shown}"` : shown;
}
