// Show complete local project figures in the browser, or write a self-contained snapshot.
import { getSystemErrorMessage } from 'node:util';
import { ObservationPathError, observerProgram } from '@temrax/observer';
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

function collectionAdvice(code: string): string | null {
  switch (code) {
    case 'journal_broken':
      return 'The journal contains unreadable entries. Restore the last intact journal from backup before collecting again.';
    case 'lock_unreadable':
      return 'The collection lock cannot be read. Check access to the observation folder, then run temrax ui again.';
    case 'lock_lost':
      return 'This call lost its collection lock. Wait for the other collector to finish, then run temrax ui again.';
    case 'not_a_directory':
      return 'A file blocks an observation folder. Restore the folder, then run temrax ui again.';
    case 'failed':
      return 'Collection failed. Check free disk space and write access to the observation folder, then run temrax ui again.';
    default:
      return null;
  }
}

export function failureOf(error: unknown) {
  if (error instanceof CliRefusal) return error;
  if (error instanceof ObservationPathError)
    return {
      code: 'failed',
      message:
        collectionAdvice(error.code) ?? 'Check the observation folder and run temrax ui again.',
    };
  // Preserve the system's reason without copying paths from a local error into the page.
  const errno = (error as NodeJS.ErrnoException | null)?.errno;
  if (typeof errno === 'number' && Number.isSafeInteger(errno) && errno < 0)
    return {
      code: 'failed',
      message: `${getSystemErrorMessage(errno)}. Check disk space and folder permissions, then run temrax ui again.`,
    };
  return { code: 'failed', message: collectionAdvice('failed') };
}

async function readJournalOf(
  project: Awaited<ReturnType<typeof observedProject>>,
  beforeCollection: (account: string | undefined, first: boolean) => Promise<void>,
): Promise<Reading> {
  const none = { code: null, message: null, lastCollection: null };
  let opened;
  let first;
  try {
    opened = await project.open();
    first = opened.state().lastReport === null;
  } catch (error) {
    const state = error instanceof NotSetUp ? 'not_set_up' : 'unreadable';
    const { code, message } = failureOf(error);
    return {
      view: null,
      journal: {
        ...none,
        state,
        code,
        message,
        ...(error instanceof CliRefusal && error.place ? { place: error.place } : {}),
      },
    };
  }
  if (opened.account !== null) await beforeCollection(opened.account, first);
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
    message = collectionAdvice(code);
  } catch (error) {
    ({ code, message } = failureOf(error));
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
  const lastCollection = view === null ? null : opened.lastSuccess();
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
      const start = await runLivePage(
        host,
        argv,
        repository,
        choice.open,
        () => (quick ? lastPage(host, quick, argv) : Promise.resolve(null)),
        undefined,
        options.value('--git'),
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
    // Remember what was on disk before this call, even when it opens no browser.
    if (!quick) previous = await lastPage(host, project, argv);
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
    const titles = await view?.titles?.();
    const cost = view === null ? null : costModel(view, history, plans, titles);
    const overview = overviewSummary(cost);
    const agents = await readAgentsOf(project.repository, options.value('--git'), host);
    const selected =
      journal.state !== 'collected' && account === undefined && previous?.account !== undefined
        ? await project.account().catch(() => null)
        : account;
    const snapshot = await publishPage(
      host,
      project,
      argv,
      selected ?? undefined,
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
    const opened = early ?? (await desktop?.(page, project.repository)) ?? false;
    let copyFailed = false;
    const sameTab = early && page === previous?.page;
    if (sameTab) {
      try {
        await updateBrowserCopy(page, host.platform, host.environment, project.repository);
      } catch {
        copyFailed = true;
      }
    }
    if (journal.message) host.liveCollection?.problem?.(journal.message);
    if (view?.deliveryHint) {
      if (host.liveCollection) host.liveCollection.warn(view.deliveryHint);
      else say(view.deliveryHint);
    }
    host.write(
      JSON.stringify({
        command: 'ui',
        exit: EXIT.passed,
        page,
        opened,
        journal: state,
        code,
        ...(journal.place ? { place: journal.place, message: journal.message } : {}),
      }),
    );
    if (snapshot.newer) {
      say('Another call has written newer figures. The page has been kept.');
    } else if (state !== 'collected') {
      say(
        code === 'busy'
          ? 'Another collection is still running. Run temrax ui again in some minutes.'
          : `Not refreshed (${code}). ${journal.message ?? 'Check the repository and run temrax ui again.'}`,
      );
    }
    if (fileReason) say(fileReason);
    if (copyFailed) {
      say(`Could not update the browser copy. Open this file instead: ${page}`);
      return EXIT.passed;
    }
    if (sameTab) {
      say(
        state === 'collected' || snapshot.newer
          ? `Updated. Reload the page in your browser, or open this file: ${page}`
          : `Reload the page for details, or open this file: ${page}`,
      );
    } else {
      say(
        opened && !early
          ? `Opened in your browser. If you do not see the page, open this file: ${page}`
          : whereToOpen(page, host.environment, undefined, remote),
      );
    }
    return EXIT.passed;
  } finally {
    clearInterval(progress);
  }
}
