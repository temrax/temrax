import { connectIO } from '../io.ts';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPathText } from '@temrax/core';
import { prepare } from './compiler.ts';
import {
  canonicalPath,
  directory,
  inspect,
  requirePlatform,
  reserve,
  seal,
  validateCommand,
} from './state.ts';
import type { Command, Ticket } from './state.ts';
export { cancel, inspect, reap, recover } from './state.ts';
export type { Command, State, Ticket } from './state.ts';

export async function start(
  slot: string,
  command: Command,
  requestId = randomUUID(),
): Promise<Ticket> {
  requirePlatform();
  if (!isPathText(slot) || slot.includes('\0')) throw new Error('invalid-path');
  const timeout = validateCommand(command);
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  slot = canonicalPath(resolve(slot));
  const executable = prepare(slot);
  const { ticket, launch } = reserve(slot, command, requestId, timeout);
  if (!launch) return ticket;
  try {
    return await launchReserved(executable, ticket, command, timeout);
  } catch {
    throw new Error('launch-unconfirmed', { cause: ticket });
  }
}

async function launchReserved(
  executable: string,
  ticket: Ticket,
  command: Command,
  timeout: number,
): Promise<Ticket> {
  const folder = directory(ticket);
  let child;
  try {
    child = spawn(
      executable,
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
    seal(folder, ticket.token);
    throw error;
  }
  connectIO(child, command);
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  child.unref();
  const deadline = Date.now() + 15000;
  do {
    if (spawnError) {
      seal(folder, ticket.token);
      throw spawnError;
    }
    const state = inspect(ticket);
    if (state.state === 'confirmed-end' || ('root' in state && state.root)) return ticket;
    if (child.exitCode !== null || child.signalCode !== null) {
      seal(folder, ticket.token);
      throw new Error('launch-unconfirmed', { cause: ticket });
    }
    await delay(10);
  } while (Date.now() < deadline);
  throw new Error('launch-unconfirmed', { cause: ticket });
}
