// Show complete local project figures in the browser, or write a self-contained snapshot.
import { observerProgram } from '@temrax/observer';
import { isCiEnvironment } from '@temrax/router';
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
import { displayFor, runLivePage } from './ui/live-session.ts';
import { temraxCommand } from './cli-name.ts';
import {
  browserFor,
  hasContainerDisplay,
  remoteFileHint,
  updateBrowserCopy,
  whereToOpen,
} from './ui/browser.ts';
import { configHistory } from './ui/config-history.ts';
import { baseOf, costModel } from './ui/cost-model.ts';
import { overviewSummary } from './ui/overview-model.ts';
import type { PageData } from './ui/page.ts';
import { lastPage, publishPage, type PageSnapshot } from './ui/last-page.ts';
import { planChanges } from './ui/plan-changes.ts';

const UI_OPTIONS = {
  ...SOURCE_OPTIONS,
  '--gh': 'value',
  '--no-open': 'flag',
  '--file': 'flag',
} as const;

interface Reading {
  readonly account?: string | undefined;
  readonly view: JournalView | null;
  readonly journal: PageData['journal'];
}

const FIRST =
  'No saved page for this version yet. This can take a while once, later pages open at once.';

async function readJournalOf(
  project: Awaited<ReturnType<typeof observedProject>>,
  beforeCollection: (account: string | undefined, first: boolean) => Promise<void>,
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
  if (opened.account !== null) await beforeCollection(opened.account, lastCollection === null);
  let code = 'failed';
  let view: JournalView | null = null;
  let message: string | null = null;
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
    if (error instanceof CliRefusal) {
      code = error.code;
      message = error.message;
    }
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
  return { account: opened.account, view, journal: { state, code, message, lastCollection } };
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
  host: Host & { readonly canOpenPage?: (file: string, repository: string) => boolean },
  onSnapshot?: (snapshot: PageSnapshot, phase: 'prior' | 'fresh') => void,
): Promise<ExitCode> {
  const options = parseOptions(argv, UI_OPTIONS);
  const say = (words: string) => host.output('stderr', Buffer.from(`${words}\n`));
  if (options.flag('--file')) argv = argv.filter((arg) => arg !== '--file');
  const quick =
    !options.flag('--no-open') || onSnapshot
      ? await previousPageProject(host, options).catch(() => null)
      : null;
  let checked: Awaited<ReturnType<typeof observedProject>> | undefined;
  let fallback = false;
  const remote = remoteFileHint(host.environment, host.inContainer);
  let fileReason: string | undefined;
  if (!remote && !options.flag('--no-open') && !options.flag('--file')) {
    if (!quick) {
      checked = await observedProject(host, options);
      await checked.check();
    }
    const repository = quick?.repository ?? checked!.repository;
    const choice = displayFor(host, repository);
    if ('reason' in choice) {
      fileReason = choice.reason;
    } else {
      const start = await runLivePage(host, argv, repository, choice.open, () =>
        quick ? lastPage(host, quick, argv) : Promise.resolve(null),
      );
      if (start === 'live') return EXIT.passed;
      fileReason =
        start === 'port-refused'
          ? `This computer refused the local port. Run "${temraxCommand('ui --file')}" to open a snapshot.`
          : 'The live page could not start. Open the file instead.';
      fallback = true;
    }
  }
  const { environment } = host;
  const mayOpen =
    !options.flag('--no-open') &&
    (!remote || (options.flag('--file') && hasContainerDisplay(environment))) &&
    !fallback &&
    !isCiEnvironment(environment);
  const desktop = mayOpen ? host.showPage : undefined;
  let early: boolean | undefined;
  let previous: Awaited<ReturnType<typeof lastPage>> = null;
  const preview = async (source: Parameters<typeof lastPage>[1]) => {
    let available = false;
    const canOpen = (page: string) => {
      try {
        available =
          host.canOpenPage?.(page, source.repository) ??
          browserFor(page, host.platform, environment, undefined, source.repository) !== null;
      } catch {
        available = false;
      }
      return available;
    };
    previous = await lastPage(host, source, argv, desktop ? canOpen : undefined);
    if (!previous) return;
    onSnapshot?.(previous, 'prior');
    if (desktop && available) early = await desktop(previous.page, source.repository);
    const at = previous.at;
    say(`Last complete observation: ${at ?? 'time unknown'}. Updating the figures.`);
  };
  if (quick) await preview(quick);
  let announced = false;
  const announce = () => {
    if (announced || previous || !desktop) return;
    announced = true;
    say(FIRST);
  };
  if (quick) announce();
  const progress = setInterval(() => say('Still collecting the figures for this project.'), 12_000);
  progress.unref();
  try {
    const project = checked ?? (await observedProject(host, options));
    if (!checked) await project.check();
    const { name: github, host: githubHost } = await observedSite(
      project.repository,
      options.value('--git'),
    );
    const { view, journal, account } = await readJournalOf(project, async (current, first) => {
      if (first && !desktop) say(FIRST);
      if (!quick && (desktop || onSnapshot))
        await preview({ ...project, account: async () => current });
      announce();
    });
    // Settings named on the command line say nothing about what the project had earlier.
    const landings = options.value('--config-dir') === undefined ? (view?.deliveries ?? []) : [];
    const bases = landings.flatMap(({ merges }) => merges.flatMap((merge) => baseOf(merge) ?? []));
    const history = await configHistory(project.repository, bases);
    const plans = view === null ? undefined : await planChanges(project.repository, view);
    const cost = view === null ? null : costModel(view, history, plans);
    const overview = overviewSummary(cost);
    const agents = await readAgentsOf(project.repository, options.value('--git'), host);
    if (journal.state !== 'collected' && !previous && journal.code !== 'account_unknown') {
      const associated =
        account === undefined ? project : { ...project, account: async () => account };
      previous = await lastPage(host, associated, argv);
    }
    const snapshot = await publishPage(
      host,
      project,
      argv,
      account ?? previous?.account,
      {
        format: 'temrax-ui/1',
        generatedAt: (host.now?.() ?? new Date()).toISOString(),
        collectedAt:
          journal.state === 'collected'
            ? (view?.report.observedAt ?? null)
            : journal.lastCollection,
        project: {
          name: github ?? project.name,
          github,
          ...(githubHost === publicHost ? {} : { githubHost }),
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
    const opened = early ?? (await desktop?.(page, project.repository)) ?? false;
    let copyFailed = false;
    if (early) {
      try {
        await updateBrowserCopy(page, host.platform, host.environment, project.repository);
      } catch {
        copyFailed = true;
        say(`Could not update the browser copy. Open this file instead: ${page}`);
      }
    }
    if (journal.message) host.liveCollection?.problem?.(journal.message);
    if (view?.deliveryHint) {
      if (host.liveCollection) host.liveCollection.warn(view.deliveryHint);
      else say(view.deliveryHint);
    }
    host.write(
      JSON.stringify({ command: 'ui', exit: EXIT.passed, page, opened, journal: state, code }),
    );
    if (state !== 'collected') {
      say(
        code === 'busy'
          ? 'Another collection is still running. Run temrax ui again in some minutes.'
          : `Not refreshed (${code}). ${journal.message ?? 'Check the repository and run temrax ui again.'}`,
      );
    }
    if (fileReason) say(fileReason);
    if (copyFailed) return EXIT.passed;
    if (early) {
      say(
        state === 'collected'
          ? 'Updated. Reload the page in your browser.'
          : 'Reload the page for details.',
      );
    } else {
      say(
        opened
          ? `Opened in your browser. If you do not see the page, open this file: ${page}`
          : whereToOpen(page, host.environment, undefined, remote),
      );
    }
    return EXIT.passed;
  } finally {
    clearInterval(progress);
  }
}
