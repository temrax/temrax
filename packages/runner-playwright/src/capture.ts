// Capture conditions of an image obligation (REQ-STACK-006, record 0004 decision 6): what the
// project's Playwright would render with, read from the installed packages and the browser store,
// never assumed. Anything not proven leaves the obligation blocked (`capture_unproven`); a
// functional obligation needs none of it.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { keepsCapture, type Configuration } from './configuration.ts';

export type CaptureConditions =
  | { readonly outcome: 'proven'; readonly fingerprint: string; readonly platform: string }
  | { readonly outcome: 'unproven' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The browser store Playwright installs into, as its documentation names it per platform; `null`
 * when it is switched off or not an absolute path.
 */
function browserStore(
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | null {
  const configured = environment['PLAYWRIGHT_BROWSERS_PATH'];
  if (configured !== undefined) return isAbsolute(configured) ? configured : null;
  if (platform === 'win32') {
    const local = environment['LOCALAPPDATA'];
    return local === undefined || !isAbsolute(local) ? null : join(local, 'ms-playwright');
  }
  if (platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  const cache = environment['XDG_CACHE_HOME'] ?? join(homedir(), '.cache');
  return isAbsolute(cache) ? join(cache, 'ms-playwright') : null;
}

/** A browser revision as Playwright numbers its builds: digits only. */
const revisionPattern = /^[0-9]{1,12}$/u;

interface Browser {
  readonly name: string;
  readonly revision: string;
  readonly browserVersion: string | null;
}

function readBrowsers(file: string): readonly Browser[] | null {
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(document) || !Array.isArray(document['browsers'])) return null;
  const browsers: Browser[] = [];
  for (const entry of document['browsers']) {
    if (
      !isRecord(entry) ||
      typeof entry['name'] !== 'string' ||
      typeof entry['revision'] !== 'string'
    )
      return null;
    const version = entry['browserVersion'];
    if (version !== undefined && typeof version !== 'string') return null;
    browsers.push({
      name: entry['name'],
      revision: entry['revision'],
      browserVersion: typeof version === 'string' ? version : null,
    });
  }
  return browsers;
}

/**
 * The capture conditions of the project's Playwright: the installed `@playwright/test` (at
 * `manifest`, its real path), the Chromium headless shell its `playwright-core` names (a revision
 * of digits), that build installed as a folder in the browser store, headless (no headed or debug
 * switch), and a configuration proven to keep engine, executable, headless mode and snapshot paths
 * as Playwright's defaults (`keepsCapture`). The fingerprint is the SHA-256 of these facts, with the
 * platform the baselines are named after.
 */
export function captureConditions(input: {
  readonly manifest: string;
  readonly version: string;
  readonly configuration: Configuration;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
}): CaptureConditions {
  const { environment, platform } = input;
  if (environment['HEADED'] !== undefined || environment['PWDEBUG'] !== undefined)
    return { outcome: 'unproven' };
  if (!keepsCapture(input.configuration)) return { outcome: 'unproven' };
  let core: string;
  try {
    core = dirname(
      createRequire(realpathSync(input.manifest)).resolve('playwright-core/package.json'),
    );
  } catch {
    return { outcome: 'unproven' };
  }
  const browsers = readBrowsers(join(core, 'browsers.json'));
  const shell = browsers?.find((browser) => browser.name === 'chromium-headless-shell');
  const chromium = browsers?.find((browser) => browser.name === 'chromium');
  if (shell === undefined || chromium === undefined || !revisionPattern.test(shell.revision))
    return { outcome: 'unproven' };
  const store = browserStore(environment, platform);
  if (store === null) return { outcome: 'unproven' };
  try {
    if (!statSync(join(store, `chromium_headless_shell-${shell.revision}`)).isDirectory())
      return { outcome: 'unproven' };
  } catch {
    return { outcome: 'unproven' };
  }
  const facts = {
    platform,
    architecture: input.architecture,
    playwright: input.version,
    browser: 'chromium-headless-shell',
    revision: shell.revision,
    browserVersion: chromium.browserVersion,
    headless: true,
  };
  return { outcome: 'proven', fingerprint: sha256(JSON.stringify(facts)), platform };
}
