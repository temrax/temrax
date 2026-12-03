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
} from './docker.ts';
import {
  applicationName,
  endScript,
  leaseDatabase,
  leaseScript,
  readAnswer,
  statusScript,
  type EndOperation,
  type PostgresAnswer,
} from './postgres.ts';
import { Lanes, type ToolAnswer, type ToolExecution } from './tool.ts';

export type { ToolCommand, ToolExecution, ToolResult } from './tool.ts';
export { dockerApiVersion } from './docker.ts';
export { templateName } from './postgres.ts';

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
  readonly password: string;
}
interface Call {
  readonly lane: string;
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
}

export function postgresDockerAdapter(options: PostgresDockerOptions): ResourceAdapter {
  const clock = options.clock ?? Date.now;
  const pollMs = options.pollMs ?? 500;
  const endWaitMs = options.endWaitMs ?? 120000;
  const lanes = new Lanes(options.execution);
  const baseEnv = dockerEnvironment(options.environment);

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
    let id: string | null;
    try {
      id = readers.listed(listed.stdout, resource.container);
    } catch {
      throw new Stop('tool_failed');
    }
    if (id === null) return null;
    const inspected = await docker(call, dockerArgs.inspect(id));
    if (inspected.kind !== 'exited') throw interrupted(inspected);
    if (inspected.code !== 0) throw new Stop('unavailable');
    try {
      return { id, fit: fitOf(readers.inspected(inspected.stdout, id), resource) };
    } catch {
      throw new Stop('tool_failed');
    }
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
    let found = await find(call, readers, resource);
    if (found === null) {
      if (!create) return null;
      const password = randomBytes(32).toString('hex');
      const created = await docker(
        call,
        dockerArgs.create(resource),
        '',
        { POSTGRES_PASSWORD: password },
        [password],
      );
      if (created.kind !== 'exited') throw interrupted(created);
      // A refused creation (a name taken meanwhile, a port in use) is judged by what exists now.
      found = await find(call, readers, resource);
      if (found === null) throw new Stop('unavailable');
    }
    if (found.fit.fit !== 'own') throw new Stop('conflict');
    if (!found.fit.running) {
      if (found.fit.state !== 'exited' && found.fit.state !== 'created')
        throw new Stop('unavailable');
      const started = await docker(call, dockerArgs.start(found.id));
      if (started.kind !== 'exited') throw interrupted(started);
      if (started.code !== 0) throw new Stop('unavailable');
    }
    for (;;) {
      const ready = await docker(call, dockerArgs.ready(found.id));
      if (ready.kind !== 'exited') throw interrupted(ready);
      if (ready.code === 0) return { id: found.id, password: found.fit.password };
      if (ready.code !== 1 && ready.code !== 2) throw new Stop('tool_failed');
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
  function environment(resource: PostgresDockerResource, lease: string, password: string) {
    const port = String(resource.port);
    return {
      PGHOST: '127.0.0.1',
      PGPORT: port,
      PGDATABASE: lease,
      PGUSER: 'postgres',
      PGPASSWORD: password,
      DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:${port}/${lease}`,
    };
  }
  const acquisitionPattern = /^[0-9a-f]{32}$/u;
  function isOwn(resource: ResourceConfig): resource is PostgresDockerResource {
    return resource.provider === 'postgres-docker';
  }

  async function lease(request: LeaseRequest): Promise<LeaseOutcome> {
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
    // Set once the lease script may have created something of this holder; cleared when the
    // script reports an earlier lease of the holder, which is not this call's to remove.
    let created = false;
    try {
      const container = await ensure(call, resource, true);
      if (container === null) throw new Stop('unavailable');
      created = true;
      const answer = await psql(
        call,
        container,
        applicationName(holder.acquisition),
        leaseScript(holder.acquisition, request.deadline - clock()),
      );
      if (answer.operation !== 'lease') throw new Stop('tool_failed');
      if (answer.state === 'exists') {
        created = false;
        throw new Stop('conflict');
      }
      if (!answer.same) throw new Stop('conflict');
      return {
        outcome: 'leased',
        lease: name,
        environment: environment(resource, name, container.password),
      };
    } catch (error) {
      // A refused lease leaves nothing behind where the adapter can prove it; what it cannot
      // remove now, `reap` finds by the holder's names.
      if (created)
        await end('reap', resource, holder, { lane: call.lane, deadline: clock() + endWaitMs });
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
      if (answer.databases === 0 && answer.sessions === 0) return { outcome: 'ended' };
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
    release: (resource, holder, lease) => ending('release', resource, holder, lease),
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
        const ready = await docker(call, dockerArgs.ready(found.id));
        if (ready.kind !== 'exited' || ready.code !== 0)
          return { available: false, leases: null, reason: 'unavailable' };
        const answer = await psql(
          call,
          { id: found.id, password: found.fit.password },
          'temrax-status',
          statusScript(endWaitMs),
        );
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
