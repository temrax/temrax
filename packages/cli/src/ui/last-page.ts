// An earlier, complete observation is already in the HTML. Never run scripts from an unchecked file.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from '../host.ts';
import { mainCheckoutFolder, readRememberedDefaultBranch } from '../observe-root.ts';
import { CliRefusal } from '../outcome.ts';
import { placesOf } from '../places.ts';
import { claimPageFolder, replacePage } from './page-file.ts';
import { renderPage, type PageData } from './page.ts';

export interface PageSnapshot {
  readonly page: string;
  readonly data: PageData;
}

export interface Address {
  readonly folder: string;
  readonly repository: string;
}

interface SavedPage extends PageData {
  readonly refreshing?: number;
  readonly saved?: { readonly team: boolean; readonly digest: string };
}

async function pageFolder(host: Host, name: string) {
  const { root, state } = placesOf(realpathSync.native(host.home));
  const folder = join(state, name);
  try {
    await claimPageFolder(root, folder, host.platform, host.environment);
  } catch {
    throw new CliRefusal(
      'source_refused',
      `The page needs a folder of the user alone, and no link: ${folder}`,
    );
  }
  return folder;
}

// A new clone at the same location and a change of origin must not inherit the old selection.
function identity(path: string) {
  const file = lstatSync(path, { bigint: true });
  if (file.isSymbolicLink()) throw new Error('linked project metadata');
  return [
    file.dev,
    file.ino,
    file.birthtimeNs,
    ...(file.isFile() ? [file.ctimeNs, file.size] : []),
  ].map(String);
}

/** The file contains neither the account nor input paths. An explicit no-open run can seed the next call. */
function fingerprint(
  host: Host,
  project: Address,
  argv: readonly string[],
  account: string | undefined,
  data: PageData,
) {
  const main = mainCheckoutFolder(project.repository);
  const git = join(main, '.git');
  const sources = Object.keys(host.environment)
    .filter((key) => key.startsWith(observationVariablePrefix))
    .sort()
    .map((key) => [key, host.environment[key]]);
  const selection = [
    project.folder,
    realpathSync.native(project.repository),
    main,
    identity(git),
    identity(join(git, 'config')),
    readRememberedDefaultBranch(host, main),
    account,
    sources,
    argv.filter((arg) => arg !== '--no-open'),
  ];
  return createHash('sha256')
    .update(JSON.stringify(selection))
    .update(JSON.stringify(data))
    .digest('hex');
}

function readPage(page: string) {
  const file = lstatSync(page, { throwIfNoEntry: false });
  if (
    !file?.isFile() ||
    file.nlink !== 1 ||
    (process.platform !== 'win32' && (file.mode & 0o077) !== 0)
  )
    return null;
  const html = readFileSync(page, 'utf8');
  const marker = '<script type="application/json" id="data">';
  const start = html.indexOf(marker);
  const end = html.indexOf('</script>', start);
  if (start < 0 || end < 0) return null;
  const data: SavedPage = JSON.parse(html.slice(start + marker.length, end));
  return data?.format === 'temrax-ui/1' &&
    (data.journal?.state === 'collected' || data.journal?.state === 'stored') &&
    data.cost
    ? { html, data }
    : null;
}

/** A miss, a changed template or an unreadable file means a normal first collection. */
export async function lastPage(
  host: Host,
  project: Address & { account(): Promise<string | null | undefined> },
  argv: readonly string[],
  prepare?: boolean,
): Promise<PageSnapshot | null> {
  const folder = await pageFolder(host, 'ui');
  const page = join(folder, `${project.folder}.html`);
  try {
    const prior = readPage(page);
    if (!prior?.data.saved) return null;
    const { saved, refreshing: _started, ...data } = prior.data;
    const account = saved.team ? await project.account() : undefined;
    if (account === null || saved.digest !== fingerprint(host, project, argv, account, data))
      return null;
    // A digest inside the page is not authority to execute its HTML. Only the current renderer is.
    if (prior.html !== renderPage(prior.data)) return null;
    if (prepare) {
      const pending: SavedPage = { ...data, saved, refreshing: Date.now() };
      await replacePage(folder, basename(page), renderPage(pending), host.platform);
    }
    return { page, data };
  } catch {
    return null;
  }
}

/** Start without any figures only when no file already belongs to this project. */
export async function firstPage(host: Host, project: Address): Promise<string | null> {
  const folder = await pageFolder(host, 'ui');
  const name = `${project.folder}.html`;
  if (lstatSync(join(folder, name), { throwIfNoEntry: false })) return null;
  const pending: SavedPage = {
    format: 'temrax-ui/1',
    generatedAt: new Date().toISOString(),
    project: { name: basename(mainCheckoutFolder(project.repository)), github: null },
    journal: { state: 'loading', code: null, message: null, lastCollection: null },
    cost: null,
    refreshing: Date.now(),
  };
  return replacePage(folder, name, renderPage(pending), host.platform);
}

/** A status message must not replace the figures or reset their clock. */
export async function publishPage(
  host: Host,
  project: Address,
  argv: readonly string[],
  account: string | undefined,
  current: PageData,
  previous: PageSnapshot | null,
): Promise<PageSnapshot> {
  const folder = await pageFolder(host, 'ui');
  const name = `${project.folder}.html`;
  let data = current;
  if (current.journal.state !== 'collected' && previous) {
    if (argv.includes('--no-open')) return previous;
    data = {
      ...previous.data,
      journal: {
        ...current.journal,
        state: 'stored',
        lastCollection: current.journal.lastCollection ?? previous.data.generatedAt,
      },
    };
  }
  let output: SavedPage = data;
  if (data.journal.state === 'collected' || previous) {
    try {
      const digest = fingerprint(host, project, argv, account, data);
      output = { ...data, saved: { team: account !== undefined, digest } };
    } catch {
      // No stable checkout identity. The new page is useful but cannot be reused on startup.
    }
  }
  const page = await replacePage(folder, name, renderPage(output), host.platform);
  return { page, data };
}
