// One foreground UI, one IPv4 loopback listener. The public shell is independent of the project.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { openingOf, type PageData } from './page.ts';

const ADDRESS = '127.0.0.1';
const START_MS = 30_000;
const RELOAD_MS = 15_000;
const ABSENT_MS = 90_000;
const INPUT_CHECK_MS = 60_000;
const MAX_REQUEST = 512;
const MAX_ACTION_REQUEST = 32_768;
const MAX_KEY_REQUEST = 8_192;
const randomRight = () => randomBytes(32).toString('base64url');

export interface Shell {
  readonly html: string;
  readonly policy: string;
}

export interface LiveActionOutcome {
  readonly status: 200 | 400 | 403 | 409 | 422;
  readonly body: Record<string, unknown>;
  /** Fresh agents slice merged onto the live snapshot after the action settles (never rolls back cost/overview). */
  readonly nextAgents?: PageData['agents'];
}

export interface KeySyncUpdate {
  readonly agents: PageData['agents'];
  readonly markSeen: () => void;
}

export interface LiveActions {
  readonly checkInputs?: () => void;
  readonly saveAgents?: (payload: unknown) => Promise<LiveActionOutcome>;
  readonly refreshModels?: (payload: unknown) => Promise<LiveActionOutcome>;
  readonly applyKey?: (payload: unknown) => Promise<LiveActionOutcome>;
  /**
   * Stat-only check for external `~/.temrax/keys.env` changes while the project is quiet.
   * Returns `null` synchronously when metadata is unchanged, or a fresh agents slice plus a
   * `markSeen()` callback invoked only after the new generation is actually published.
   */
  readonly syncKeyStatus?: () => Promise<KeySyncUpdate | null> | null;
}

export interface LivePage {
  readonly address: string;
  readonly consumed: AbortSignal;
  readonly claimed: Promise<boolean>;
  readonly closed: Promise<void>;
  isConnected?(): boolean;
  agentsEpoch?(): number;
  publish(data: PageData, encoded?: Buffer, startedAgentsEpoch?: number): boolean | void;
  refreshing(): void;
  stale(problem?: string): void;
  readerStopped(reason: string): void;
  stop(): Promise<void>;
}

function matches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || Buffer.byteLength(given) !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function header(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function refuse(response: ServerResponse): void {
  response.writeHead(403, { 'Content-Length': 0, Connection: 'close' }).end();
}

/** The live page sends one small JSON object, never a form, stream, path or command. */
async function bodyOf(
  request: IncomingMessage,
  maxBytes = MAX_REQUEST,
): Promise<Record<string, unknown> | null> {
  const length = Number(header(request, 'content-length'));
  if (!Number.isInteger(length) || length < 2 || length > maxBytes) return null;
  const pieces: Buffer[] = [];
  let size = 0;
  for await (const piece of request) {
    size += piece.length;
    if (size > length) return null;
    pieces.push(piece);
  }
  if (size !== length) return null;
  const parsed: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces)),
  );
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

interface Publication {
  readonly generation: number;
  readonly data: PageData;
  readonly overview: Omit<PageData, 'cost'> & {
    readonly cost: null;
    readonly outcomeCount?: number;
  };
  readonly full: Buffer;
  /** True when `full` holds the full observation JSON while `data` holds only the compact overview. */
  readonly encodedFull: boolean;
}

/** Only a complete publication advances the generation. A failed read leaves the old one intact. */
function publication(data: PageData, generation: number, encoded?: Buffer): Publication {
  return {
    generation,
    data,
    overview: data.cost ? openingOf(data) : { ...data, cost: null },
    full: encoded ?? Buffer.from(JSON.stringify(data)),
    encodedFull: encoded !== undefined,
  };
}

// Some systems assign ephemeral ports inside the Fetch Standard's port blocking table.
// https://fetch.spec.whatwg.org/#port-blocking
const BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

async function listenForBrowser(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt++) {
    server.listen({ host: ADDRESS, port: 0, exclusive: true });
    await once(server, 'listening');
    const bound = server.address();
    if (!bound || typeof bound === 'string' || bound.address !== ADDRESS) {
      server.close();
      break;
    }
    if (bound.port >= 1024 && !BLOCKED_PORTS.has(bound.port)) return bound.port;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  throw new Error('No local UI address');
}

export async function startLivePage(
  shell: Shell,
  clock = () => performance.now(),
  actions?: LiveActions,
): Promise<LivePage> {
  const server = createServer({
    maxHeaderSize: 8192,
    headersTimeout: 5_000,
    requestTimeout: 5_000,
    keepAliveTimeout: 5_000,
    connectionsCheckingInterval: 1_000,
  });
  server.maxConnections = 16;
  const host = ADDRESS + ':' + (await listenForBrowser(server));
  const origin = 'http://' + host;
  const code = randomRight();
  const right = randomRight();
  const openingFile = new AbortController();
  const claimed = Promise.withResolvers<boolean>();
  const closed = Promise.withResolvers<void>();
  let current: Publication | undefined;
  let stale = false;
  let problem: string | undefined;
  let refreshing = true;
  let terminalProblem: string | undefined;
  let exchanged = false;
  let connected = false;
  let nextLook: number | undefined;
  let stopping = false;
  let actionQueue: Promise<void> = Promise.resolve();
  let actionInFlight = 0;
  let agentsEpoch = 0;
  let keySync: Promise<void> | null = null;
  let lastTick = clock();
  let deadline = lastTick + START_MS;

  function currentData(): PageData | undefined {
    if (!current) return undefined;
    return current.encodedFull
      ? (JSON.parse(current.full.toString('utf8')) as PageData)
      : current.data;
  }

  function publish(data: PageData, encoded?: Buffer, startedAgentsEpoch?: number): boolean {
    if (stopping) return false;
    const base = currentData();
    const preserveAgents =
      base?.agents !== undefined &&
      startedAgentsEpoch !== undefined &&
      (startedAgentsEpoch < agentsEpoch || actionInFlight > 0);
    if (preserveAgents) {
      const incoming: PageData = encoded
        ? (JSON.parse(encoded.toString('utf8')) as PageData)
        : data;
      current = publication({ ...incoming, agents: base.agents }, current!.generation + 1);
    } else {
      current = publication(data, (current?.generation ?? 0) + 1, encoded);
    }
    stale = false;
    problem = undefined;
    refreshing = false;
    return preserveAgents;
  }

  function publishAgentsUpdate(data: PageData): number {
    if (stopping) return current?.generation ?? 0;
    agentsEpoch += 1;
    current = publication(data, (current?.generation ?? 0) + 1);
    return current.generation;
  }

  function serializeAction<T>(work: () => Promise<T>): Promise<T> {
    const execute = async () => {
      actionInFlight += 1;
      try {
        return await work();
      } finally {
        actionInFlight -= 1;
      }
    };
    const run = actionQueue.then(execute, execute);
    actionQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function stop(): Promise<void> {
    if (!stopping) {
      stopping = true;
      clearInterval(timer);
      openingFile.abort();
      claimed.resolve(false);
      current = undefined;
      server.close(() => closed.resolve());
      server.closeAllConnections();
    }
    return closed.promise;
  }

  function contactTime() {
    const now = clock();
    // A suspended computer cannot send a heartbeat. Allow the tab to resume once timers run again.
    if (connected && now - lastTick > START_MS) deadline = now + ABSENT_MS;
    lastTick = now;
    return now;
  }
  const timer = setInterval(() => {
    const now = contactTime();
    if (now >= deadline) void stop();
    else if (nextLook !== undefined && now >= nextLook) {
      nextLook = now + INPUT_CHECK_MS;
      actions?.checkInputs?.();
    }
  }, 1_000);
  server.on('error', () => void stop());
  server.on('checkContinue', (_request, response) => refuse(response));
  server.on('checkExpectation', (_request, response) => refuse(response));
  server.on('clientError', (_error, socket) => socket.destroy());

  async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    // With no-referrer, Firefox and WebKit send a null Origin even for a same-origin POST.
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', shell.policy);
    if (stopping || header(request, 'host') !== host) return refuse(response);
    const route = request.url;
    if (request.method === 'GET' && route === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(shell.html);
      return;
    }
    if (
      request.method !== 'POST' ||
      header(request, 'origin') !== origin ||
      header(request, 'content-type') !== 'application/json'
    )
      return refuse(response);
    const opening = route === '/open';
    if (!opening && (!exchanged || !matches(header(request, 'authorization'), 'Bearer ' + right)))
      return refuse(response);
    const isAgentsAction = route === '/action/agents' && Boolean(actions?.saveAgents);
    const isModelsRefreshAction =
      route === '/action/models-refresh' && Boolean(actions?.refreshModels);
    const isKeyAction = route === '/action/keys' && Boolean(actions?.applyKey);
    const maxBody = isAgentsAction
      ? MAX_ACTION_REQUEST
      : isKeyAction
        ? MAX_KEY_REQUEST
        : MAX_REQUEST;
    const body = await bodyOf(request, maxBody);
    const now = contactTime();
    if (!body || stopping || now >= deadline) return refuse(response);
    const fields = Object.keys(body);
    const json = (value: object, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    };
    if (opening) {
      if (exchanged || fields.length !== 1 || !matches(body.code, code)) return refuse(response);
      exchanged = true;
      openingFile.abort();
      json({ right });
    } else if (route === '/close' && connected && !fields.length) {
      nextLook = undefined;
      deadline = now + RELOAD_MS;
      json({});
    } else if (route === '/state' && fields.length === 1 && Number.isSafeInteger(body.since)) {
      // A tab unable to save the right cannot resume. Require its first authenticated read.
      nextLook ??= connected ? now : now + INPUT_CHECK_MS;
      connected = true;
      claimed.resolve(true);
      if (terminalProblem) {
        response.once('finish', () => void stop());
        json({ stopped: terminalProblem });
        return;
      }
      deadline = now + ABSENT_MS;
      if (current && actionInFlight === 0 && actions?.syncKeyStatus) {
        const pendingSync =
          keySync ??
          (() => {
            const startGeneration = current.generation;
            const refresh = actions.syncKeyStatus!();
            if (!refresh) return null;
            const task = refresh
              .then((update) => {
                const nextAgents = update?.agents;
                if (stopping || !current || actionInFlight > 0 || !nextAgents) return;
                const baseData: PageData = current.encodedFull
                  ? (JSON.parse(current.full.toString('utf8')) as PageData)
                  : current.data;
                if (current.generation !== startGeneration) {
                  if (!baseData.agents) return;
                  const { verifiedKeys: _dropped, ...restAgents } = baseData.agents;
                  publishAgentsUpdate({
                    ...baseData,
                    agents: {
                      ...restAgents,
                      keySources: nextAgents.keySources,
                      keyUsers: nextAgents.keyUsers,
                      ...(nextAgents.verifiedKeys ? { verifiedKeys: nextAgents.verifiedKeys } : {}),
                    },
                  });
                  update.markSeen();
                  return;
                }
                publishAgentsUpdate({ ...baseData, agents: nextAgents });
                update.markSeen();
              })
              .catch(() => undefined)
              .finally(() => {
                if (keySync === task) keySync = null;
              });
            keySync = task;
            return task;
          })();
        if (pendingSync) await pendingSync;
      }
      const generation = current?.generation ?? 0;
      json({
        generation,
        stale,
        problem,
        refreshing,
        overview: body.since === generation ? undefined : current?.overview,
      });
    } else if (
      route === '/snapshot' &&
      connected &&
      fields.length === 1 &&
      current &&
      Number.isSafeInteger(body.generation)
    ) {
      if (body.generation !== current.generation) {
        response.writeHead(409).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(current.full);
    } else if (
      (isAgentsAction || isModelsRefreshAction || isKeyAction) &&
      connected &&
      fields.length === 2 &&
      Number.isSafeInteger(body.generation) &&
      Object.hasOwn(body, 'payload')
    ) {
      const requestedGeneration = body.generation as number;
      const payload = body.payload;
      const handler = isAgentsAction
        ? actions!.saveAgents!
        : isModelsRefreshAction
          ? actions!.refreshModels!
          : actions!.applyKey!;
      deadline = now + ABSENT_MS;
      await serializeAction(async () => {
        if (stopping || !current) return refuse(response);
        if (requestedGeneration !== current.generation) {
          json(
            {
              ok: false,
              code: 'stale_generation',
              message: 'The page updated. Review the current settings and try again.',
            },
            409,
          );
          return;
        }
        let outcome: LiveActionOutcome;
        try {
          outcome = await handler(payload);
        } catch {
          deadline = Math.max(deadline, contactTime() + ABSENT_MS);
          if (stopping || !current) return refuse(response);
          json(
            {
              ok: false,
              code: 'unavailable',
              message: 'The local service could not complete this action. Try again.',
              generation: current.generation,
            },
            500,
          );
          return;
        }
        deadline = Math.max(deadline, contactTime() + ABSENT_MS);
        if (stopping || !current) return refuse(response);
        const baseData = currentData();
        if (!baseData) return refuse(response);
        const nextGeneration =
          outcome.nextAgents !== undefined
            ? publishAgentsUpdate({ ...baseData, agents: outcome.nextAgents })
            : current.generation;
        json({ ...outcome.body, generation: nextGeneration }, outcome.status);
      });
    } else {
      refuse(response);
    }
  }
  server.on('request', (request, response) => {
    void respond(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else refuse(response);
    });
  });
  return {
    address: origin + '/#open=' + code,
    consumed: openingFile.signal,
    claimed: claimed.promise,
    closed: closed.promise,
    isConnected: () => !stopping && nextLook !== undefined,
    agentsEpoch() {
      return agentsEpoch;
    },
    publish(data, encoded, startedAgentsEpoch) {
      return publish(data, encoded, startedAgentsEpoch);
    },
    refreshing() {
      refreshing = true;
    },
    stale(reason) {
      stale = true;
      problem = reason;
      refreshing = false;
    },
    readerStopped(reason) {
      terminalProblem = reason;
      // Give the authenticated tab one poll to learn the cause, even without a first snapshot.
      deadline = Math.min(deadline, clock() + RELOAD_MS);
    },
    stop,
  };
}
