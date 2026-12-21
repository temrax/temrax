// A verify result carries a pseudonymous run, not a list of files. Find the green pointer
// for that run, or the green digest of its bound gate. Never enumerate the evidence store.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TelemetryContext, TelemetryRecord } from '@temrax/core/observation';
import type { VerifyResult } from '@temrax/schema/verify-result';
import { readObserverEvent } from '@temrax/schema/observer-event';
import type { checkCounts } from './observe-checks.ts';
import {
  attemptSourceFor,
  greenStepPlan,
  readRecordFile,
  readTelemetryRecord,
  recordGap,
  recordLimit,
  TelemetryRecordRefusal,
} from '@temrax/telemetry';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const isFolder = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

function optional(root: string, ...parts: string[]) {
  const path = join(root, ...parts);
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
  return readRecordFile(root, path, recordLimit);
}

// The local writer uses journal/<approval store>/<raw run>/green. Only compare
// run folder names by hash. Read neither the other journals nor their pointers.
function localPointers(root: string, run: string) {
  const journal = join(root, 'journal');
  const digests: string[] = [];
  if (!isFolder(journal)) return digests;
  const directories = (parent: string) =>
    readdirSync(parent, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory() && /^[0-9a-f]{32}$/u.test(entry.name),
    );
  for (const store of directories(journal)) {
    const folder = join(journal, store.name);
    for (const entry of directories(folder)) {
      if (sha(entry.name) !== run) continue;
      const pointer = readRecordFile(root, join(folder, entry.name, 'green'), 1024);
      const match = /^\{"green":"([0-9a-f]{64})"\}\n$/u.exec(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(pointer.bytes),
      );
      if (!match) throw new TelemetryRecordRefusal();
      digests.push(match[1]!);
    }
  }
  return digests;
}

// Flat extracted artifacts and the sharded local store share the same content addresses.
function addressed(roots: readonly string[], digest: string) {
  if (!/^[0-9a-f]{64}$/u.test(digest)) throw new TelemetryRecordRefusal();
  for (const root of roots) {
    for (const folder of [root, join(root, 'evidence')]) {
      if (!isFolder(folder)) continue;
      const shard = join(folder, digest.slice(0, 2));
      const record =
        optional(folder, digest) ??
        (isFolder(shard) ? optional(folder, digest.slice(0, 2), digest) : undefined);
      if (!record) continue;
      if (sha(record.bytes) !== digest) throw new TelemetryRecordRefusal();
      return record;
    }
  }
  return undefined;
}

export function collectVerificationSteps(
  record: TelemetryRecord,
  result: VerifyResult,
  roots: readonly string[],
  gateDigests: ReadonlySet<string> | undefined,
  telemetry: TelemetryContext,
  checks: ReturnType<typeof checkCounts>,
  queue: boolean,
) {
  const lines: string[] = [];
  let read = 0;
  let refused = 0;
  const gap = (identity: string, reason: 'invalid_record' | 'missing_source') => {
    refused++;
    lines.push(recordGap('verify-step', telemetry, identity, reason));
  };
  if (result.verdict !== 'passed') {
    // A failed run has no green pointer. Only explicitly supplied step records are eligible.
    for (const root of roots) {
      const step = optional(root, 'step-record.json');
      if (!step) continue;
      read++;
      lines.push(...readTelemetryRecord(attemptSourceFor(record), step, telemetry));
    }
    if (!read && result.counts.fresh + result.counts.reused > 0) gap(result.run, 'missing_source');
    return { lines, read, refused };
  }
  const proofs = new Map<string, TelemetryRecord>();
  const pointers = new Set<string>();
  for (const root of roots) {
    for (const digest of localPointers(root, result.run)) pointers.add(digest);
    const named = optional(root, 'green-record.json');
    if (named) proofs.set(sha(named.bytes), named);
  }
  // A gate can refer to a different run at the same commit. Prefer a run's own pointer.
  const addresses = pointers.size ? pointers : (gateDigests ?? []);
  for (const digest of addresses) {
    const proof = addressed(roots, digest);
    if (proof) proofs.set(digest, proof);
  }
  read += proofs.size;
  const plans = [...proofs.values()].map((proof) => greenStepPlan(record, proof, telemetry));
  const matches = plans.filter((plan) => !plan.gaps.length);
  if (matches.length !== 1) {
    checks.missingStep(result.run);
    if (plans.length === 1) {
      refused++;
      lines.push(...plans[0]!.gaps);
    } else gap(result.run, plans.length ? 'invalid_record' : 'missing_source');
    return { lines, read, refused };
  }
  const { steps } = matches[0]!;
  for (const step of steps) {
    try {
      let child = addressed(roots, step.digest);
      if (!child && steps.length === 1) {
        for (const root of roots) {
          const named = optional(root, 'step-record.json');
          if (named && sha(named.bytes) === step.digest) {
            child = named;
            break;
          }
        }
      }
      if (child) read++;
      else refused++;
      const events = step.read(child);
      lines.push(...events);
      const event = events.length === 1 ? readObserverEvent(events[0]!) : null;
      if (event?.kind === 'verification_step') checks.step(queue, step.key, event.payload);
      else checks.missingStep(step.digest);
    } catch {
      checks.missingStep(step.digest);
      gap(step.digest, 'invalid_record');
    }
  }
  return { lines, read, refused };
}
