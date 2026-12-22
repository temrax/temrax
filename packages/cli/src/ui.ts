// `temrax ui`: one local HTML file with what this computer recorded about the project, opened in the
// browser. No server, no port and no request. The page never writes.
import { randomUUID } from 'node:crypto';
import { realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { githubOrigin } from '@temrax/observer';
import type { Host } from './host.ts';
import {
  NotSetUp,
  OBSERVE_OPTIONS,
  observedProject,
  rootState,
  type JournalView,
} from './observe.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { configHistory } from './ui/config-history.ts';
import { baseOf, costModel } from './ui/cost-model.ts';
import { renderPage, type PageData } from './ui/page.ts';

// Where the data stands is named as for `observe`. Its line and its report version are its own.
const {
  '--measurement-line': _line,
  '--report-version': _version,
  ...SOURCE_OPTIONS
} = OBSERVE_OPTIONS;
const UI_OPTIONS = { ...SOURCE_OPTIONS, '--no-open': 'flag' } as const;

/** Refusals that say something about the project and nothing about the command line. */
const UNREADABLE: ReadonlySet<string> = new Set([
  'config_refused',
  'predicate_unknown',
  'repository_unreadable',
]);

interface Reading {
  readonly view: JournalView | null;
  readonly journal: PageData['journal'];
}

async function readJournalOf(
  project: Awaited<ReturnType<typeof observedProject>>,
): Promise<Reading> {
  const none = { code: null, message: null, lastCollection: null };
  let opened;
  try {
    opened = await project.open();
  } catch (error) {
    if (!(error instanceof CliRefusal) || !UNREADABLE.has(error.code)) throw error;
    const state = error instanceof NotSetUp ? 'not_set_up' : 'unreadable';
    const { code, message } = error;
    return { view: null, journal: { ...none, state, code, message } };
  }
  const lastCollection = opened.state().lastReport;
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
  // The collection stopped. The journal still holds what earlier ones stored.
  view ??= await opened.stored().catch(() => null);
  const state = view === null ? 'unreadable' : 'stored';
  return { view, journal: { state, code, message: null, lastCollection } };
}

/** Replaces the project's page in one step, readable by the user only. */
function writePage(host: Host, name: string, html: string): string {
  const folder = join(placesOf(realpathSync.native(host.home)).state, 'ui');
  createPrivateFolder(folder, host.platform, host.environment);
  if (rootState(host.platform, folder) !== 'folder')
    throw new CliRefusal('source_refused', 'The folder of the page is a link.');
  const file = join(folder, `${name}.html`);
  const draft = join(folder, `${name}.${randomUUID()}.tmp`);
  try {
    writeFileSync(draft, html, { flag: 'wx', mode: 0o600 });
    renameSync(draft, file);
  } finally {
    rmSync(draft, { force: true });
  }
  return file;
}

export async function ui(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, UI_OPTIONS);
  const project = await observedProject(host, options);
  const github = await githubOrigin(project.repository);
  const { view, journal } = await readJournalOf(project);
  // Settings named on the command line say nothing about what the project had earlier.
  const landings = options.value('--config-dir') === undefined ? (view?.deliveries ?? []) : [];
  const bases = landings.flatMap(({ merges }) => merges.flatMap((merge) => baseOf(merge) ?? []));
  const history = await configHistory(project.repository, bases);
  const page = writePage(
    host,
    project.folder,
    renderPage({
      format: 'temrax-ui/1',
      generatedAt: (host.now?.() ?? new Date()).toISOString(),
      project: { name: github ?? project.name, github },
      journal,
      cost: view === null ? null : costModel(view, history),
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
