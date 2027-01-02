// A landed change can tell everyone in its project what was checked. The computer that delivered it
// pushes one small record to the project's own Git server, and `temrax observe --fetch` of a
// colleague reads it there. The owner switches this on. It decides nothing: the change has landed.
import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { whileChanging } from '@temrax/core';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { sharesResults } from '@temrax/core/observation';
import { sharedAnswers, sharedState, type LandingProof, type SharedAnswer } from '@temrax/observer';
import {
  canonicalSharedResultText,
  type DeliveryProof,
  type SharedResult,
} from '@temrax/schema/governance';
import {
  addSharedResults,
  blobBytes,
  fileBlob,
  gitEnvironment,
  gitSettings,
  readSharedCopy,
  readSharedResults,
  sharedResultRef,
  untrustedConfigurationKeys,
  type GitRepository,
} from '@temrax/verify';
import { temraxCommand } from './cli-name.ts';
import { githubLine } from './collection.ts';
import {
  buildBatchSshCommand,
  classifyPushFailure,
  gitPushCommand,
  isAuthError,
  pushTransportArgs,
  pushTransportEnvironment,
  readUserSshCommand,
  withBareRoom,
  type GitPushResult,
  type PushOrigin,
} from './git-push.ts';
import type { Host } from './host.ts';
import { waitForNetwork, type NetworkWaitHost } from './network-wait.ts';

/** How Git reaches the project's server. Nobody is ever asked for a sign-in. */
export interface ServerLine {
  readonly remote: string;
  readonly env: NodeJS.ProcessEnv;
  args(room: string, command: readonly string[]): readonly string[];
}

/** With the sign-in of the GitHub CLI alone, as the collection fetches. */
export function githubServer(gh: string | undefined, name: string, githubHost: string): ServerLine {
  const { remote, args, env } = githubLine(gh, name, githubHost, [
    'push.followTags=false',
    'push.gpgSign=false',
    'push.recurseSubmodules=no',
    'push.pushOption=',
  ]);
  return { remote, env, args: (room, command) => [...args, '-C', room, ...command] };
}

/** With the sign-in that `deliver` pushes with. */
export function gitServer(
  host: Pick<Host, 'environment'>,
  git: string,
  origin: PushOrigin,
): ServerLine {
  const env = pushTransportEnvironment(host.environment, origin.protocol);
  return {
    remote: origin.url,
    env,
    args: (room, command) =>
      pushTransportArgs(
        room,
        origin.protocol,
        command,
        origin.protocol === 'ssh'
          ? buildBatchSshCommand(readUserSshCommand(git, room, env, host.environment))
          : undefined,
      ),
  };
}

/** Why a result stayed on this computer. */
export type SharedTrouble = 'sign_in' | 'refused' | 'no_answer' | 'unreadable' | 'local';

const CALL_TIMEOUT_MS = 35_000;
const ATTEMPTS = 3;
const ROOM_REF = 'refs/room/shared';

/** A server that says no was reached. Anything else Git reports is about the way there. */
function troubleOf({ stdout, stderr }: GitPushResult): SharedTrouble {
  const output = `${stdout}\n${stderr}`;
  if (/^!\t/mu.test(stdout) || /\berror: 403\b|\bdenied to\b/iu.test(output)) return 'refused';
  return isAuthError(output) ? 'sign_in' : 'no_answer';
}

/** The same report of the same landing. Another version of Temrax can repeat it. */
const report = (result: SharedResult) => canonicalSharedResultText({ ...result, temrax: '' });
/** Somebody else may have written something about a landing. That never stands in for the own report. */
function notYetIn(shared: readonly SharedResult[], own: readonly SharedResult[]): SharedResult[] {
  const there = new Set(shared.map(report));
  return own.filter((result) => !there.has(report(result)));
}

/** Git here copies the checked chain of the room, so a clone holds what the server had. */
async function keepCopy(repo: GitRepository, room: string, held: boolean): Promise<boolean> {
  const command = held
    ? [
        ...['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always'],
        ...['fetch', '--quiet', '--refmap=', '--no-tags', '--no-write-fetch-head'],
        ...['--no-recurse-submodules', '--no-auto-maintenance', '--upload-pack=git-upload-pack'],
        ...['--', room, `+${ROOM_REF}:${sharedResultRef}`],
      ]
    : ['update-ref', '--no-deref', '-d', sharedResultRef];
  const { exit } = await gitPushCommand(repo.git).run({
    args: [...gitSettings, ...command],
    cwd: repo.repository,
    env: { ...gitEnvironment(), GIT_ALLOW_PROTOCOL: 'file' },
    timeoutMs: CALL_TIMEOUT_MS,
  });
  return exit === 0;
}

/**
 * Brings this clone's copy of the shared results up to date and adds `own` to the server's. Somebody
 * else can share at the same moment: then the server's results are read again and `own` goes on top.
 * Never throws, since whatever happens here, the changes have landed. `null`: all of it is done.
 */
export async function exchangeSharedResults(
  host: Pick<Host, 'home' | 'gitPush'>,
  repo: GitRepository,
  server: ServerLine,
  own: readonly SharedResult[],
  objectFormat: 'sha1' | 'sha256',
): Promise<SharedTrouble | null> {
  const runner = host.gitPush?.(repo.git) ?? gitPushCommand(repo.git);
  try {
    // The project's tests may have written settings that start a program, as for every other fetch.
    if ((await untrustedConfigurationKeys(repo)).length > 0) return 'local';
    const copy = await readSharedCopy(repo);
    // Something else stands under this name here. It is not ours to replace.
    if (copy.tip === null && copy.unreadable) return 'local';
    const confirmedTip = copy.tip;
    return await withBareRoom(host, repo, objectFormat, async (room) => {
      const inRoom = { repository: room, git: repo.git };
      const call = (...command: string[]) =>
        whileChanging(() =>
          runner.run({
            args: server.args(room, command),
            cwd: room,
            env: server.env,
            timeoutMs: CALL_TIMEOUT_MS,
          }),
        );
      let trouble: SharedTrouble | null = null;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        // A name with a star may match nothing. An exact one that is missing would be an error.
        const fetched = await call(
          ...['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance'],
          ...['--no-recurse-submodules', '--', server.remote],
          `+${sharedResultRef}*:${ROOM_REF}*`,
        );
        if (fetched.exit !== 0) return troubleOf(fetched);
        const there = await readSharedResults(inRoom, { ref: ROOM_REF, confirmedTip });
        // Nothing goes on top of a chain that nobody can read.
        if (there.tip === null && there.unreadable) return 'unreadable';
        const missing = notYetIn(there.results, own);
        trouble = null;
        if (missing.length === 0) break;
        await addSharedResults(inRoom, ROOM_REF, missing);
        const pushed = await call(
          ...['push', '--porcelain', '--no-verify', '--no-follow-tags', '--no-recurse-submodules'],
          `--force-with-lease=${sharedResultRef}:${there.tip ?? ''}`,
          ...['--', server.remote, `${ROOM_REF}:${sharedResultRef}`],
        );
        if (pushed.exit === 0) break;
        trouble = troubleOf(pushed);
        if (classifyPushFailure(`${pushed.stdout}\n${pushed.stderr}`) !== 'stale_base') break;
      }
      if (trouble !== null) return trouble;
      const { tip } = await readSharedResults(inRoom, { ref: ROOM_REF, confirmedTip });
      return (await keepCopy(repo, room, tip !== null)) ? null : 'local';
    });
  } catch {
    return 'local';
  }
}

let version: string | undefined;
function ownVersion(): string {
  version ??= (
    JSON.parse(readFileSync(findPackageJSON(import.meta.url)!, 'utf8')) as {
      version: string;
    }
  ).version;
  return version;
}

/** What others may know of a landing, out of this computer's own proof for it. */
export function sharedResultOf(landed: string, proof: DeliveryProof): SharedResult {
  const { subject, verify, review, criteria, none, unreadable } = proof;
  const count = (holds: (item: DeliveryProof['criteria'][number]) => boolean) =>
    criteria.filter(holds).length;
  return {
    schemaVersion: 1,
    kind: 'shared-result',
    landed,
    ...subject,
    verify,
    request: review === null ? null : review.request,
    criteria: {
      test: count((item) => item.by === 'test'),
      check: count((item) => item.by === 'check'),
      file: count((item) => item.by === 'file'),
      open: count((item) => item.state === 'open'),
      dropped: count((item) => item.state === 'dropped'),
      changed: count((item) => item.changed !== null),
      unreadable,
      none: none !== null,
    },
    temrax: ownVersion(),
  };
}

/** Whether a landing was made under the switch: what main said before it counts, as for every rule. */
export async function sharedFrom(repo: GitRepository, base: string): Promise<boolean> {
  const file = await fileBlob(repo, base, 'temrax.config.json');
  if (file === null) return false;
  try {
    return sharesResults(
      resolveConfig({ project: (await blobBytes(repo, file)).toString('utf8') }),
    );
  } catch (error) {
    if (error instanceof ConfigRefusal) return false;
    throw error;
  }
}

const plural = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

function measured({ criteria, request }: SharedResult): string {
  const { test, check, file, open, dropped, changed } = criteria;
  const proven = test + check + file;
  const by = [
    ...(test
      ? [`${test === proven ? '' : `${test} `}checked by ${test === 1 ? 'a test' : 'tests'}`]
      : []),
    ...(check ? [`${check === proven ? '' : `${check} `}checked by a command`] : []),
    ...(file ? [`${file === proven ? '' : `${file} `}checked by lines in files`] : []),
  ].join(', ');
  const review = request === null ? '' : ', reviewed by a second model';
  const notes = [
    ...(dropped ? [`${dropped} dropped`] : []),
    ...(changed ? [plural(changed, 'expected value changed', 'expected values changed')] : []),
  ].map((note) => `; ${note}`);
  const all = plural(proven + open, 'criterion', 'criteria');
  return `${proven} of ${all}${by ? `, ${by}` : ''}${review}${notes.join('')}`;
}

/**
 * What a colleague reads about the newest change. This is the only place that says Verified of a
 * shared result, and the sentence names who said it.
 */
export function sharedSentence(
  answer: SharedAnswer<SharedResult>,
  branch: string,
  unreadable: boolean,
): string {
  const change = `${answer.commit.slice(0, 7)}, the newest change on ${branch}`;
  if (answer.state === 'none')
    return (
      (unreadable
        ? `No shared result for ${change}, and some shared results could not be read.`
        : `No shared result for ${change}.`) + ' That does not say whether it was checked.'
    );
  const { result } = answer;
  if (sharedState(result) === 'verified')
    return `${change}, was reported as Verified by the computer that delivered it: ${measured(result)}. It was not checked again here.`;
  const why = result.criteria.none
    ? 'it names no criterion'
    : measured(result) + (result.request === false ? '; the review did not see the request' : '');
  return `${change}: checks passed, proof open, as reported by the computer that delivered it: ${why}.`;
}

const TROUBLE: Readonly<Record<SharedTrouble, string>> = {
  sign_in: 'Git could not sign in without asking.',
  refused: 'The server did not accept it.',
  no_answer: 'The server did not answer.',
  unreadable: 'The shared results on the server could not be read.',
  local: 'Temrax could not prepare it on this computer.',
};

/** For the one who delivered. The landing stands, so nothing here is a failure of it. */
export function notSharedYet(count: number, trouble: SharedTrouble): string {
  const what =
    count === 1
      ? 'The change has landed. Its result is not shared yet'
      : `${count} changes have landed. Their results are not shared yet`;
  return `${what}: ${TROUBLE[trouble]} To share ${count === 1 ? 'it' : 'them'}, run "${temraxCommand('observe')} --fetch".`;
}

const waitSeconds = (2 * CALL_TIMEOUT_MS) / 1_000;
const formatOf = (commit: string) => (commit.length === 64 ? 'sha256' : 'sha1');

/** `deliver` shares right after its own confirmed push, where no collection follows it. */
export function shareLanding(
  host: Pick<Host, 'home' | 'environment' | 'gitPush'> & NetworkWaitHost,
  repo: GitRepository,
  origin: PushOrigin,
  landed: string,
  proof: DeliveryProof,
): Promise<SharedTrouble | null> {
  const own = [sharedResultOf(landed, proof)];
  return waitForNetwork(host, origin.host, waitSeconds, () =>
    exchangeSharedResults(host, repo, gitServer(host, repo.git, origin), own, formatOf(landed)),
  );
}

/** What `observe` knows about a project whose owner shares results. */
export interface SharedProject {
  readonly repo: GitRepository;
  /** The main line, oldest first, and the ref it was read from. */
  readonly line: readonly { readonly commit: string; readonly tree: string }[];
  readonly main: string;
  /** This computer's own proofs by landed commit. */
  readonly proofs: ReadonlyMap<string, LandingProof<DeliveryProof>>;
  /** `null`: this call asks no server. */
  readonly server: { readonly line: ServerLine; readonly host: string } | null;
}

/** How many of the newest changes an answer names, and how many a computer looks at to share. */
const NEWEST = 50;

/** The newest landings that this computer can speak for and the switch covers. */
async function ownLandings(
  { repo, line, proofs }: SharedProject,
  copy: readonly SharedResult[],
): Promise<SharedResult[]> {
  const proven = line.flatMap(({ commit }) => {
    const record = proofs.get(commit)?.record;
    return record ? [{ base: record.subject.base, result: sharedResultOf(commit, record) }] : [];
  });
  const newest = proven.slice(-NEWEST);
  // What was shared before was under the switch. Its base needs no second look.
  const isNew = new Set(
    notYetIn(
      copy,
      newest.map(({ result }) => result),
    ),
  );
  const own: SharedResult[] = [];
  for (const { base, result } of newest)
    if (!isNew.has(result) || (await sharedFrom(repo, base))) own.push(result);
  return own;
}

/** Shares this computer's landings when a server is asked, and answers what others reported. */
export async function sharedAnswer(
  host: Pick<Host, 'home' | 'gitPush'> & NetworkWaitHost,
  project: SharedProject,
) {
  const { repo, line, main, proofs, server } = project;
  const newest = line.at(-1)?.commit;
  if (newest === undefined) return null;
  let waiting = 0;
  let trouble: SharedTrouble | null = null;
  if (server !== null) {
    const copy = (await readSharedCopy(repo)).results;
    const own = await ownLandings(project, copy);
    trouble = await waitForNetwork(host, server.host, waitSeconds, () =>
      exchangeSharedResults(host, repo, server.line, own, formatOf(newest)),
    );
    if (trouble !== null) waiting = notYetIn(copy, own).length;
  }
  const { results, unreadable } = await readSharedCopy(repo);
  const answers = sharedAnswers(line, results, NEWEST);
  const known = answers.filter((answer) => answer.state !== 'none');
  // The computer that delivered the newest change has its own proof and needs nobody's report.
  const told = proofs.get(newest)?.record ? null : answers[0]!;
  const branch = main.replace(/^refs\/(?:remotes\/origin|heads)\//u, '');
  const sentences = [
    ...(told ? [sharedSentence(told, branch, unreadable)] : []),
    ...(waiting && trouble ? [notSharedYet(waiting, trouble)] : []),
  ];
  return {
    answer: {
      newest: answers[0]!,
      changes: Object.fromEntries(known.map(({ commit, state }) => [commit, state])),
      ...(unreadable ? { unreadable } : {}),
      ...(waiting && trouble ? { waiting, trouble } : {}),
    },
    sentence: sentences.length ? sentences.join('\n') : null,
  };
}
