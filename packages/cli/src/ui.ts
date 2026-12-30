// The file remains available when the local live page is off or cannot start.
import { isCiEnvironment } from '@temrax/router';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { temraxCommand } from './cli-name.ts';
import { observedSite } from './project-identity.ts';
import { publicHost } from './github-site.ts';
import type { Host } from './host.ts';
import { NotSetUp, observedProject, SOURCE_OPTIONS, type JournalView } from './observe.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';
import { remoteFileHint, whereToOpen } from './ui/browser.ts';
import { configHistory } from './ui/config-history.ts';
import { baseOf, costModel } from './ui/cost-model.ts';
import { renderPage, type PageData } from './ui/page.ts';
import { claimPageFolder, replacePage } from './ui/page-file.ts';
import { displayFor, runLivePage, type PublishedPage } from './ui/live-session.ts';
import { planChanges } from './ui/plan-changes.ts';

const UI_OPTIONS = {
  ...SOURCE_OPTIONS,
  '--gh': 'value',
  '--no-open': 'flag',
  '--file': 'flag',
} as const;

interface Reading {
  readonly view: JournalView | null;
  readonly journal: PageData['journal'];
}

const FIRST = 'Reading the sessions of this project. The first time this can take some minutes.';

async function readJournalOf(
  project: Awaited<ReturnType<typeof observedProject>>,
  say: (words: string) => void,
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
  if (lastCollection === null) say(FIRST);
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

/** Replaces the project's page in one step, readable by the user only. */
async function writePage(host: Host, name: string, html: string): Promise<string> {
  const { root, state } = placesOf(realpathSync.native(host.home));
  const folder = join(state, 'ui');
  try {
    await claimPageFolder(root, folder, host.platform, host.environment);
  } catch {
    throw new CliRefusal(
      'source_refused',
      `The page needs a folder of the user alone, and no link: ${folder}`,
    );
  }
  return await replacePage(folder, `${name}.html`, html, host.platform);
}

export async function ui(
  argv: readonly string[],
  host: Host,
  publish?: (snapshot: PublishedPage, phase: 'prior' | 'fresh') => void,
): Promise<ExitCode> {
  const options = parseOptions(argv, UI_OPTIONS);
  if (options.flag('--file')) argv = argv.filter((arg) => arg !== '--file');
  const project = await observedProject(host, options);
  // A wrong option is refused. Whatever goes wrong after this gives a page with the reason.
  await project.check();
  const remote = remoteFileHint(host.environment, host.inContainer);
  let fileReason: string | undefined;
  if (!remote && !options.flag('--no-open') && !options.flag('--file')) {
    const choice = displayFor(host, project.repository);
    if ('reason' in choice) {
      fileReason = choice.reason;
    } else {
      const start = await runLivePage(host, argv, project.repository, choice.open);
      if (start === 'live') return EXIT.passed;
      fileReason =
        start === 'port-refused'
          ? `This computer refused the local port. Run "${temraxCommand('ui --file')}" to open a snapshot.`
          : 'The live page could not start. Open the file instead.';
      host = { ...host, showPage: async () => false, terminal: () => null };
    }
  }
  const { name: github, host: githubHost } = await observedSite(
    project.repository,
    options.value('--git'),
  );
  const say = (words: string) => host.output('stderr', Buffer.from(`${words}\n`));
  const { view, journal } = await readJournalOf(project, say);
  // Settings named on the command line say nothing about what the project had earlier.
  const landings = options.value('--config-dir') === undefined ? (view?.deliveries ?? []) : [];
  const bases = landings.flatMap(({ merges }) => merges.flatMap((merge) => baseOf(merge) ?? []));
  const history = await configHistory(project.repository, bases);
  const plans = view === null ? undefined : await planChanges(project.repository, view);
  const data: PageData = {
    format: 'temrax-ui/1',
    generatedAt: (host.now?.() ?? new Date()).toISOString(),
    project: {
      name: github ?? project.name,
      github,
      ...(githubHost === publicHost ? {} : { githubHost }),
    },
    journal,
    cost: view === null ? null : costModel(view, history, plans),
  };
  const page = await writePage(host, project.folder, renderPage(data));
  if (journal.state === 'collected') publish?.({ page, data }, 'fresh');
  const opened =
    !remote &&
    !isCiEnvironment(host.environment) &&
    !options.flag('--no-open') &&
    ((await host.showPage?.(page, project.repository)) ?? false);
  const { state, code } = journal;
  if (journal.message) host.liveCollection?.problem?.(journal.message);
  if (view?.deliveryHint) {
    if (host.liveCollection) host.liveCollection.warn(view.deliveryHint);
    else say(view.deliveryHint);
  }
  host.write(
    JSON.stringify({ command: 'ui', exit: EXIT.passed, page, opened, journal: state, code }),
  );
  // A browser that was started may still show nothing, and only the user can see that.
  const words = opened
    ? `Opened in your browser. If you do not see the page, open this file: ${page}`
    : whereToOpen(page, host.environment, undefined, remote);
  say(words);
  if (fileReason) say(fileReason);
  return EXIT.passed;
}
