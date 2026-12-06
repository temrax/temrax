// The `postgres-docker` resource provider (REQ-SLOTS-002): one shared PostgreSQL container per
// configured resource, created once and never recreated or removed; one template database built
// once under a builder lock; one database per lease cloned from it. Docker runs through its
// command-line client with argument vectors built in `docker.ts`, every call through the supervised
// execution the entry layer supplies; PostgreSQL through its own `psql` and `pg_isready` inside the
// container. Answers from either are read exactly; anything unknown is never success.
import { randomBytes } from 'node:crypto';
import type {
  EndOutcome,
  LeaseHolder,
  LeaseOutcome,
  LeaseRequest,
  PostgresDockerResource,
  ResourceAdapter,
  ResourceConfig,
  ResourceReason,
  ResourceStatus,
} from '@temrax/core/execution';
import {
  containerAnswers,
  dockerArgs,
  dockerEnvironment,
  fitOf,
  readVersion,
  type ContainerAnswers,
  type ContainerFit,
  type InspectedContainer,
} from './docker.ts';
import {
  applicationName,
  endScript,
  leaseDatabase,
  leaseRole,
  leaseScript,
  probeScript,
  readAnswer,
  scramVerifier,
  statusScript,
  type EndOperation,
  type PostgresAnswer,
} from './postgres.ts';
import { Lanes, type ToolAnswer, type ToolExecution } from './tool.ts';

export type { ToolCommand, ToolExecution, ToolResult } from './tool.ts';
export { dockerApiVersion } from './docker.ts';
export { builderLock, templateName } from './postgres.ts';

export interface PostgresDockerOptions {
  /** Absolute path of the Docker command-line client. */
  readonly docker: string;
  /** Absolute working folder of every call. */
  readonly cwd: string;
  /** The caller's environment; only the names a Docker client needs are passed on. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /**
   * A supervised execution per lane. Lanes are `holder-<acquisition>`, `cancel-<acquisition>`,
   * `reap-<acquisition>` and `status`; the adapter runs one call per lane at a time.
   */
  readonly execution: (lane: string) => ToolExecution;
  /** Epoch milliseconds; default `Date.now`. */
  readonly clock?: () => number;
  /** Pause between readiness checks in milliseconds; default 500. */
  readonly pollMs?: number;
  /** Longest wait of `release`, `cancel`, `reap` and `status` in milliseconds; default 120000. */
  readonly endWaitMs?: number;
}

/** A refusal or unconfirmed end inside one operation; never leaves the adapter. */
class Stop {
  readonly reason: ResourceReason;
  constructor(reason: ResourceReason) {
    this.reason = reason;
  }
}
interface Container {
  readonly id: string;
}
interface Call {
  readonly lane: string;
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
}

export function postgresDockerAdapter(options: PostgresDockerOptions): ResourceAdapter {
  const clock = options.clock ?? Date.now;
  const pollMs = options.pollMs ?? 500;
  /** Polls for a container another caller is starting, at most this many times. */
  const startWaits = 20;
  const endWaitMs = options.endWaitMs ?? 120000;
  const lanes = new Lanes(options.execution);
  const baseEnv = dockerEnvironment(options.environment);
  // `lease` and `release` of one holder run one after the other as whole operations, so a
  // second lease of the holder probes only after the first has finished (`cancel` and `reap` are
  // not queued behind them: they end work in progress).
  const operations = new Map<string, Promise<unknown>>();
  function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = operations.get(key) ?? Promise.resolve();
    const current = previous.then(work, work);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    operations.set(key, tail);
    void tail.then(() => {
      if (operations.get(key) === tail) operations.delete(key);
    });
    return current;
  }

  async function docker(
    call: Call,
    args: readonly string[],
    input = '',
    extra: Readonly<Record<string, string>> = {},
    sensitive: readonly string[] = [],
  ): Promise<ToolAnswer> {
    return lanes.run(call.lane, {
      executable: options.docker,
      cwd: options.cwd,
      args,
      env: { ...baseEnv, ...extra },
      input,
      sensitiveValues: sensitive,
      signal: call.signal,
      deadline: call.deadline,
    });
  }
  function interrupted(answer: ToolAnswer): Stop {
    if (answer.kind === 'aborted') return new Stop('cancelled');
    if (answer.kind === 'expired') return new Stop('deadline_passed');
    return new Stop('tool_failed');
  }
  /** The answer readers of the daemon's observed API version, if it is a Linux daemon. */
  async function connect(call: Call): Promise<ContainerAnswers> {
    const answer = await docker(call, dockerArgs.version());
    if (answer.kind !== 'exited') throw interrupted(answer);
    if (answer.code !== 0) throw new Stop('unavailable');
    let readers: ContainerAnswers;
    let serverOs: string;
    try {
      const version = readVersion(answer.stdout);
      serverOs = version.serverOs;
      readers = containerAnswers(version);
    } catch {
      throw new Stop('tool_failed');
    }
    if (serverOs !== 'linux') throw new Stop('unavailable');
    return readers;
  }
  /** The container's id and how it fits the resource, or `null` when no container has the name. */
  async function find(call: Call, readers: ContainerAnswers, resource: PostgresDockerResource) {
    const listed = await docker(call, dockerArgs.list(resource));
    if (listed.kind !== 'exited') throw interrupted(listed);
    if (listed.code !== 0) throw new Stop('unavailable');
    let ids: readonly string[];
    try {
      ids = readers.listed(listed.stdout);
    } catch {
      throw new Stop('tool_failed');
    }
    // Which listed container carries the configured name is read from each one's own inspection,
    // so absence is proven only when every candidate the name filter listed is another container.
    let found: { id: string; fit: ContainerFit } | null = null;
    for (const id of ids) {
      const inspected = await docker(call, dockerArgs.inspect(id));
      if (inspected.kind !== 'exited') throw interrupted(inspected);
      if (inspected.code !== 0) throw new Stop('unavailable');
      let container: InspectedContainer;
      try {
        container = readers.inspected(inspected.stdout, id);
      } catch {
        throw new Stop('tool_failed');
      }
      if (container.name !== '/' + resource.container) continue;
      if (found !== null) throw new Stop('tool_failed');
      found = { id, fit: fitOf(container, resource) };
    }
    return found;
  }
  /**
   * The shared container, running and ready. Created only when no container has the name; a
   * stopped own container is started (never recreated); a foreign one refuses `conflict`.
   */
  async function ensure(
    call: Call,
    resource: PostgresDockerResource,
    create: boolean,
  ): Promise<Container | null> {
    const readers = await connect(call);
    let created = false;
    let started = false;
    let waits = 0;
    // Every step is judged by what Docker shows afterwards, not by its exit code: another caller
    // may create or start the same container at the same moment.
    for (;;) {
      const found = await find(call, readers, resource);
      if (found === null) {
        if (!create) return null;
        if (!created) {
          created = true;
          const password = randomBytes(32).toString('hex');
          const answer = await docker(
            call,
            dockerArgs.create(resource),
            '',
            { POSTGRES_PASSWORD: password },
            [password],
          );
          if (answer.kind !== 'exited') throw interrupted(answer);
          continue;
        }
      } else {
        if (found.fit.fit !== 'own') throw new Stop('conflict');
        if (found.fit.running) return ready(call, found.id);
        const stopped = found.fit.state === 'exited' || found.fit.state === 'created';
        if (!stopped && found.fit.state !== 'restarting') throw new Stop('unavailable');
        if (stopped && !started) {
          started = true;
          const answer = await docker(call, dockerArgs.start(found.id));
          if (answer.kind !== 'exited') throw interrupted(answer);
          continue;
        }
      }
      // Another caller may be creating or starting the container right now (a creation refused
      // for a name in use can precede the container's listing): wait a bounded while.
      waits += 1;
      if (waits > startWaits || clock() + pollMs >= call.deadline) throw new Stop('unavailable');
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  /** Waits until PostgreSQL in the container accepts connections over TCP. */
  async function ready(call: Call, id: string): Promise<Container> {
    for (;;) {
      const answer = await docker(call, dockerArgs.ready(id));
      if (answer.kind !== 'exited') throw interrupted(answer);
      if (answer.code === 0) return { id };
      if (answer.code !== 1 && answer.code !== 2) throw new Stop('tool_failed');
      if (clock() + pollMs >= call.deadline) throw new Stop('deadline_passed');
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  async function psql(
    call: Call,
    container: Container,
    application: string,
    script: string,
  ): Promise<PostgresAnswer> {
    const answer = await docker(call, dockerArgs.psql(container.id, application), script);
    if (answer.kind !== 'exited') throw interrupted(answer);
    if (answer.code !== 0) throw new Stop('tool_failed');
    try {
      return readAnswer(answer.stdout);
    } catch {
      throw new Stop('tool_failed');
    }
  }
  /** The run environment of one lease: its own role and database, never the superuser. */
  function environment(
    resource: PostgresDockerResource,
    lease: string,
    role: string,
    password: string,
  ) {
    const port = String(resource.port);
    // Built through the URL API, which also percent-encodes the user information.
    const url = new URL('postgresql://127.0.0.1');
    url.username = role;
    url.password = password;
    url.port = port;
    url.pathname = '/' + lease;
    return {
      PGHOST: '127.0.0.1',
      PGPORT: port,
      PGDATABASE: lease,
      PGUSER: role,
      PGPASSWORD: password,
      DATABASE_URL: url.href,
    };
  }
  const acquisitionPattern = /^[0-9a-f]{32}$/u;
  function isOwn(resource: ResourceConfig): resource is PostgresDockerResource {
    return resource.provider === 'postgres-docker';
  }

  function lease(request: LeaseRequest): Promise<LeaseOutcome> {
    return serial('holder-' + request.holder.acquisition, () => leaseNow(request));
  }
  async function leaseNow(request: LeaseRequest): Promise<LeaseOutcome> {
    const { resource, holder } = request;
    if (!isOwn(resource) || !acquisitionPattern.test(holder.acquisition))
      return { outcome: 'refused', reason: 'invalid_settings' };
    if (request.signal?.aborted === true) return { outcome: 'refused', reason: 'cancelled' };
    if (clock() >= request.deadline) return { outcome: 'refused', reason: 'deadline_passed' };
    const call: Call = {
      lane: 'holder-' + holder.acquisition,
      deadline: request.deadline,
      signal: request.signal,
    };
    const name = leaseDatabase(holder.acquisition);
    const role = leaseRole(holder.acquisition);
    const application = applicationName(holder.acquisition);
    const cleanup = (): Promise<EndOutcome> =>
      end('reap', resource, holder, { lane: call.lane, deadline: clock() + endWaitMs });
    // Set only after the probe proved that the holder had no lease database: from then on
    // everything of the holder in the container was made by this call (its lane runs one call
    // at a time, and an acquisition belongs to one hold), so a failure may remove it.
    let owned = false;
    try {
      const container = await ensure(call, resource, true);
      if (container === null) throw new Stop('unavailable');
      const probe = await psql(
        call,
        container,
        application,
        probeScript(holder.acquisition, request.deadline - clock()),
      );
      if (probe.operation !== 'probe') throw new Stop('tool_failed');
      if (probe.leased) throw new Stop('conflict');
      owned = true;
      // Leftovers of an attempt of this holder that ended before its answer.
      if (probe.leftover && (await cleanup()).outcome !== 'ended') {
        owned = false;
        throw new Stop('tool_failed');
      }
      const password = randomBytes(32).toString('hex');
      const answer = await psql(
        call,
        container,
        application,
        leaseScript(holder.acquisition, request.deadline - clock(), scramVerifier(password)),
      );
      if (answer.operation !== 'lease' || !answer.same)
        throw new Stop(answer.operation === 'lease' ? 'conflict' : 'tool_failed');
      return {
        outcome: 'leased',
        lease: name,
        environment: environment(resource, name, role, password),
      };
    } catch (error) {
      // What this call made and cannot remove now, `reap` finds by the holder's names.
      if (owned) await cleanup();
      return { outcome: 'refused', reason: error instanceof Stop ? error.reason : 'tool_failed' };
    }
  }
  /** Runs one ending operation; `ended` only when the counts prove nothing remains. */
  async function end(
    operation: EndOperation,
    resource: PostgresDockerResource,
    holder: LeaseHolder,
    call: Call,
  ): Promise<EndOutcome> {
    try {
      const container = await ensure(call, resource, false);
      // Without the container nothing of a lease can remain in it.
      if (container === null) return { outcome: 'ended' };
      const answer = await psql(
        call,
        container,
        applicationName(holder.acquisition),
        endScript(operation, holder.acquisition, call.deadline - clock()),
      );
      if (answer.operation !== operation) throw new Stop('tool_failed');
      const clear =
        answer.operation === 'cancel'
          ? answer.databases === 0 && answer.sessions === 0
          : (answer.operation === 'release' || answer.operation === 'reap') &&
            answer.databases === 0 &&
            answer.roles === 0 &&
            answer.sessions === 0;
      if (clear) return { outcome: 'ended' };
      return { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
    } catch (error) {
      if (error instanceof Stop && error.reason === 'conflict')
        return { outcome: 'refused', reason: 'conflict' };
      return { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
    }
  }
  function ending(
    operation: EndOperation,
    resource: ResourceConfig,
    holder: LeaseHolder,
    lease: string | null,
  ): Promise<EndOutcome> {
    if (!isOwn(resource) || !acquisitionPattern.test(holder.acquisition))
      return Promise.resolve({ outcome: 'refused', reason: 'invalid_settings' });
    if (lease !== null && lease !== leaseDatabase(holder.acquisition))
      return Promise.resolve({ outcome: 'refused', reason: 'conflict' });
    const lane = operation === 'release' ? 'holder-' : operation === 'cancel' ? 'cancel-' : 'reap-';
    return end(operation, resource, holder, {
      lane: lane + holder.acquisition,
      deadline: clock() + endWaitMs,
    });
  }

  return {
    provider: 'postgres-docker',
    adapterVersion: 1,
    lease,
    release: (resource, holder, lease) =>
      serial('holder-' + holder.acquisition, () => ending('release', resource, holder, lease)),
    cancel: (resource, holder) => ending('cancel', resource, holder, null),
    reap: (resource, holder, lease) => ending('reap', resource, holder, lease),
    async status(resource): Promise<ResourceStatus> {
      if (!isOwn(resource)) return { available: null, leases: null, reason: 'invalid_settings' };
      const call: Call = { lane: 'status', deadline: clock() + endWaitMs };
      try {
        const readers = await connect(call);
        const found = await find(call, readers, resource);
        if (found === null) return { available: false, leases: [], reason: 'unavailable' };
        if (found.fit.fit !== 'own') return { available: false, leases: null, reason: 'conflict' };
        if (!found.fit.running) return { available: false, leases: null, reason: 'unavailable' };
        const accepting = await docker(call, dockerArgs.ready(found.id));
        if (accepting.kind !== 'exited' || accepting.code !== 0)
          return { available: false, leases: null, reason: 'unavailable' };
        const answer = await psql(call, { id: found.id }, 'temrax-status', statusScript(endWaitMs));
        if (answer.operation !== 'status') throw new Stop('tool_failed');
        return { available: true, leases: answer.leases, reason: null };
      } catch (error) {
        return {
          available: null,
          leases: null,
          reason: error instanceof Stop ? error.reason : 'tool_failed',
        };
      }
    },
  };
}
