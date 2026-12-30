// An earlier, complete observation is already in the HTML. Never run scripts from an unchecked file.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from '../host.ts';
import { mainCheckoutFolder, readRememberedDefaultBranch } from '../observe-root.ts';
import { CliRefusal } from '../outcome.ts';
import { placesOf } from '../places.ts';
import { claimPageFolder, replacePage, writingPage } from './page-file.ts';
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
  readonly newer?: boolean;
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

function readPage(html: Buffer | null) {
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
    const prior = readPage(readFile(page));
    if (!prior) return null;
    const account = prior.saved.team ? await project.account() : undefined;
    if (account === null) return null;
    const current = matchingPage(host, project, argv, account, page, prior);
    if (current && prepare) {
      const collectionStartedAt = (host.now?.() ?? new Date()).toISOString();
      const opening = { ...prior.summary, saved: prior.saved, collectionStartedAt };
      const html =
        prior.summary.journal.state === 'stored'
          ? savedPage(current.data, current.scope, prior.saved.team, collectionStartedAt)
          : fileBytes(opening, prior.fields);
      await replacePage(folder, basename(page), html, host.platform);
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
      if (summary.journal.state === 'stored') {
        const restored = this.data;
        return { overview: openingOf(restored), full: Buffer.from(encodePage(restored)) };
      }
      return { overview: summary, full: Buffer.concat([fields, Buffer.from('}')]) };
    },
    get data(): PageData {
      if (full) return full;
      const data: PageData = JSON.parse(fields.toString('utf8') + '}');
      // A preview of the last success must not carry a previous attempt's warning.
      full =
        data.journal.state === 'stored'
          ? {
              ...data,
              journal: { state: 'collected', code: null, message: null, lastCollection: null },
            }
          : data;
      return full;
    },
  };
}

/** The timestamp and notice belong to this attempt, the figures to the last success. */
function savedPage(data: PageData, scope: string, team: boolean, collectionStartedAt?: string) {
  const fields = Buffer.from(encodePage(data).slice(0, -1));
  const saved = { team, digest: digest(scope, openingOf(data), fields) };
  return fileBytes(openingOf({ ...data, saved, collectionStartedAt }), fields);
}

/** A status tab may follow a success only for the checkout and account that opened it. */
function statusOwner(project: Address, account: string | undefined) {
  const main = mainCheckoutFolder(project.repository);
  const owner = [
    project.folder,
    realpathSync.native(project.repository),
    main,
    identity(join(main, '.git')),
    account,
  ];
  return createHash('sha256').update(JSON.stringify(owner)).digest('hex');
}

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
    const name = `${project.folder}.html`;
    const file = join(folder, name);
    const status = `${project.folder}.status.html`;
    const statusFile = join(folder, status);
    const success = current.journal.state === 'collected';
    let latest: PreviousPage | null = null;
    let scope: string | undefined;
    let owner: string | undefined;
    let keep = true;
    try {
      const html = readFile(file);
      // Even a page from an earlier version keeps its figures on a failed update.
      keep = html?.includes(openingTag) ?? false;
      const prior = readPage(html);
      if (prior) latest = matchingPage(host, project, argv, account, file, prior);
      scope = pageScope(host, project, argv, account);
      if (
        current.journal.code !== 'account_unknown' &&
        !(prior?.saved.team && account === undefined)
      )
        owner = statusOwner(project, account);
    } catch {
      // No stable identity. Never use figures from a different or unreadable checkout.
    }
    if (
      latest &&
      (success
        ? latest.at &&
          current.collectedAt &&
          Date.parse(latest.at) > Date.parse(current.collectedAt)
        : latest.at !== previous?.at)
    ) {
      return { ...latest, newer: true };
    }
    if (!success && !latest) {
      const changed = previous && previous.scope !== scope;
      const data = changed
        ? {
            ...current,
            cost: null,
            overview: null,
            agents: null,
            collectedAt: null,
            journal: { ...current.journal, lastCollection: null },
          }
        : current;
      const separate = keep || changed;
      const page = await replacePage(
        folder,
        separate ? status : name,
        renderPage(separate ? { ...data, statusFor: owner } : data),
        host.platform,
      );
      return { page, data };
    }
    const data =
      !success && latest
        ? {
            ...latest.data,
            generatedAt: current.generatedAt,
            agents: current.agents ?? null,
            journal: { ...current.journal, state: 'stored' as const, lastCollection: latest.at },
          }
        : current;
    const output =
      data.cost && scope ? savedPage(data, scope, account !== undefined) : renderPage(data);
    const page = await replacePage(folder, name, output, host.platform);
    if (success && lstatSync(statusFile, { throwIfNoEntry: false })) {
      let same = false;
      try {
        const html = readFile(statusFile);
        if (html && owner) {
          // After a first recovery the tab holds a complete copy, just like the main file.
          const saved = readPage(html);
          same = saved
            ? matchingPage(host, project, argv, account, statusFile, saved) !== null
            : block(html, dataTag)?.statusFor === owner;
        }
      } catch {
        // Do not send a fresh observation to an unidentified status page.
      }
      if (same) await replacePage(folder, status, output, host.platform);
      else unlinkSync(statusFile);
    }
    return { page, data };
  });
}
