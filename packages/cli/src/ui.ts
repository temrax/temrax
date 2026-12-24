// `temrax ui`: one local HTML file with what this computer recorded about the project, opened in the
// browser. No server, no port and no request. The page never writes.
import { randomUUID } from 'node:crypto';
import { realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { observedSite } from './project-identity.ts';
import { publicHost } from './github-site.ts';
import type { Host } from './host.ts';
import { NotSetUp, observedProject, SOURCE_OPTIONS, type JournalView } from './observe.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createOwnFolder, placesOf, takeBack } from './places.ts';
import { configHistory } from './ui/config-history.ts';
import { baseOf, costModel } from './ui/cost-model.ts';
import { planChanges } from './ui/plan-changes.ts';
import { renderPage, type PageData } from './ui/page.ts';

const UI_OPTIONS = { ...SOURCE_OPTIONS, '--gh': 'value', '--no-open': 'flag' } as const;

interface Reading {
  readonly view: JournalView | null;
  readonly journal: PageData['journal'];
}

async function readJournalOf(
  project: Awaited<ReturnType<typeof observedProject>>,
): Promise<Reading> {
  const none = { code: null, message: null, lastCollection: null };
  let opened;
  let lastCollection;
  try {
    opened = await project.open();
    lastCollection = opened.state().lastReport;
  } catch (error) {
    const state = error instanceof NotSetUp ? 'not_set_up' : 'unreadable';
    const reason = error instanceof CliRefusal ? error : { code: 'failed', message: null };
    const { code, message } = reason;
    return { view: null, journal: { ...none, state, code, message } };
  }
  let code = 'failed';
  let view: JournalView | null = null;
  try {
    const collected = await opened.collect();
    view = collected.view;
    if (collected.status === 'collected') return { view, journal: { ...none, state: 'collected' } };
    code = collected.status;
  } catch (error) {
    if (error instanceof CliRefusal) code = error.code;
  }
  if (opened.account === null) {
    const message =
      'It belongs to a team, and nothing says whose records these are. Set git config temrax.account to your account, or name the GitHub CLI with --vcs github --gh';
    return {
      view: null,
      journal: { ...none, state: 'unreadable', code: 'account_unknown', message },
    };
  }
  // The collection stopped. The journal still holds what earlier ones stored.
  view ??= await opened.stored().catch(() => null);
  const state = view === null ? 'unreadable' : 'stored';
  return { view, journal: { state, code, message: null, lastCollection } };
}

/** Windows refuses what another call is changing at this moment, so it is tried again for a second. */
async function insisting<T>(platform: NodeJS.Platform, work: () => T): Promise<T> {
  for (let left = platform === 'win32' ? 20 : 0; ; left -= 1)
    try {
      return work();
    } catch (error) {
      if (left === 0) throw error;
      await setTimeout(50);
    }
}

/** Replaces the project's page in one step, readable by the user only. */
async function writePage(host: Host, name: string, html: string): Promise<string> {
  const { root, state } = placesOf(realpathSync.native(host.home));
  const folder = join(state, 'ui');
  try {
    createOwnFolder(root, folder, host.platform, host.environment);
    // On Windows the page has the rights of its folder.
    await insisting(host.platform, () => takeBack(folder, host.platform, host.environment));
  } catch {
    throw new CliRefusal(
      'source_refused',
      `The page needs a folder of the user alone, and no link: ${folder}`,
    );
  }
  const file = join(folder, `${name}.html`);
  const draft = join(folder, `${name}.${randomUUID()}.tmp`);
  try {
    await insisting(host.platform, () => writeFileSync(draft, html, { flag: 'wx', mode: 0o600 }));
    await insisting(host.platform, () => renameSync(draft, file));
  } finally {
    rmSync(draft, { force: true });
  }
  return file;
}

export async function ui(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, UI_OPTIONS);
  const project = await observedProject(host, options);
  // A wrong option is refused. Whatever goes wrong after this gives a page with the reason.
  await project.check();
  const { name: github, host: githubHost } = await observedSite(
    project.repository,
    options.value('--git'),
  );
  const { view, journal } = await readJournalOf(project);
  // Settings named on the command line say nothing about what the project had earlier.
  const landings = options.value('--config-dir') === undefined ? (view?.deliveries ?? []) : [];
  const bases = landings.flatMap(({ merges }) => merges.flatMap((merge) => baseOf(merge) ?? []));
  const history = await configHistory(project.repository, bases);
  const plans = view === null ? undefined : await planChanges(project.repository, view);
  const page = await writePage(
    host,
    project.folder,
    renderPage({
      format: 'temrax-ui/1',
      generatedAt: (host.now?.() ?? new Date()).toISOString(),
      project: {
        name: github ?? project.name,
        github,
        ...(githubHost === publicHost ? {} : { githubHost }),
      },
      journal,
      cost: view === null ? null : costModel(view, history, plans),
    }),
  );
  const opened = !options.flag('--no-open') && ((await host.showPage?.(page)) ?? false);
  const { state, code } = journal;
  host.write(
    JSON.stringify({ command: 'ui', exit: EXIT.passed, page, opened, journal: state, code }),
  );
  if (!opened) host.output('stderr', Buffer.from(`Open this file in your browser: ${page}\n`));
  return EXIT.passed;
}
