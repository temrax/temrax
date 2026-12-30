// The command owns the lifetime. A browser request can read a publication but cannot start work.
import { startedByClient } from '@temrax/telemetry';
import { isCiEnvironment } from '@temrax/router';
import { type FSWatcher, watch } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Host } from '../host.ts';
import { mainCheckoutFolder, rootState } from '../observe-root.ts';
import { liveShell, type PageData } from './page.ts';
import { startLivePage, type LivePage } from './live-service.ts';

type OpenBrowser = (address: string) => Promise<boolean>;
type Choice = { readonly open: OpenBrowser } | { readonly reason: string };

export function displayFor(host: Host, repository: string): Choice {
  const env = host.environment;
  if (env.TEMRAX_UI === 'file') return { reason: 'TEMRAX_UI=file selects a local file.' };
  if (
    startedByClient(env) ||
    env.CODEX_SANDBOX ||
    isCiEnvironment(env) ||
    env.SSH_CLIENT ||
    env.SSH_CONNECTION ||
    env.SSH_TTY ||
    !host.terminal?.()
  ) {
    return {
      reason: 'Showing a file here. For live updates run "temrax ui" yourself in a local terminal.',
    };
  }
  const open = host.liveBrowser?.(repository);
  return open ? { open } : { reason: 'No local browser is available. Open the file instead.' };
}

export interface PublishedPage {
  readonly page: string;
  readonly data: PageData;
}

interface Result {
  readonly page: string;
  readonly journal: PageData['journal']['state'];
  readonly code: string | null;
}

type ReaderNotice =
  | {
      readonly kind: 'snapshot';
      readonly snapshot: PublishedPage;
      readonly phase: 'prior' | 'fresh';
      readonly streamFolder?: string;
    }
  | { readonly kind: 'failed' | 'done'; readonly result?: Result };

/** Watch the target and its proofs, not the UI output or the collector's own report files. */
function watchProject(repository: string, changed: () => void) {
  const watchers: FSWatcher[] = [];
  function observe(folder: string, accept: RegExp, recursive = false) {
    try {
      if (rootState(process.platform, folder) !== 'folder') return;
      const listener = watch(folder, { recursive }, (_event, file) => {
        if (!file || accept.test(file.replaceAll('\\', '/'))) changed();
      });
      listener.on('error', () => listener.close());
      watchers.push(listener);
    } catch {
      // Absent Git metadata in an uninitialised project does not prevent displaying its status.
    }
  }
  const git = join(mainCheckoutFolder(repository), '.git');
  observe(repository, /^temrax\.config\.json$/u);
  observe(git, /^(?:HEAD|packed-refs|config)$/u);
  observe(
    join(git, 'refs'),
    /^(?:heads|remotes|temrax\/(?:proofs|approvals|decisions|.+\/journal))(?:\/|$)/u,
    true,
  );
  const permanent = watchers.length;
  return {
    stream(folder: string) {
      for (const previous of watchers.splice(permanent)) previous.close();
      observe(folder, /^(?:inbox|journal)$/u);
      observe(join(folder, 'inbox'), /\.json$/u);
      observe(join(folder, 'journal'), /\.jsonl$/u);
    },
    close() {
      for (const listener of watchers) listener.close();
    },
  };
}

/** Collection also does synchronous work. It cannot occupy the event loop serving the tab. */
function watchPublications(
  argv: readonly string[],
  repository: string,
  page: LivePage,
  announce: (result: Result) => void,
  failed: (result?: Result) => void,
): () => Promise<void> {
  const module = import.meta.url.endsWith('.ts') ? './live-reader.ts' : './live-reader.js';
  const reader = new Worker(new URL(module, import.meta.url), {
    workerData: argv,
    stdout: true,
    stderr: true,
  });
  reader.stdout.resume();
  reader.stderr.resume();
  let running = false;
  let pending = false;
  let stopped = false;
  let scheduled: NodeJS.Timeout | undefined;
  function refresh() {
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    page.refreshing();
    reader.postMessage('collect');
  }
  function changed() {
    if (stopped) return;
    clearTimeout(scheduled);
    scheduled = setTimeout(refresh, 500);
  }
  const watchers = watchProject(repository, changed);
  reader.on('message', (message: ReaderNotice) => {
    if (stopped) return;
    if (message.kind === 'snapshot') {
      if (message.streamFolder) watchers.stream(message.streamFolder);
      page.publish(message.snapshot.data);
      if (message.phase === 'prior') page.refreshing();
      const { page: file, data } = message.snapshot;
      announce({
        page: file,
        journal: message.phase === 'prior' ? 'stored' : data.journal.state,
        code: data.journal.code,
      });
      return;
    }
    if (message.kind === 'failed') failed(message.result);
    running = false;
    if (pending) {
      pending = false;
      changed();
    }
  });
  reader.on('error', () => {
    if (!stopped) failed();
  });
  reader.once('exit', () => {
    if (!stopped) failed();
  });
  refresh();
  return async () => {
    stopped = true;
    clearTimeout(scheduled);
    watchers.close();
    await reader.terminate();
  };
}

/** If startup fails before a result is available, the command can still provide the usual file. */
export async function runLivePage(
  host: Host,
  argv: readonly string[],
  repository: string,
  open: OpenBrowser,
): Promise<boolean> {
  let page: LivePage;
  try {
    page = await startLivePage(liveShell());
  } catch {
    return false;
  }
  let finish: (() => Promise<void>) | undefined;
  try {
    const launched = Promise.resolve()
      .then(() => open(page.address))
      .then(
        (ok) => (ok ? page.claimed : false),
        () => false,
      );
    if (!(await Promise.race([page.claimed, launched]))) return false;
    let announced = false;
    const announce = ({ page: file, journal, code }: Result) => {
      if (announced) return;
      announced = true;
      host.write(
        JSON.stringify({ command: 'ui', exit: 0, page: file, opened: true, journal, code }),
      );
    };
    const failed = (result?: Result) => {
      page.stale();
      if (announced) return;
      if (result) {
        announce(result);
        host.output(
          'stderr',
          Buffer.from('No complete observation yet. Open the file named above for details.\n'),
        );
      }
      void page.stop();
    };
    try {
      finish = watchPublications(argv, repository, page, announce, failed);
    } catch {
      return false;
    }
    host.output('stderr', Buffer.from('Live page open. Close the tab or press Ctrl+C to stop.\n'));
    await page.closed;
    return announced;
  } finally {
    await page.stop();
    await finish?.();
  }
}
