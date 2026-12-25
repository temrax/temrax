/**
 * A path in a command that Temrax prints, so that a POSIX shell, PowerShell and the Windows command line
 * read it as one word. Windows takes forward slashes, which no shell changes.
 */
export function printedPath(path: string, platform: NodeJS.Platform): string {
  const shown = platform === 'win32' ? path.replaceAll('\\', '/') : path;
  if (/^[\w./:@+-]+$/u.test(shown)) return shown;
  // Between double quotes a shell still reads these.
  return /["$`!\\]/u.test(shown) ? `'${shown}'` : `"${shown}"`;
}
