import { readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { observationDefaults, observationNamespace } from '@temrax/core/observation';
import {
  hookFolder,
  inboxFilePattern,
  publishHook,
  streamLayout,
  type Inbox,
  type StreamLayout,
} from '@temrax/observer';
import { readObserverEvent } from '@temrax/schema/observer-event';
import {
  claudeHookSource,
  HOOK_INPUT_BYTES,
  HOOK_RECORD_BYTES,
  projectClaudeHookRecord,
  readRecordFile,
  readTelemetryRecord,
} from '@temrax/telemetry';
import type { Host } from './host.ts';
import { insideCheckout, rootState } from './observe-root.ts';
import { EXIT, type ExitCode } from './outcome.ts';
import { hostPath } from './options.ts';

type HookHost = Pick<Host, 'platform' | 'environment' | 'stdin' | 'now'>;

// EOF completes the object. A stalled pipe must release the process even if a prefix parses.
function readInput(input: Readable, timeoutMs: number): Promise<Buffer | null> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const finish = (bytes: Buffer | null) => {
      clearTimeout(timer);
      input.off('data', receive);
      input.off('end', complete);
      input.off('close', abort);
      if (bytes === null) input.destroy();
      done(bytes);
    };
    const abort = () => finish(null);
    const complete = () => finish(Buffer.concat(chunks));
    const receive = (chunk: Buffer) => {
      length += chunk.length;
      if (length > HOOK_INPUT_BYTES) abort();
      else chunks.push(chunk);
    };
    const timer = setTimeout(abort, timeoutMs);
    input.once('error', abort);
    input.once('close', abort);
    input.once('end', complete);
    input.on('data', receive);
  });
}

/** A background hook has no diagnostic or control channel back to the client. */
export async function observeHook(
  argv: readonly string[],
  host: HookHost,
  deadline = performance.now() + 1500,
): Promise<ExitCode> {
  try {
    if (argv.length !== 2 || argv[0] !== '--client' || argv[1] !== 'claude-code')
      return EXIT.passed;
    const variable = observationNamespace(observationDefaults).variablePrefix + 'ROOT';
    const named = host.environment[variable];
    if (!named || !host.stdin) return EXIT.passed;
    const root = resolve(hostPath(host, named, variable));
    if (rootState(host.platform, root) !== 'folder' || insideCheckout(root)) return EXIT.passed;
    const layout = streamLayout(root, observationDefaults, 'operational');
    const at = (host.now?.() ?? new Date()).toISOString();
    const remaining = deadline - performance.now();
    if (remaining <= 0) return EXIT.passed;
    const bytes = await readInput(host.stdin(), remaining);
    if (bytes === null) return EXIT.passed;
    const marker = projectClaudeHookRecord({ bytes }, at, host.platform, realpathSync.native);
    if (marker !== null) publishHook(layout, marker);
  } catch {
    // The hook is optional. Even an error message could disclose part of the input.
  }
  return EXIT.passed;
}

/** A successful atomic handoff leaves at least one copy even if collection is interrupted. */
export function readHooks(layout: StreamLayout, inbox: Inbox, observedAt: string) {
  let read = 0;
  let refused = 0;
  let written = 0;
  let failed = 0;
  try {
    const folder = hookFolder(layout);
    if (folder === null) return null;
    for (const name of readdirSync(folder).sort()) {
      if (!inboxFilePattern.test(name)) continue;
      const file = join(folder, name);
      try {
        const record = readRecordFile(folder, file, HOOK_RECORD_BYTES);
        const [line] = readTelemetryRecord(claudeHookSource, record, {
          stream: layout.stream,
          observedAt,
          context: {},
        });
        const event = readObserverEvent(line!);
        read++;
        const outcome = inbox.emit(event);
        if (outcome.status === 'written') {
          written++;
          if (event.kind !== 'gap' || event.payload.reason !== 'unknown_format_version')
            unlinkSync(file);
        } else if (outcome.status === 'failed') failed++;
        else refused++;
      } catch {
        // Leave unreadable files for another run and count the refusal without the file name.
        refused++;
      }
    }
  } catch {
    refused++;
  }
  return { adapter: claudeHookSource.adapter, read, refused, written, failed };
}
