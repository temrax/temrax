import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { readImageAnswer, type ImageDecision } from '@temrax/router';
import { parseResult } from '@temrax/schema';
import { readRouterJobRecord } from '@temrax/schema/router-job-record';
import { placesOf } from '../places.ts';
import { namesProject, PROJECT_FILE } from '../project-identity.ts';
import { sha256 } from '../qa-order.ts';
import type { Keeper } from '../route-output.ts';
import { batchDigest, batchInput, type Batch } from './image-reports.ts';

function write(file: string, value: unknown) {
  const folder = dirname(file);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, randomUUID());
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  renameSync(temp, file);
}

function read(file: string, limit = 4 * 1024 * 1024) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > limit || stat.nlink !== 1)
    throw new Error('Invalid image evidence');
  return readFileSync(file, 'utf8');
}

export interface Saved extends Batch {
  base: string;
  head: string;
  green: string;
}

// The snapshot covers one checkout and its latest successful verification. A reused green
// digest without the matching snapshot has to go through the command runner again.
export function imageStore(state: string, repository: string, head: string) {
  const folder = join(state, 'verify', 'images', sha256(realpathSync.native(repository)));
  const file = join(folder, head + '.json');
  function invalidate() {
    write(file, null);
  }
  function save(base: string, green: string, batch: Batch) {
    const value = { base, head, green, ...batch };
    write(file, { value, hash: sha256(JSON.stringify(value)) });
  }
  function current(green?: string): Saved | null {
    try {
      const { value, hash } = JSON.parse(read(file, 64 * 1024 * 1024));
      if (
        !value ||
        value.head !== head ||
        (green && green !== value.green) ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.base) ||
        !Array.isArray(value.requests) ||
        !Array.isArray(value.pictures) ||
        hash !== sha256(JSON.stringify(value))
      )
        return null;
      return value as Saved;
    } catch {
      return null;
    }
  }
  // The test run may repeat. Its digest identifies the snapshot, not the judgement.
  const receipt = (batch: Saved) => join(folder, batchDigest(batch) + '.answer');
  function remember(batch: Saved, job: string, decisions: ImageDecision[] | null) {
    write(receipt(batch), { job, decisions });
  }
  function answer(batch: Saved, input: ReturnType<typeof batchInput>, keeper: Keeper) {
    try {
      const { job, decisions: rows } = JSON.parse(read(receipt(batch)));
      if (typeof job !== 'string' || !/^[a-f0-9-]{36}$/u.test(job)) return null;
      const decisions = readImageAnswer(JSON.stringify(rows), input.expectations.length);
      if (!decisions) return null;
      const resultFolder = join(placesOf(keeper.host.home).routerResults, job);
      if (!namesProject(read(join(resultFolder, PROJECT_FILE), 1024), keeper.project)) return null;
      const raw = read(join(resultFolder, 'result.json'));
      const result = parseResult(raw);
      const kept = readRouterJobRecord(read(join(resultFolder, 'job-record.json')));
      const record = kept.schemaVersion === 3 ? kept.record : kept;
      const passed = decisions.every((d) => d.decision === 'yes');
      if (
        record.result !== sha256(raw) ||
        record.job !== job ||
        result.job !== job ||
        result.status !== 'finished' ||
        result.operation !== 'review' ||
        result.binding.base !== batch.base ||
        result.binding.candidate !== batch.base ||
        result.binding.requestSha256 !== sha256(input.prompt) ||
        JSON.stringify(result.binding.attachments) !== JSON.stringify(input.digests) ||
        passed !== (result.verdictLine === 'VERDICT: APPROVE')
      )
        return null;
      return { job, decisions, passed };
    } catch {
      return null;
    }
  }
  return { save, current, remember, answer, invalidate };
}
