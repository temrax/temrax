// The one key file of the user, `~/.temrax/keys.env`: what it holds and how a key gets into it or out
// of it. The file is replaced in one step, and every line of another name stays as it is.
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { CREDENTIAL_NAME } from '@temrax/router';
import { checkOwnedFolder } from '@temrax/supervisor/windows';
import type { Host } from './host.ts';
import { rootState } from './observe-root.ts';
import { CliRefusal } from './outcome.ts';
import { createOwnFolder, KEY_FILE_NAME, placesOf, realHome, restrictFile } from './places.ts';

type KeyHost = Pick<Host, 'platform' | 'environment' | 'home'>;

/** How the file is named to its user: without the home folder. */
export const KEY_FILE = `~/.temrax/${KEY_FILE_NAME}`;
const MAXIMUM_BYTES = 1024 * 1024;
/** An empty line, a comment or the beginning of an entry. */
const ENTRY = /^\s*(?:$|#|(?:export\s+)?\w+\s*=)/u;
const NAME = /^\s*(?:export\s+)?([^=]*?)\s*=/u;
// One character for each byte, so that text which is no UTF-8 stays as it is too.
const BYTES = 'latin1';
const BYTE_ORDER_MARK = '\u00ef\u00bb\u00bf';

const refused = (why: string) =>
  new CliRefusal('key_file_refused', `${KEY_FILE} ${why} Nothing was changed.`);

const linesOf = (text: string) => text.split(/(?<=\n)/u);

/** The text of the key file, empty when there is none. A file that a job would refuse is refused. */
export function readKeyFile(host: KeyHost): string {
  const { root, keyFile } = placesOf(realHome(host.home));
  const folder = rootState(host.platform, root);
  if (folder === 'absent') return '';
  if (folder === 'refused') throw refused('is in a folder that is a link or no folder.');
  if (host.platform !== 'win32' && lstatSync(root).mode & 0o022)
    throw refused('is in a folder that others may write. Run chmod go-w ~/.temrax.');
  const stats = lstatSync(keyFile, { throwIfNoEntry: false });
  if (stats === undefined) return '';
  if (!stats.isFile()) throw refused('is a link or no file.');
  let text: string;
  try {
    if (stats.size > MAXIMUM_BYTES) throw new Error('too large');
    text = readFileSync(keyFile, BYTES);
  } catch {
    throw refused('cannot be read.');
  }
  if (text.startsWith(BYTE_ORDER_MARK))
    throw refused('begins with an invisible byte order mark. Save it as UTF-8 without one.');
  if (Object.keys(parseEnv(text)).some((name) => !CREDENTIAL_NAME.test(name))) {
    const at = linesOf(text).findIndex((line) => {
      const name = line.trimStart().startsWith('#') ? undefined : NAME.exec(line)?.[1];
      return name !== undefined && !CREDENTIAL_NAME.test(name);
    });
    throw refused(
      `holds a name without the form TEMRAX_NAME${at < 0 ? '' : ` in line ${at + 1}`}. Take it out.`,
    );
  }
  return text;
}

/**
 * Refuses what could not take a key for this name or lose one, before a person types it. On Windows it
 * also asks who may write the folder, which a job does not ask.
 */
export function checkKeyFile(host: KeyHost, name: string): void {
  const { root, keyFile } = placesOf(realHome(host.home));
  withKey(readKeyFile(host), name, 'x');
  if (host.platform !== 'win32' || rootState(host.platform, root) === 'absent') return;
  try {
    checkOwnedFolder(root);
  } catch {
    throw refused(
      'is in a folder that belongs to somebody else or that others may write. Change that in the properties of the folder, under Security.',
    );
  }
  const stats = lstatSync(keyFile, { throwIfNoEntry: false });
  if (stats && !(stats.mode & 0o200)) throw refused('is read-only. Take that off.');
}

/**
 * The text with this value for the name, or without the name for `null`. Every older line of the name
 * goes, so that none of them counts again later.
 */
export function withKey(text: string, name: string, value: string | null): string {
  const own = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`, 'u');
  const lines = linesOf(text);
  const end = text.includes('\r\n') ? '\r\n' : '\n';
  const first = lines.findIndex((line) => own.test(line));
  const kept = lines.filter((line) => !own.test(line));
  if (value !== null) {
    const at = first < 0 ? kept.length : first;
    const open = at > 0 && kept[at - 1] !== '' && !kept[at - 1]!.endsWith('\n');
    kept.splice(at, 0, `${open ? end : ''}${name}=${value}${end}`);
  }
  const next = kept.join('');
  // An old value of several lines would leave its rest behind. Read alone, its first line is another
  // value than read with what follows, up to the next line of the name.
  const isWhole = lines.every((line, at) => {
    if (!own.test(line)) return true;
    const next = lines.findIndex((later, index) => index > at && own.test(later));
    const rest = lines.slice(at, next < 0 ? undefined : next).join('');
    return ENTRY.test(lines[at + 1] ?? '') && parseEnv(line)[name] === parseEnv(rest)[name];
  });
  // What reads the file decides: exactly this name changed.
  const { [name]: _, ...before } = parseEnv(text);
  const { [name]: now, ...after } = parseEnv(next);
  if (!isWhole || (now ?? null) !== value || !isDeepStrictEqual(before, after))
    throw refused(
      `has a value over several lines or a quote without an end, so Temrax cannot change ${name} safely. Write each key as NAME=value on a line of its own.`,
    );
  return next;
}

// The new file is written beside the old one, under one fixed name: who makes it has the turn, and
// what a stopped call left behind is found and removed.
const DRAFT = `.${KEY_FILE_NAME}.new`;
// Longer than a call can have the turn. On Windows two tools of the system run in it.
const leftMs = (platform: NodeJS.Platform) => (platform === 'win32' ? 40_000 : 10_000);
const WAIT_MS = 60_000;
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? '';

async function takeTurn(draft: string, platform: NodeJS.Platform, waitMs: number): Promise<void> {
  const end = performance.now() + waitMs;
  for (;;) {
    try {
      closeSync(openSync(draft, 'wx', 0o600));
      return;
    } catch (error) {
      // Windows answers so while the last one is being removed.
      const isTaken =
        codeOf(error) === 'EEXIST' || (platform === 'win32' && BUSY.has(codeOf(error)));
      if (!isTaken || performance.now() > end) throw error;
    }
    const stats = lstatSync(draft, { throwIfNoEntry: false });
    // The clock can have been set since.
    if (stats && Math.abs(Date.now() - stats.mtimeMs) > leftMs(platform))
      rmSync(draft, { force: true });
    else await sleep(50);
  }
}

/** Puts the draft in the place of the file. A virus scanner on Windows can hold it for a moment. */
async function replace(draft: string, file: string, platform: NodeJS.Platform): Promise<void> {
  for (let left = platform === 'win32' ? 20 : 0; ; left -= 1)
    try {
      renameSync(draft, file);
      return;
    } catch (error) {
      if (left === 0 || !BUSY.has(codeOf(error))) throw error;
      await sleep(50);
    }
}

/**
 * Gives the name this value, or takes it out for `null`, and answers whether the file changed. It
 * reads the file anew, because another call can have changed it while a person was typing.
 */
export async function changeKeyFile(
  host: KeyHost,
  name: string,
  value: string | null,
  waitMs = WAIT_MS,
): Promise<boolean> {
  const { platform, environment } = host;
  const { root, keyFile } = placesOf(realHome(host.home));
  const draft = join(root, DRAFT);
  const holdsNone = () => {
    const text = readKeyFile(host);
    return value === null && withKey(text, name, null) === text;
  };
  // What a stopped call left behind can hold the name too.
  if (holdsNone() && !lstatSync(draft, { throwIfNoEntry: false })) return false;
  let hasTurn = false;
  try {
    createOwnFolder(root, root, platform, environment);
    await takeTurn(draft, platform, waitMs);
    hasTurn = true;
    if (holdsNone()) return false;
    const next = withKey(readKeyFile(host), name, value);
    if (next === '') {
      rmSync(keyFile, { force: true });
      return true;
    }
    // Before the first byte is in it.
    restrictFile(draft, platform, environment);
    const file = openSync(draft, 'r+');
    try {
      writeFileSync(file, next, BYTES);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    await replace(draft, keyFile, platform);
    hasTurn = false;
    return true;
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    throw new CliRefusal(
      'key_file_unwritable',
      `${KEY_FILE} could not be written. Close what has it open and try again. Nothing was changed.`,
    );
  } finally {
    if (hasTurn) rmSync(draft, { force: true });
  }
}
