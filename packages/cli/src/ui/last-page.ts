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
import {
  dataTag,
  encodePage,
  openingOf,
  openingTag,
  pageFrame,
  renderPage,
  type PageData,
} from './page.ts';

export interface PageSnapshot {
  readonly page: string;
  readonly data: PageData;
}

interface PreviousPage extends PageSnapshot {
  readonly scope: string;
  readonly at: string | null;
}

export interface Address {
  readonly folder: string;
  readonly repository: string;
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
function pageScope(
  host: Host,
  project: Address,
  argv: readonly string[],
  account: string | undefined,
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
  return createHash('sha256').update(JSON.stringify(selection)).digest('hex');
}

type Opening = ReturnType<typeof openingOf>;

// Keep the full JSON in bytes until the caller actually needs the details. In particular,
// opening a browser should not have to decode the whole history and then encode it again.
function digest(scope: string, summary: Opening, fields: Buffer) {
  return createHash('sha256')
    .update(scope)
    .update(encodePage(summary))
    .update(fields)
    .digest('hex');
}

function readFile(page: string) {
  const file = lstatSync(page, { throwIfNoEntry: false });
  if (
    !file?.isFile() ||
    file.nlink !== 1 ||
    (process.platform !== 'win32' && (file.mode & 0o077) !== 0)
  )
    return null;
  return readFileSync(page);
}

function block(html: Buffer, tag: string) {
  const start = html.indexOf(tag);
  const end = html.indexOf('</script>', start);
  if (start < 0 || end < 0) return null;
  return JSON.parse(html.toString('utf8', start + tag.length, end));
}

// The only mutable fields follow the observation. They also appear in the small opening block.
const stamp = (opening: Opening) =>
  ',' + encodePage({ saved: opening.saved, refreshing: opening.refreshing }).slice(1);

function readPage(page: string) {
  const html = readFile(page);
  if (!html) return null;
  const opening: Opening | null = block(html, openingTag);
  if (
    opening?.format !== 'temrax-ui/1' ||
    !opening.saved ||
    opening.cost !== null ||
    !Number.isSafeInteger(opening.outcomeCount) ||
    opening.outcomeCount < 0 ||
    !['collected', 'stored'].includes(opening.journal.state)
  )
    return null;
  // The current renderer alone decides which markup and scripts can run.
  const frame = pageFrame(opening);
  const before = Buffer.from(frame.before);
  const after = Buffer.from(stamp(opening) + frame.after);
  if (
    !html.subarray(0, before.length).equals(before) ||
    !html.subarray(-after.length).equals(after)
  )
    return null;
  const fields = html.subarray(before.length, -after.length);
  if (!fields.length || fields.includes('<')) return null;
  const { saved, refreshing: _started, ...summary } = opening;
  return { saved, summary, fields };
}

/** A miss, a changed template or an unreadable file means a normal first collection. */
export async function lastPage(
  host: Host,
  project: Address & { account(): Promise<string | null | undefined> },
  argv: readonly string[],
  prepare?: boolean,
): Promise<PreviousPage | null> {
  const folder = await pageFolder(host, 'ui');
  const page = join(folder, `${project.folder}.html`);
  try {
    const prior = readPage(page);
    if (!prior) return null;
    const { saved, summary, fields } = prior;
    const account = saved.team ? await project.account() : undefined;
    if (account === null || saved.team !== (account !== undefined)) return null;
    const scope = pageScope(host, project, argv, account);
    if (saved.digest !== digest(scope, summary, fields)) return null;
    if (prepare) {
      const opening = { ...summary, saved, refreshing: Date.now() };
      const frame = pageFrame(opening);
      const html = Buffer.concat([
        Buffer.from(frame.before),
        fields,
        Buffer.from(stamp(opening) + frame.after),
      ]);
      await replacePage(folder, basename(page), html, host.platform);
    }
    let full: PageData | undefined;
    return {
      page,
      scope,
      at: summary.collectedAt ?? summary.journal.lastCollection,
      get data(): PageData {
        return (full ??= JSON.parse(fields.toString('utf8') + '}'));
      },
    };
  } catch {
    return null;
  }
}

/** Start without any figures only when no file already belongs to this project. */
export async function firstPage(host: Host, project: Address): Promise<string | null> {
  const folder = await pageFolder(host, 'ui');
  const name = `${project.folder}.html`;
  const file = join(folder, name);
  if (lstatSync(file, { throwIfNoEntry: false })) {
    try {
      const html = readFile(file);
      if (!html || html.includes(openingTag) || block(html, dataTag)?.journal.state !== 'loading')
        return null;
    } catch {
      return null;
    }
  }
  const pending: PageData = {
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
  previous: PreviousPage | null,
): Promise<PageSnapshot> {
  const folder = await pageFolder(host, 'ui');
  const name = `${project.folder}.html`;
  let data = current;
  if (current.journal.state !== 'collected' && previous) {
    if (previous.scope !== pageScope(host, project, argv, account))
      throw new CliRefusal(
        'source_refused',
        'The project or account changed while updating the page.',
      );
    if (argv.includes('--no-open')) return previous;
    data = {
      ...previous.data,
      journal: {
        ...current.journal,
        state: 'stored',
        lastCollection: previous.data.collectedAt ?? null,
      },
    };
  }
  let output: string | Buffer;
  if (data.cost && (data.journal.state === 'collected' || previous)) {
    try {
      const scope = pageScope(host, project, argv, account);
      const summary = openingOf(data);
      const fields = Buffer.from(encodePage(data).slice(0, -1));
      const saved = { team: account !== undefined, digest: digest(scope, summary, fields) };
      // Match the field order of openingOf({...data, saved}) on a fresh rendering.
      const opening = openingOf({ ...data, saved });
      const frame = pageFrame(opening);
      output = Buffer.concat([
        Buffer.from(frame.before),
        fields,
        Buffer.from(stamp(opening) + frame.after),
      ]);
    } catch {
      // No stable checkout identity. The new page is useful but cannot be reused on startup.
      output = renderPage(data);
    }
  } else output = renderPage(data);
  const page = await replacePage(folder, name, output, host.platform);
  return { page, data };
}
