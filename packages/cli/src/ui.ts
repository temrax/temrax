// `temrax ui`: one local HTML file with what this computer recorded about the project, opened in the
// browser. No server, no port and no request. The page never writes.
import { observerProgram } from '@temrax/observer';
import { observedSite } from './project-identity.ts';
import { publicHost } from './github-site.ts';
import type { Host } from './host.ts';
import {
  NotSetUp,
  observedProject,
  previousPageProject,
  SOURCE_OPTIONS,
  type JournalView,
} from './observe.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { agentsModel } from './ui/agents-model.ts';
import { whereToOpen } from './ui/browser.ts';
import { configHistory } from './ui/config-history.ts';
import { baseOf, costModel } from './ui/cost-model.ts';
import { overviewSummary } from './ui/overview-model.ts';
import type { PageData } from './ui/page.ts';
import { firstPage, lastPage, publishPage, type PageSnapshot } from './ui/last-page.ts';
import { planChanges } from './ui/plan-changes.ts';

const UI_OPTIONS = { ...SOURCE_OPTIONS, '--gh': 'value', '--no-open': 'flag' } as const;

interface Reading {
  readonly account?: string | undefined;
  readonly view: JournalView | null;
  readonly journal: PageData['journal'];
}

const FIRST = 'Reading the sessions of this project. The first time this can take some minutes.';

async function readJournalOf(
  project: Awaited<ReturnType<typeof observedProject>>,
  say: (words: string) => void,
  beforeCollection: (account: string | undefined) => Promise<void>,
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
  if (opened.account !== null) await beforeCollection(opened.account);
  let code = 'failed';
  let view: JournalView | null = null;
  if (lastCollection === null) say(FIRST);
  try {
    const collected = await opened.collect();
    view = collected.view;
    if (collected.status === 'collected')
      return {
        account: opened.account ?? undefined,
        view,
        journal: { ...none, state: 'collected' },
      };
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
  return { account: opened.account, view, journal: { state, code, message: null, lastCollection } };
}

/** Reads agent and router data for Overview, Agents and Smart API Router without failing `ui`. */
async function readAgentsOf(
  repository: string,
  gitOption: string | undefined,
  host: Host,
): Promise<PageData['agents']> {
  const git = gitOption ?? observerProgram(repository, 'git');
  if (git === undefined) return null;
  try {
    return await agentsModel({ repository, git }, host);
  } catch {
    return null;
  }
}

/** The browser opens once. The caller can also consume each complete observation as a whole. */
export async function ui(
  argv: readonly string[],
  host: Host,
  onSnapshot?: (snapshot: PageSnapshot, phase: 'prior' | 'fresh') => void,
): Promise<ExitCode> {
  const options = parseOptions(argv, UI_OPTIONS);
  const say = (words: string) => host.output('stderr', Buffer.from(`${words}\n`));
  const show = options.flag('--no-open') ? undefined : host.showPage;
  const interactive = show !== undefined && !!host.terminal?.();
  let early: boolean | undefined;
  let previous: Awaited<ReturnType<typeof lastPage>> = null;
  const preview = async (source: Parameters<typeof lastPage>[1]) => {
    previous = await lastPage(host, source, argv, interactive);
    if (!previous) {
      const waiting = interactive && (await firstPage(host, source));
      if (waiting && show) early = await show(waiting, source.repository);
      return;
    }
    onSnapshot?.(previous, 'prior');
    early = (await show?.(previous.page, source.repository)) ?? false;
    const at = previous.at;
    say(`Last complete observation: ${at ?? 'time unknown'}. Updating the figures.`);
  };
  const quick =
    show || onSnapshot ? await previousPageProject(host, options).catch(() => null) : null;
  if (quick) await preview(quick);

  const project = await observedProject(host, options);
  await project.check();
  const { name: github, host: githubHost } = await observedSite(
    project.repository,
    options.value('--git'),
  );
  const { view, journal, account } = await readJournalOf(project, say, async (current) => {
    if (!quick && (show || onSnapshot)) await preview({ ...project, account: async () => current });
  });
  // Settings named on the command line say nothing about what the project had earlier.
  const landings = options.value('--config-dir') === undefined ? (view?.deliveries ?? []) : [];
  const bases = landings.flatMap(({ merges }) => merges.flatMap((merge) => baseOf(merge) ?? []));
  const history = await configHistory(project.repository, bases);
  const plans = view === null ? undefined : await planChanges(project.repository, view);
  const cost = view === null ? null : costModel(view, history, plans);
  const overview = overviewSummary(cost);
  const agents = await readAgentsOf(project.repository, options.value('--git'), host);
  if (options.flag('--no-open') && journal.state !== 'collected' && !previous) {
    const associated = { ...project, account: async () => account ?? null };
    previous = await lastPage(host, associated, argv);
  }
  const snapshot = await publishPage(
    host,
    project,
    argv,
    account,
    {
      format: 'temrax-ui/1',
      generatedAt: (host.now?.() ?? new Date()).toISOString(),
      collectedAt:
        journal.state === 'collected' ? (view?.report.observedAt ?? null) : journal.lastCollection,
      project: {
        name: github ?? project.name,
        github,
        ...(githubHost === publicHost ? {} : { githubHost }),
        ...(options.value('--repository') === undefined ? {} : { startedWithRepository: true }),
      },
      journal,
      overview,
      cost,
      agents,
    },
    previous,
  );
  const { page } = snapshot;
  const { state, code } = journal;
  if (state === 'collected') onSnapshot?.(snapshot, 'fresh');
  const opened = early ?? (await show?.(page, project.repository)) ?? false;
  if (view?.deliveryHint) say(view.deliveryHint);
  host.write(
    JSON.stringify({ command: 'ui', exit: EXIT.passed, page, opened, journal: state, code }),
  );
  if (early && interactive) {
    say(
      state === 'collected'
        ? `Updated the open page: ${page}`
        : `Not refreshed. See the collection status: ${page}`,
    );
  } else if (early) {
    say(
      state === 'collected'
        ? `Updated. Reload the page to see the new figures: ${page}`
        : `Not refreshed. The last complete page is unchanged. Details: ${page}`,
    );
  } else {
    say(
      opened
        ? `Opened in your browser. If you do not see the page, open this file: ${page}`
        : whereToOpen(page, host.environment),
    );
  }
  return EXIT.passed;
}
