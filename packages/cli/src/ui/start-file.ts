// The browser receives a local filename, never a URL containing the one-use opening code.
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = /^temrax-start-([1-9][0-9]*)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.html$/u;
const REDIRECT = "location.replace(document.getElementById('open').href);";
const HASH = createHash('sha256').update(REDIRECT).digest('base64');

function remove(file: string, tries = 0): void {
  try {
    unlinkSync(file);
  } catch (error) {
    // A Windows browser can still hold the file briefly after navigating away.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && tries < 10)
      setTimeout(() => remove(file, tries + 1), 100).unref();
  }
}

/** A killed command cannot clean up. Do not disturb a concurrent start in the same folder. */
function clearExpired(folder: string): void {
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    if (!item.isFile()) continue;
    const match = NAME.exec(item.name);
    if (!match) continue;
    const file = join(folder, item.name);
    try {
      if (Date.now() - statSync(file).mtimeMs < 30_000) {
        process.kill(Number(match[1]), 0);
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
    }
    remove(file);
  }
}

/** The caller has claimed this folder for the user alone. No project text enters this file. */
export function writeStartFile(
  folder: string,
  address: string,
  consumed: AbortSignal,
  snap: string | null = null,
): string {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/#open=[A-Za-z0-9_-]{43}$/u.test(address))
    throw new Error('Invalid local UI address');
  const name = `temrax-start-${process.pid}-${randomUUID()}.html`;
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-${HASH}'">
<title>Open Temrax</title>
<a id="open" href="${address}">Open the live page</a>
<script>${REDIRECT}</script>
</html>
`;
  for (const directory of snap ? [folder, snap] : [folder]) {
    clearExpired(directory);
    consumed.throwIfAborted();
    const file = join(directory, name);
    try {
      writeFileSync(file, html, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') remove(file);
      throw error;
    }
    consumed.addEventListener('abort', () => remove(file), { once: true });
  }
  return join(snap ?? folder, name);
}
