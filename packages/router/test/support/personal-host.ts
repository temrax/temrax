// The personal-host mark of the tests: a record in a fresh folder of the test process, read by the
// router's own reader. Every test seam that builds a subscription adapter or dispatches to one gets
// its allowance from here; nothing else can make one.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { personalHostLocation, personalHostRecord, readPersonalHost } from '../../src/index.ts';
import type { PersonalHostAllowance, PersonalHostPlace } from '../../src/index.ts';

// The providers the test seams allow unless a test names others.
export const MARKED_PROVIDERS: readonly string[] = ['openai', 'anthropic'];

// One temporary folder per test process for every place below; removed at exit.
let root: string | null = null;
function placesRoot(): string {
  if (root === null) {
    const made = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-router-host-')));
    root = made;
    process.on('exit', () => rmSync(made, { recursive: true, force: true }));
  }
  return root;
}

// A fresh place of the running platform with no mark and no CI variable: a home, and on Windows a
// local application data folder, below the test process's folder.
export function freshPlace(environment: Record<string, string> = {}): PersonalHostPlace {
  const folder = mkdtempSync(join(placesRoot(), 'place-'));
  const home = join(folder, 'home');
  mkdirSync(home, { mode: 0o700 });
  const windows = process.platform === 'win32';
  const local = join(folder, 'local-app-data');
  if (windows) mkdirSync(local, { mode: 0o700 });
  return {
    platform: process.platform,
    environment: { ...(windows ? { ['LOCALAPPDATA']: local } : {}), ...environment },
    home,
  };
}

// Writes the text of a record where the place's mark lies, creating its folders privately.
export function writeMark(place: PersonalHostPlace, text: string): string {
  const location = personalHostLocation(place);
  if (location === null) throw new Error('the test place names no base folder');
  mkdirSync(location.folders.at(-1)!, { recursive: true, mode: 0o700 });
  writeFileSync(location.file, text, { mode: 0o600 });
  return location.file;
}

// The text of a valid record for the given providers, as the CLI writes it.
export function markText(providers: readonly string[] = MARKED_PROVIDERS): string {
  return `${JSON.stringify(personalHostRecord(providers, new Date()), null, 2)}\n`;
}

// A place marked for the given providers.
export function markedPlace(providers: readonly string[] = MARKED_PROVIDERS): PersonalHostPlace {
  const place = freshPlace();
  writeMark(place, markText(providers));
  return place;
}

const allowances = new Map<string, PersonalHostAllowance>();

// The allowance of a host marked for the given providers, read once per list in a test process.
export function personalHost(
  providers: readonly string[] = MARKED_PROVIDERS,
): PersonalHostAllowance {
  const key = JSON.stringify(providers);
  let allowance = allowances.get(key);
  if (allowance === undefined) {
    const read = readPersonalHost(markedPlace(providers));
    if (read === null) throw new Error('the test mark was not read as a mark');
    allowance = read;
    allowances.set(key, allowance);
  }
  return allowance;
}
