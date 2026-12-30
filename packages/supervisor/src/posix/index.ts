import { connectIO, firstErrorBytes, runEnvironment } from '../io.ts';
import { spawn } from 'node:child_process';
import { startRequest } from '../generations.ts';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPathText } from '@temrax/core';
import {
  callCause,
  classifyHelper,
  HelperFailure,
  LaunchUnconfirmed,
  recordFirstCause,
} from '../helper.ts';
import { prepareDarwin } from '../darwin/provision.ts';
import { openChannel } from '../darwin/channel.ts';
import { bootstrap } from '../darwin/launch.ts';
import { posixBuilder, prepare } from './compiler.ts';
import { checkedHelper } from '../artifact.ts';
import type { HelperArtifact } from '../artifact.ts';
import {
  canonicalPath,
  directory,
  inspect,
  requirePlatform,
  replayed,
  reserve,
  seal,
  validateCommand,
} from './state.ts';
import type { Command, Ticket } from './state.ts';
export { cancel, generationSince, inspect, reap, recover } from './state.ts';
export type { Command, OccupiedDetail, State, Ticket } from './state.ts';

/**
 * Starts a job in the job directory `slot` under the request ID `requestId` (a fresh one when
 * omitted). One request ID is started by one caller at a time; a retry of a request is sequential
 * and returns the request's ticket. A `HelperFailure` from `start` proves only that this call
 * reserved nothing: a caller that reuses an ID concurrently must not infer the request's state from
 * it.
 */
export async function start(slot: string, command: Command, requestId?: string): Promise<Ticket> {
  requirePlatform();
  if (!isPathText(slot) || slot.includes('\0')) throw new Error('invalid-path');
  const timeout = validateCommand(command);
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  slot = canonicalPath(resolve(slot));
  // An earlier start of this request answers with its ticket before any keeper version is
  // provisioned: a provisioning refusal (a helper failure, proving the job never started) can
  // only come from a request that has no reservation.
  const request = startRequest(requestId);
  if (request.read === 'all') {
    const earlier = replayed(slot, command, request.id, timeout);
    if (earlier !== undefined) return earlier;
  }
  const desktop = process.platform === 'darwin' ? prepareDarwin() : undefined;
  const artifact = desktop?.artifact ?? prepare();
  const { ticket, launch } = reserve(slot, command, request, timeout, artifact);
  if (!launch) return ticket;
  try {
    if (desktop) return await launchDesktop(desktop, ticket, command, timeout);
    return await launchReserved(artifact, ticket, command, timeout);
  } catch (error) {
    throw new LaunchUnconfirmed(ticket, error);
  }
}

async function launchDesktop(
  host: ReturnType<typeof prepareDarwin>,
  ticket: Ticket,
  command: Command,
  timeout: number,
) {
  const folder = directory(ticket);
  const since = Date.now();
  let io: Awaited<ReturnType<typeof openChannel>> | undefined;
  try {
    io = await openChannel(ticket.token, command, command.env ?? runEnvironment({}));
    bootstrap(host, folder, ticket, (command.capture ? 'stream:' : '') + timeout, io.path);
    const deadline = Date.now() + 15000;
    do {
      const state = inspect(ticket);
      if ('root' in state && state.root) return ticket;
      if (state.state === 'launch-failed' || state.state === 'crash-cleanup') break;
      await delay(15);
    } while (Date.now() < deadline);
    throw new Error('macos-launch-unconfirmed');
  } catch (error) {
    // A missing reply is not a failed launch. Compete for the same exclusive
    // record as the keeper, then read the winner. Never submit a second job.
    try {
      seal(folder, ticket.token);
    } catch {
      /* Inspection still decides. */
    }
    const state = inspect(ticket);
    if ('root' in state && state.root) return ticket;
    io?.abort();
    const failure =
      error instanceof HelperFailure
        ? error
        : classifyHelper(
            callCause(
              'keeper',
              host.artifact.path,
              { error },
              error instanceof Error ? error.message : null,
            ),
            since,
          );
    recordFirstCause(folder, failure.record);
    throw failure;
  }
}

async function launchReserved(
  artifact: HelperArtifact,
  ticket: Ticket,
  command: Command,
  timeout: number,
): Promise<Ticket> {
  const folder = directory(ticket);
  const since = Date.now();
  // What made the launch fail, classified with its cause first; then the reservation is sealed.
  // A seal that fails proves nothing and replaces nothing: the caller reads the job's state.
  // The helper's own first error line before the launch was confirmed (stream launches).
  let errors = (): Buffer => Buffer.alloc(0);
  const failed = (report: Parameters<typeof callCause>[2]) => {
    const failure = classifyHelper(
      callCause('keeper', artifact.path, { stderr: errors(), ...report }),
      since,
    );
    // The launch's failure is the job's first cause, recorded before anything else can fail.
    recordFirstCause(folder, failure.record);
    try {
      seal(folder, ticket.token);
    } catch {
      // The reservation stays unsealed; its state stays unconfirmed.
    }
    return failure;
  };
  let child;
  try {
    // The version passes the one check immediately before the launch.
    child = spawn(
      checkedHelper(artifact, posixBuilder),
      [
        folder,
        ticket.token,
        (command.capture ? 'stream:' : '') + timeout,
        command.cwd,
        command.executable,
        ...command.args,
      ],
      {
        detached: true,
        stdio: command.capture ? 'pipe' : 'ignore',
        ...(command.env ? { env: command.env } : {}),
      },
    );
  } catch (error) {
    throw failed({ error });
  }
  connectIO(child, command);
  errors = firstErrorBytes(child);
  let outputClosed = false;
  child.once('close', () => {
    outputClosed = true;
  });
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.unref();
  const deadline = Date.now() + 15000;
  do {
    if (spawnError) {
      throw failed({ error: spawnError });
    }
    const state = inspect(ticket);
    if (state.state === 'confirmed-end' || ('root' in state && state.root)) return ticket;
    if (child.exitCode !== null || child.signalCode !== null) {
      // The helper died: its last error output may still be in flight; wait for it, briefly.
      const until = Date.now() + 1000;
      while (!outputClosed && Date.now() < until) await delay(10);
      throw failed({ status: child.exitCode, signal: child.signalCode });
    }
    await delay(10);
  } while (Date.now() < deadline);
  throw new Error('launch-timeout');
}
