// The command owns the lifetime. A browser request can read a publication but cannot start work.
import { startedByClient } from '@temrax/telemetry';
import { isCiEnvironment } from '@temrax/router';
import { liveGitFolders, observerProgram } from '@temrax/observer';
import { type FSWatcher, lstatSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { temraxCommand } from '../cli-name.ts';
import type { Host } from '../host.ts';
import { rootState } from '../observe-root.ts';
import { hostPath } from '../options.ts';
import { placesOf, realHome } from '../places.ts';
import { agentsModel, DEFAULT_CREDENTIAL_NAMES } from './agents-model.ts';
import { remoteFileHint } from './browser.ts';
import { handleKeyAction } from './key-action.ts';
import type { PageSnapshot, PreviousPage } from './last-page.ts';
import { liveShell, type PageData } from './page.ts';
import {
  coversCurrentInput,
  positionOf,
  projectPosition,
  stopRequested,
  type ReadPosition,
} from './live-inputs.ts';
import { startLivePage, type LiveActions, type LivePage } from './live-service.ts';
import { handleModelsRefreshAction } from './models-refresh-action.ts';
import { handleAgentSaveAction } from './save-action.ts';
import { createVerifiedKeyStore, type VerifiedKeyStore } from './verified-keys.ts';

type OpenBrowser = (address: string, consumed: AbortSignal) => Promise<boolean>;
type Choice = { readonly open: OpenBrowser } | { readonly reason: string };
type GitFolders = Awaited<ReturnType<typeof liveGitFolders>>;

export function displayFor(host: Host, repository: string): Choice {
  const env = host.environment;
  const remote = remoteFileHint(env, host.inContainer);
  if (remote) return { reason: remote };
  if (env.TEMRAX_UI === 'file') return { reason: 'TEMRAX_UI=file selects a local file.' };
  if (env.WSL_DISTRO_NAME)
    return { reason: 'WSL uses a file so the Windows browser can open the page.' };
  if (startedByClient(env) || env.CODEX_SANDBOX || isCiEnvironment(env) || !host.terminal?.()) {
    const terminal =
      host.platform === 'win32' ? 'PowerShell, cmd or Windows Terminal' : 'a local terminal';
    return {
      reason:
        'Showing a file here. For live updates run "' +
        temraxCommand('ui') +
        '" yourself in ' +
        terminal +
        '.',
    };
  }
  const open = host.liveBrowser?.(repository);
  return open ? { open } : { reason: 'Live updates need a local browser. Showing a file here.' };
}

interface Result {
  readonly page: string;
  readonly journal: PageData['journal']['state'];
  readonly code: string | null;
  readonly message?: string;
}

function problemFor(result?: Result): string {
  if (result?.code === 'busy') return 'Another collection is still running. Wait for it to finish.';
  if (result?.journal === 'not_set_up')
    return 'This project is not set up. Run ' + temraxCommand('init') + ' in the project.';
  return (
    result?.message ||
    'Collection failed. Check the repository and run ' + temraxCommand('ui') + ' again.'
  );
}

type ReaderNotice =
  | {
      readonly kind: 'snapshot';
      readonly snapshot: PageSnapshot;
      readonly phase: 'prior' | 'fresh';
      readonly read?: ReadPosition;
    }
  | { readonly kind: 'stream'; readonly folder: string }
  | { readonly kind: 'sourcesChanged' }
  | { readonly kind: 'released' }
  | { readonly kind: 'warning'; readonly text: string }
  | { readonly kind: 'deferred' }
  | { readonly kind: 'finished'; readonly saved: boolean }
  | { readonly kind: 'done' }
  | { readonly kind: 'failed'; readonly result?: Result; readonly message?: string };

/** Watch the target and its proofs, not the UI output or the collector's own report files. */
function watchProject(
  repository: string,
  folders: GitFolders | undefined,
  configDir: string | undefined,
  changed: (store: boolean) => void,
  lockChanged: () => void,
) {
  const watchers: FSWatcher[] = [];
  function observe(
    folder: string,
    accept: RegExp | readonly string[],
    recursive = false,
    store = false,
  ) {
    try {
      if (rootState(process.platform, folder) !== 'folder') return;
      const listener = watch(folder, { recursive }, (_event, file) => {
        const name = file?.replaceAll('\\', '/');
        if (store && name === 'collector.lock') return lockChanged();
        if (!name || (accept instanceof RegExp ? accept.test(name) : accept.includes(name)))
          changed(
            store || !!(recursive && name?.startsWith('temrax/') && name.endsWith('/journal')),
          );
      });
      listener.on('error', () => listener.close());
      watchers.push(listener);
    } catch {
      // Absent Git metadata in an uninitialised project does not prevent displaying its status.
    }
  }
  const git = folders?.common ?? join(repository, '.git');
  const local = folders?.local ?? git;
  const files = new Map<string, string[]>();
  function include(folder: string, ...names: string[]) {
    files.set(folder, [...(files.get(folder) ?? []), ...names]);
  }
  include(repository, 'temrax.config.json');
  if (configDir && configDir !== repository) include(configDir, 'temrax.config.json');
  include(git, 'HEAD', 'config');
  if (local !== git) include(local, 'HEAD');
  include(local, 'config.worktree');
  if (folders && !folders.files) include(join(git, 'reftable'), 'tables.list');
  for (const [folder, names] of files)
    observe(folder, folder === git ? [...names, 'packed-refs'] : names);
  observe(
    join(git, 'refs'),
    /^(?:heads|remotes|temrax\/(?:proofs|approvals|decisions|.+\/journal))(?:\/|$)/u,
    true,
  );
  const permanent = watchers.length;
  return {
    position: () => projectPosition(git, files),
    stream(folder: string) {
      for (const previous of watchers.splice(permanent)) previous.close();
      observe(folder, /^(?:inbox|journal)$/u, false, true);
      observe(join(folder, 'inbox'), /\.json$/u, false, true);
      observe(join(folder, 'journal'), /\.jsonl$/u, false, true);
    },
    close() {
      for (const listener of watchers) listener.close();
    },
  };
}

function statToken(path: string): string {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    if (!info) return 'missing';
    const kind = info.isSymbolicLink()
      ? 'symlink'
      : info.isDirectory()
        ? 'dir'
        : info.isFile()
          ? 'file'
          : 'other';
    return `${kind}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return 'error';
  }
}

/** Stat-only signature of `~/.temrax` and `~/.temrax/keys.env` (never reads or returns contents). */
function keyFileSignature(host: Host): string {
  const { root, keyFile } = placesOf(realHome(host.home));
  return `${statToken(root)}|${statToken(keyFile)}`;
}

function withVerifiedKeys(data: PageData, host: Host, verifiedKeys: VerifiedKeyStore): PageData {
  if (!data.agents) return data;
  const credentialNames = data.agents.workingConfig?.credentialNames ?? DEFAULT_CREDENTIAL_NAMES;
  const candidates = Object.entries(credentialNames)
    .filter(([, name]) => data.agents!.keySources[name] === 'key_file')
    .map(([vendor, name]) => ({ vendor, name }));
  const matched = verifiedKeys.currentMatches(host, candidates);
  if (matched.length === 0) {
    if (!data.agents.verifiedKeys) return data;
    const { verifiedKeys: _dropped, ...rest } = data.agents;
    return { ...data, agents: rest };
  }
  return { ...data, agents: { ...data.agents, verifiedKeys: matched } };
}

/** Windows looks up Path without regard to case, but a worker's private copy does not. */
export function windowsReaderEnvironment(environment: NodeJS.ProcessEnv) {
  const name = Object.keys(environment).find((key) => key.toUpperCase() === 'PATH');
  if (!name || name === 'PATH') return environment;
  const { [name]: path, ...rest } = environment;
  return { ...rest, PATH: path };
}

/** Collection also does synchronous work. It cannot occupy the event loop serving the tab. */
function watchPublications(
  argv: readonly string[],
  repository: string,
  folders: GitFolders | undefined,
  host: Host,
  page: LivePage,
  announce: (result: Result) => void,
  failed: (result?: Result, message?: string) => void,
  readerStopped: () => void,
  published: boolean,
  warn: (text: string) => void,
  verifiedKeys: VerifiedKeyStore,
) {
  const configIndex = argv.indexOf('--config-dir');
  const configDir =
    configIndex < 0 ? undefined : resolve(hostPath(host, argv[configIndex + 1]!, '--config-dir'));
  const module = import.meta.url.endsWith('.ts') ? './live-reader.ts' : './live-reader.js';
  const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const released = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<boolean>();
  let deferred = false;
  const reader = new Worker(new URL(module, import.meta.url), {
    ...(process.platform === 'win32' && { env: windowsReaderEnvironment(process.env) }),
    workerData: { argv, flag, published, git: folders?.files ? folders.common : null },
    stdout: true,
    stderr: true,
  });
  reader.stdout.resume();
  reader.stderr.resume();
  let running: PromiseWithResolvers<void> | undefined;
  let pending = false;
  let busy = false;
  let lockMoved = false;
  // Undefined forces a read. A null position is unknown and cannot dismiss a notification.
  let projectAtStart: string | null | undefined;
  let checkProject = true;
  let collectAgentsEpoch = 0;
  const retries = [2_000, 5_000, 10_000];
  let failures = 0;
  let stream: string | undefined;
  let read: ReadPosition | undefined;
  let stopped = false;
  let scheduled: NodeJS.Timeout | undefined;
  function refresh() {
    scheduled = undefined;
    if (stopped || running) return;
    const notified = pending;
    pending = false;
    if (page.isConnected?.() === false) return;
    const position = read && positionOf(read);
    const covered =
      typeof projectAtStart === 'string' && read && coversCurrentInput(read, position);
    if (covered && !checkProject) return;
    // Take the baseline before collection. A missed edit during the read must remain visible.
    const current = watchers.position();
    checkProject = false;
    // A timer needs evidence of movement. A retained inbox entry or unreadable
    // position alone must not restart the collector every minute.
    if (current === projectAtStart && (covered || (!notified && position === read?.position))) {
      if (!notified) reader.postMessage('check');
      return;
    }
    projectAtStart = current;
    collectAgentsEpoch = page.agentsEpoch?.() ?? 0;
    running = Promise.withResolvers<void>();
    lockMoved = false;
    page.refreshing();
    reader.postMessage('collect');
  }
  function changed(store: boolean) {
    if (stopped || page.isConnected?.() === false) return;
    if (!store) {
      checkProject = true;
      // The reader may have seen a transient edit even when it has since been undone.
      if (running) projectAtStart = undefined;
    }
    pending = true;
    if (running) return;
    clearTimeout(scheduled);
    scheduled = setTimeout(refresh, 500);
  }
  const watchers = watchProject(repository, folders, configDir, changed, () => {
    // The other collector may finish before its busy reply reaches us. Our own successful
    // collection also moves the lock and must never schedule another collection.
    if (running) lockMoved = true;
    else if (busy) changed(true);
  });
  reader.on('message', (message: ReaderNotice) => {
    if (message.kind === 'released') {
      released.resolve();
      return;
    }
    if (message.kind === 'deferred') {
      deferred = true;
      return;
    }
    if (message.kind === 'finished') {
      finished.resolve(message.saved);
      return;
    }
    if (stopped) return;
    if (message.kind === 'sourcesChanged') {
      if (!running) {
        projectAtStart = undefined;
        changed(false);
      }
      return;
    }
    if (message.kind === 'stream') {
      if (stream !== message.folder) {
        stream = message.folder;
        watchers.stream(stream);
      }
      return;
    }
    if (message.kind === 'warning') {
      warn(message.text);
      return;
    }
    if (message.kind === 'snapshot') {
      if (message.read) {
        if (read?.folder !== message.read.folder) {
          // The first attempt may have created the folder and its subdirectories.
          watchers.stream(message.read.folder);
          // Another collector can consume a pending event before we attach. Check once even if
          // the inbox is now empty. Only a known, matching position proves the read caught up.
          if (!coversCurrentInput(message.read)) changed(true);
        }
        read = message.read;
      }
      const preservedAgents =
        page.publish(
          withVerifiedKeys(message.snapshot.data, host, verifiedKeys),
          undefined,
          collectAgentsEpoch,
        ) === true;
      if (message.phase === 'fresh' && preservedAgents) {
        projectAtStart = undefined;
        pending = true;
      }
      if (message.phase === 'prior') page.refreshing();
      const { page: file, data } = message.snapshot;
      announce({
        page: file,
        journal: message.phase === 'prior' ? 'stored' : data.journal.state,
        code: data.journal.code,
      });
      return;
    }
    running?.resolve();
    running = undefined;
    busy = message.kind === 'failed' && message.result?.code === 'busy';
    if (message.kind === 'failed') {
      failed(message.result, message.message);
      // A failed attempt never proves we caught up, even if the journal did not move.
      projectAtStart = undefined;
      const delay = retries[failures++] ?? 30_000;
      if (busy && lockMoved) changed(true);
      else scheduled = setTimeout(refresh, delay);
      return;
    }
    failures = 0;
    if (pending) changed(true);
    else if (checkProject) refresh();
  });
  // The tab keeps its last figures and tells the user to restart when the reader dies.
  function lostReader() {
    if (stopped) return;
    stopped = true;
    running?.resolve();
    readerStopped();
  }
  reader.on('error', lostReader);
  reader.once('exit', () => {
    released.resolve();
    finished.resolve(false);
    lostReader();
  });
  refresh();
  return {
    checkInputs() {
      checkProject = true;
      if (!running && !scheduled) refresh();
    },
    get collecting() {
      return running?.promise;
    },
    async stop() {
      stopped = true;
      clearTimeout(scheduled);
      watchers.close();
      if (stopRequested(flag)) await released.promise;
      if (deferred) {
        reader.postMessage('finish');
        if (!(await finished.promise)) warn('Could not save the final observation report.');
      }
      await reader.terminate();
    },
  };
}

/** Closed save, model-refresh, and personal-key actions bound to the fixed repository of this live `temrax ui` run. */
export function liveActionsFor(
  host: Host,
  repository: string,
  gitOption?: string,
  verifiedKeys: VerifiedKeyStore = createVerifiedKeyStore(),
): LiveActions {
  let lastKeySig = keyFileSignature(host);
  const refreshAgentsWithSig = async (recordSig: boolean) => {
    const git = gitOption ?? observerProgram(repository, 'git');
    if (git === undefined) return null;
    const sig = keyFileSignature(host);
    try {
      const agents = await agentsModel({ repository, git }, host, verifiedKeys);
      if (recordSig) lastKeySig = sig;
      return { agents, sig };
    } catch {
      return null;
    }
  };
  const refreshAgents = async () => (await refreshAgentsWithSig(true))?.agents ?? null;
  return {
    syncKeyStatus() {
      if (keyFileSignature(host) === lastKeySig) return null;
      return refreshAgentsWithSig(false).then((res) =>
        res
          ? {
              agents: res.agents,
              markSeen() {
                lastKeySig = res.sig;
              },
            }
          : null,
      );
    },
    async saveAgents(payload) {
      const git = gitOption ?? observerProgram(repository, 'git');
      if (git === undefined) {
        return {
          status: 400,
          body: {
            ok: false,
            code: 'git_missing',
            message: 'Git is needed to update temrax.config.json.',
          },
        };
      }
      const result = await handleAgentSaveAction(payload, { repository, git, host });
      if (
        result.status === 200 ||
        (result.status === 409 && result.body.code === 'config_changed')
      ) {
        const agents = await refreshAgents();
        if (agents !== null) {
          return {
            status: result.status,
            body: { ...result.body, agents },
            nextAgents: agents,
          };
        }
      }
      return { status: result.status, body: result.body };
    },
    async applyKey(payload) {
      const result = await handleKeyAction(payload, { repository, host, verifiedKeys });
      if (
        result.status === 200 ||
        (result.status === 409 && result.body.code === 'key_name_changed')
      ) {
        const agents = await refreshAgents();
        if (agents !== null) {
          return {
            status: result.status,
            body: { ...result.body, agents },
            nextAgents: agents,
          };
        }
      }
      return { status: result.status, body: result.body };
    },
    async refreshModels(payload) {
      const result = await handleModelsRefreshAction(payload, { repository, host });
      if (result.status === 200) {
        const agents = await refreshAgents();
        if (agents !== null) {
          return {
            status: 200,
            body: { ...result.body, agents },
            nextAgents: agents,
          };
        }
      }
      return { status: result.status, body: result.body };
    },
  };
}

/** If startup fails before a result is available, the command can still provide the usual file. */
export async function runLivePage(
  host: Host,
  argv: readonly string[],
  repository: string,
  open: OpenBrowser,
  prior: () => Promise<PreviousPage | null>,
  start = startLivePage,
  gitOption?: string,
): Promise<'live' | 'port-refused' | 'unavailable'> {
  const verifiedKeys = createVerifiedKeyStore();
  let reader: ReturnType<typeof watchPublications> | undefined;
  let page: LivePage;
  try {
    page = await start(liveShell(), undefined, {
      ...liveActionsFor(host, repository, gitOption, verifiedKeys),
      checkInputs: () => reader?.checkInputs(),
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException | null;
    if (
      (failure?.syscall === 'listen' || failure?.syscall === 'bind') &&
      (failure.code === 'EACCES' || failure.code === 'EPERM')
    )
      return 'port-refused';
    return 'unavailable';
  }
  let output: Result | undefined;
  const interrupted = Promise.withResolvers<void>();
  let exit: number | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    if (exit !== undefined) process.exit(exit);
    exit = signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143;
    interrupted.resolve();
    void page.stop();
  };
  const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const;
  for (const signal of signals) process.on(signal, interrupt);
  try {
    const launched = Promise.resolve()
      .then(() => open(page.address, page.consumed))
      .then(
        (ok) => (ok ? page.claimed : false),
        () => false,
      );
    const preview = prior().catch(() => null);
    if (!(await Promise.race([page.claimed, launched]))) return 'unavailable';
    let complete: Result | undefined;
    let failure: Result | undefined;
    const announce = (next: Result) => {
      complete = next;
    };
    const previous = await preview;
    if (previous) {
      const { overview, full } = previous.live();
      page.publish(overview, full);
      page.refreshing();
      announce({ page: previous.page, journal: 'stored', code: overview.journal.code });
    }
    const warn = (text: string) => host.output('stderr', Buffer.from(text + '\n'));
    let lost = false;
    const failed = (attempt?: Result, message?: string) => {
      const reason = message || problemFor(attempt);
      const at = (host.now?.() ?? new Date()).toISOString().slice(0, 16).replace('T', ' ');
      const notice = 'Attempted ' + at + ' UTC. ' + reason;
      page.stale(notice);
      warn(notice);
      failure = attempt;
    };
    const readerStopped = () => {
      lost = true;
      const reason =
        'The collection reader stopped unexpectedly. Run ' + temraxCommand('ui --file') + ' again.';
      warn(reason);
      page.readerStopped(reason);
    };
    try {
      const folders = await liveGitFolders(repository, gitOption).catch(() => undefined);
      reader = watchPublications(
        argv,
        repository,
        folders,
        host,
        page,
        announce,
        failed,
        readerStopped,
        !!previous,
        warn,
        verifiedKeys,
      );
      warn('Live page open. Close the tab or press Ctrl+C to stop.');
    } catch {
      readerStopped();
    }
    await page.closed;
    // Wait only for the attempt already in flight. A failed attempt may have a path but
    // does not supply a complete page, and a pending retry must not start after close.
    const collecting = reader?.collecting;
    if (!complete && collecting && !lost && exit === undefined) {
      host.output(
        'stderr',
        Buffer.from(
          'The page was closed. Finishing the first collection, so the next start is fast. Press Ctrl+C to stop.\n',
        ),
      );
      await Promise.race([collecting, interrupted.promise]);
    }
    // A dead reader is a CLI failure, even if an earlier generation was already visible.
    // Emit just one terminal result, once the outcome of the command is known.
    if (lost) throw new Error('UI reader stopped');
    output = complete ?? failure;
    if (!output) throw new Error('UI file unavailable');
    return 'live';
  } finally {
    await page.stop();
    const reminder = setTimeout(
      () => host.output('stderr', Buffer.from('Stopping, one moment.\n')),
      1_000,
    );
    try {
      await reader?.stop();
    } finally {
      clearTimeout(reminder);
    }
    for (const signal of signals) process.off(signal, interrupt);
    if (output) {
      const { page: file, journal, code } = output;
      host.write(
        JSON.stringify({ command: 'ui', exit: exit ?? 0, page: file, opened: true, journal, code }),
      );
    }
    if (exit !== undefined) process.exit(exit);
  }
}
