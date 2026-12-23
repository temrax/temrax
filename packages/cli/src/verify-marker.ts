// The operations of `temrax verify` around a green record and the marker store: the recheck
// (REQ-VERIFY-009), the start and end of an aggregate run's window (REQ-VERIFY-014, REQ-VERIFY-015
// single-user part), the marker's status and the operator's release. Every decision is
// `@temrax/verify`'s; this module reads the command line exactly and composes the trusted parts.
// None of these operations opens a slot or starts a step: only the aggregate run itself, in
// `verify.ts`, executes, between `startWindow` and `finishWindow`.
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { identityProbe } from '@temrax/supervisor/host';
import {
  aggregateStatus,
  approvalStoreOrigin,
  commonDirectory,
  finishAggregate,
  gitMarkerStore,
  isWorkingTreeClean,
  localAggregateRefusal,
  localEvidenceStore,
  readMarker,
  recheck,
  releaseAggregate,
  resolveCommit,
  startAggregate,
  treeOf,
  VerifyRefusal,
  type AggregateEnd,
  type AggregateToken,
  type Assignment,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import type { Host } from './host.ts';
import { requiredValue } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { ownCheckout } from './checkout-owner.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { stackAdapterProgram } from './stacks.ts';
import {
  checkedBase,
  installedAdapter,
  PlanStopped,
  readBase,
  stepEnvironment,
  verifyPlaces,
  type PlannedChange,
  type VerifyPlaces,
} from './verify-plan.ts';

const LOCATION: OptionSpec = { '--repository': 'value', '--base': 'value', '--git': 'value' };

/** The operations of this module and the options each takes. */
export const MARKER_OPERATIONS: Readonly<Record<MarkerOperation, OptionSpec>> = {
  // Whether the green record `--green` applies to the checkout's HEAD merged onto `--base`.
  recheck: { ...LOCATION, '--green': 'value' },
  // The marker, the merges since it up to HEAD and the recommendation; rules from `--base`.
  'aggregate-status': { ...LOCATION },
  // The operator frees the running marker of the aggregate run `--run`; rules from `--base`.
  'aggregate-release': { ...LOCATION, '--run': 'value' },
};
export type MarkerOperation = 'recheck' | 'aggregate-status' | 'aggregate-release';

export const isMarkerOperation = (name: string): name is MarkerOperation =>
  Object.hasOwn(MARKER_OPERATIONS, name);

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const RUN = /^[0-9a-f]{32}$/u;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A pseudonym of this host: reuse refuses results of another host, a marker names its runner. */
export const hostPseudonym = () => sha256(`temrax-verify-host\n${hostname()}`);

const storePlace = async (candidate: GitRepository, approvalRef: string) =>
  `${realpathSync.native(await commonDirectory(candidate))}\n${approvalRef}`;

/**
 * The journal folder of one approval store: the repository's common Git directory, the base's
 * approval ref and the first commit of that store. Green runs of another repository are no basis here
 * and are never read as one. A clone made anew at the same place starts a store of its own, so the
 * runs of the old one, whose plans it does not have, are not its runs. The answer changes once, when
 * the first plan is stored: ask after that. A clone that holds only the last part of the store cannot
 * say which one it is. Runs that it wrote under another name would hide a failure later, so it stops.
 */
export async function journalFolder(
  candidate: GitRepository,
  approvalRef: string,
  places: VerifyPlaces,
): Promise<string> {
  const origin = await approvalStoreOrigin({ ...candidate, ref: approvalRef }).catch(
    (error: unknown) => {
      if (!(error instanceof VerifyRefusal) || error.code !== 'approval_store_broken') throw error;
      throw new CliRefusal(
        'verify_refused',
        `Temrax cannot read the first plan in ${approvalRef}. A shallow clone may lack it: run "git fetch --unshallow origin ${approvalRef}" and start again.`,
      );
    },
  );
  const store = await storePlace(candidate, approvalRef);
  return join(places.journal, sha256(`${store}\n${origin ?? ''}`).slice(0, 32));
}

/** The folder of the failures known on the base. A digest names its list, whoever wrote it here. */
export const knownFailingFolder = async (
  candidate: GitRepository,
  approvalRef: string,
  places: VerifyPlaces,
) =>
  join(places.root, 'known-failing', sha256(await storePlace(candidate, approvalRef)).slice(0, 32));

const markerStore = (candidate: GitRepository, configuration: BaseConfiguration) =>
  gitMarkerStore({ ...candidate, ref: configuration.settings.git.markerRef });

/** Why the window of an aggregate run did not start, beside the reasons `startAggregate` gives. */
export type WindowStart =
  | Awaited<ReturnType<typeof startAggregate>>
  | {
      readonly outcome: 'refused';
      readonly reason: 'holder_unavailable' | 'marker_exhausted' | VerifyRefusal['code'];
    };

/**
 * Starts the window of an aggregate run of `planned` (HEAD against the assignment's start) through
 * the base's marker store: refused without the owner's assignment of exactly that window, while a
 * run is marked running, when the marker store cannot be read, or when the marker could not record
 * the run's end (its revision leaves no room for the start and the finish).
 */
export async function startWindow(input: {
  readonly planned: PlannedChange;
  readonly assignment: Assignment;
  readonly run: string;
}): Promise<WindowStart> {
  const { planned } = input;
  const refusal = localAggregateRefusal(planned.configuration.config);
  if (refusal) return refusal;
  let holder;
  try {
    // The holder is this process as the supervisor identifies it.
    const { pid, created } = identityProbe().current();
    holder = { pid, created };
  } catch {
    return { outcome: 'refused', reason: 'holder_unavailable' };
  }
  const markers = markerStore(planned.candidate, planned.configuration);
  try {
    // A start writes one revision and its finish one more; a marker whose revision leaves no room
    // for both could not be freed after the start, so nothing starts.
    const stored = await readMarker(markers);
    if (stored.marker !== null && stored.marker.revision > Number.MAX_SAFE_INTEGER - 2)
      return { outcome: 'refused', reason: 'marker_exhausted' };
    return await startAggregate({
      repository: planned.candidate,
      markers,
      candidate: planned.head,
      assignment: input.assignment,
      run: input.run,
      holder,
      host: hostPseudonym(),
    });
  } catch (error) {
    if (error instanceof VerifyRefusal) return { outcome: 'refused', reason: error.code };
    throw error;
  }
}

/** How the window of an aggregate run ended, or why the marker store could not be read. */
export type WindowEnd =
  AggregateEnd | { readonly outcome: 'refused'; readonly reason: VerifyRefusal['code'] };

/**
 * Ends the window `token` of `planned`'s aggregate run with its green record `green` (`null` when it
 * did not pass): `finishAggregate` moves the marker only for a checked green record of this run bound
 * to the window, whose approval runs every group and whose plan holds the breadth of the whole tree.
 */
export async function finishWindow(
  planned: PlannedChange,
  places: VerifyPlaces,
  journal: string,
  token: AggregateToken,
  green: string | null,
): Promise<WindowEnd> {
  try {
    return await finishAggregate({
      markers: markerStore(planned.candidate, planned.configuration),
      store: localEvidenceStore(places.evidence),
      approvals: { ...planned.candidate, ref: planned.configuration.settings.git.approvalRef },
      journal,
      repository: planned.candidate,
      adapter: planned.adapter,
      token,
      green,
    });
  } catch (error) {
    if (error instanceof VerifyRefusal) return { outcome: 'refused', reason: error.code };
    throw error;
  }
}

function matching(options: ParsedOptions, name: string, pattern: RegExp, what: string): string {
  const value = requiredValue(options, name);
  if (!pattern.test(value)) throw new CliRefusal('invalid_option', `option ${name} takes ${what}`);
  return value;
}

/** Runs one marker operation; every refusal of the command line comes before anything is read. */
export async function verifyMarker(
  host: Host,
  operation: MarkerOperation,
  options: ParsedOptions,
): Promise<ExitCode> {
  const repository = hostPath(host, requiredValue(options, '--repository'), '--repository');
  const base = matching(options, '--base', OBJECT_ID, 'a full object ID');
  const green =
    operation === 'recheck' ? matching(options, '--green', DIGEST, 'a green record digest') : null;
  const run =
    operation === 'aggregate-release'
      ? matching(options, '--run', RUN, 'a run of 32 hexadecimal digits')
      : null;
  const git = gitExecutable(host, options);
  const environment = stepEnvironment(host.platform, host.environment);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  const candidate = { repository, git };
  const head = { command: 'verify', operation };
  const answer = (exit: ExitCode, fields: Record<string, unknown>) => {
    host.write(JSON.stringify({ ...head, exit, ...fields }));
    return exit;
  };
  const stateRoot = placesOf(host.home).state;
  const places = verifyPlaces(stateRoot);
  createPrivateFolder(stateRoot, host.platform, host.environment);
  for (const folder of [places.root, places.evidence, places.journal])
    mkdirSync(folder, { recursive: true });

  let configuration: BaseConfiguration;
  let checkout: string | null;
  try {
    configuration =
      operation === 'recheck'
        ? await checkedBase(candidate, base)
        : await readBase(candidate, base);
    checkout = await resolveCommit(candidate, 'HEAD');
  } catch (error) {
    if (error instanceof PlanStopped)
      return answer(EXIT.domainBlocked, {
        outcome: 'blocked',
        stage: 'base',
        reason: error.stop,
        detail: error.detail,
      });
    if (error instanceof VerifyRefusal)
      throw new CliRefusal('verify_refused', `verification refused: ${error.code}`);
    throw error;
  }
  if (checkout === null)
    return answer(EXIT.domainBlocked, {
      outcome: 'blocked',
      stage: 'base',
      reason: 'head_unresolved',
    });

  try {
    if (operation === 'recheck') {
      // The adapter answers for the checkout's files: they must be exactly HEAD's tree.
      if (!(await isWorkingTreeClean(candidate, checkout)))
        return answer(EXIT.domainBlocked, { outcome: 'stale', reason: 'dirty_tree', detail: [] });
      const tree = await treeOf(candidate, checkout);
      const commit = checkout;
      const approvalRef = configuration.settings.git.approvalRef;
      const checked = await ownCheckout(host, repository, async (owned) =>
        recheck({
          repository: candidate,
          store: { ...candidate, ref: approvalRef },
          evidence: localEvidenceStore(places.evidence),
          journal: await journalFolder(candidate, approvalRef, places),
          green: green!,
          candidate: commit,
          base,
          adapter: installedAdapter(host, candidate, configuration, tree, {
            profile: { environment },
            places: owned,
          }),
          checkers: [{ role: 'adapter', location: stackAdapterProgram() }],
        }),
      );
      return checked.outcome === 'holds'
        ? answer(EXIT.passed, {
            outcome: 'holds',
            green,
            candidate: checkout,
            base,
            head: checked.green.binding.head,
            moved: checked.moved,
          })
        : answer(EXIT.domainBlocked, {
            outcome: 'stale',
            reason: checked.reason,
            detail: checked.detail,
          });
    }
    const markers = markerStore(candidate, configuration);
    if (operation === 'aggregate-status') {
      const status = await aggregateStatus({
        repository: candidate,
        markers,
        candidate: checkout,
        recommendAfter: configuration.settings.collection.recommendAfter,
      });
      return answer(EXIT.passed, {
        outcome: 'status',
        candidate: checkout,
        revision: status.marker?.revision ?? null,
        since: status.since,
        merges: status.merges,
        recommended: status.recommended,
        running:
          status.running === null
            ? null
            : {
                run: status.running.run,
                candidate: status.running.candidate,
                since: status.running.since,
              },
      });
    }
    const released = await releaseAggregate({ markers, run: run! });
    return answer(released === 'released' ? EXIT.passed : EXIT.domainBlocked, {
      outcome: released,
      run,
    });
  } catch (error) {
    if (error instanceof VerifyRefusal)
      return answer(EXIT.domainBlocked, {
        outcome: 'blocked',
        stage: operation === 'recheck' ? 'recheck' : 'marker',
        reason: error.code,
      });
    throw error;
  }
}
