// An earlier, complete observation is already in the HTML. Never run scripts from an unchecked file.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from '../host.ts';
import { mainCheckoutFolder, readRememberedDefaultBranch } from '../observe-root.ts';
import { CliRefusal } from '../outcome.ts';
import { placesOf } from '../places.ts';
import { claimPageFolder, replacePage, writingPage } from './page-file.ts';
import { encodePage, openingOf, openingTag, pageFrame, renderPage, type PageData } from './page.ts';

export interface PageSnapshot {
  readonly page: string;
  readonly data: PageData;
}

export interface PreviousPage extends PageSnapshot {
  live(): { overview: PageData; full: Buffer };
  readonly scope: string;
  readonly at: string | null;
  readonly account: string | undefined;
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
  ',' +
  encodePage({ saved: opening.saved, collectionStartedAt: opening.collectionStartedAt }).slice(1);

function fileBytes(opening: Opening, fields: Buffer) {
  const frame = pageFrame(opening);
  return Buffer.concat([
    Buffer.from(frame.before),
    fields,
    Buffer.from(stamp(opening) + frame.after),
  ]);
}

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
  const { saved, collectionStartedAt: _started, ...summary } = opening;
  return { saved, summary, fields };
}

/** A miss, a changed template or an unreadable file means a normal first collection. */
export async function lastPage(
  host: Host,
  project: Address & { account(): Promise<string | null | undefined> },
  argv: readonly string[],
  canOpen?: (page: string) => boolean,
): Promise<PreviousPage | null> {
  const folder = await pageFolder(host, 'ui');
  const page = join(folder, `${project.folder}.html`);
  // A host can offer an opener even where the operating system has no desktop.
  const prepare = !!canOpen && !!lstatSync(page, { throwIfNoEntry: false }) && canOpen(page);
  const read = async () => {
    const prior = readPage(page);
    if (!prior) return null;
    const account = prior.saved.team ? await project.account() : undefined;
    if (account === null) return null;
    const current = matchingPage(host, project, argv, account, page, prior);
    if (current && prepare) {
      const collectionStartedAt = (host.now?.() ?? new Date()).toISOString();
      const opening = { ...prior.summary, saved: prior.saved, collectionStartedAt };
      await replacePage(folder, basename(page), fileBytes(opening, prior.fields), host.platform);
    }
    return current;
  };
  try {
    return await (prepare ? writingPage(folder, read) : read());
  } catch {
    return null;
  }
}

function matchingPage(
  host: Host,
  project: Address,
  argv: readonly string[],
  account: string | undefined,
  page: string,
  prior: NonNullable<ReturnType<typeof readPage>>,
): PreviousPage | null {
  const { saved, summary, fields } = prior;
  if (saved.team !== (account !== undefined)) return null;
  const scope = pageScope(host, project, argv, account);
  if (saved.digest !== digest(scope, summary, fields)) return null;
  let full: PageData | undefined;
  return {
    page,
    account,
    scope,
    at: summary.collectedAt ?? summary.journal.lastCollection,
    // Only the checked observation bytes go to the tab. The file stamp stays on disk.
    live() {
      return { overview: summary, full: Buffer.concat([fields, Buffer.from('}')]) };
    },
    get data(): PageData {
      return (full ??= JSON.parse(fields.toString('utf8') + '}'));
    },
  };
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
  return writingPage(folder, async () => {
    let name = `${project.folder}.html`;
    let data = current;
    let complete = current.journal.state === 'collected';
    const file = join(folder, name);
    if (!complete && previous && previous.scope !== pageScope(host, project, argv, account))
      throw new CliRefusal(
        'source_refused',
        'The project or account changed while updating the page.',
      );
    let latest: PreviousPage | null = null;
    let prior;
    try {
      prior = readPage(file);
      if (prior) latest = matchingPage(host, project, argv, account, file, prior);
    } catch {
      // A changed checkout or damaged file is not a source of figures.
    }
    if (
      complete &&
      latest?.at &&
      current.collectedAt &&
      Date.parse(latest.at) > Date.parse(current.collectedAt)
    )
      return latest;
    if (!complete && latest) {
      data = {
        ...latest.data,
        agents: current.agents ?? null,
        journal: { ...current.journal, state: 'stored', lastCollection: latest.at },
      };
      complete = true;
    } else if (!complete && (prior?.saved.team || (prior && current.journal.code === 'busy'))) {
      // Keep a complete page for another account private and intact.
      name = `${project.folder}.status.html`;
    }
    let output: string | Buffer;
    if (data.cost && complete) {
      try {
        const scope = pageScope(host, project, argv, account);
        const summary = openingOf(data);
        const fields = Buffer.from(encodePage(data).slice(0, -1));
        const saved = { team: account !== undefined, digest: digest(scope, summary, fields) };
        output = fileBytes(openingOf({ ...data, saved }), fields);
      } catch {
        // No stable checkout identity. The new page is useful but cannot be reused on startup.
        output = renderPage(data);
      }
    } else output = renderPage(data);
    const page = await replacePage(folder, name, output, host.platform);
    return { page, data };
  });
}
