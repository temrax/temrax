/**
 * Isolated single-axis worker launched in a fresh Node process with `--import ./hook.ts`.
 * Imports all product modules before `markBegin()` so only the measured delivery work counts.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DirectGateDecision } from '../../packages/schema/src/governance.ts';
import {
  gitGovernanceStore,
  readPublishedGovernanceStore,
} from '../../packages/verify/src/index.ts';
import { run } from '../../packages/cli/src/cli.ts';
import { readView } from '../../packages/cli/src/job-run.ts';
import { placesOf } from '../../packages/cli/src/places.ts';
import { createSilentHost } from './fixtures.ts';
import { probeController } from './hook.ts';
import type { WorkerPayload } from './types.ts';

function hex(seed: string, length: 40 | 64 = 64): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, length);
}

async function main(): Promise<void> {
  const payloadFile = process.argv[2];
  if (!payloadFile) throw new Error('Expected payload JSON path');
  const payload = JSON.parse(readFileSync(payloadFile, 'utf8')) as WorkerPayload;
  const { axis, git, meta } = payload;
  const controller = probeController();

  switch (axis) {
    case 'verdicts-read': {
      const store = gitGovernanceStore({ repository: meta.repo!, git }, 'verdict');
      controller.markBegin();
      const records = await store.list();
      controller.markEnd();
      if (records.length === 0) throw new Error('Expected non-empty verdict store');
      return;
    }
    case 'verdicts-history': {
      controller.markBegin();
      const published = await readPublishedGovernanceStore(
        { repository: meta.repo!, git },
        'verdict',
      );
      controller.markEnd();
      if (published.records.length === 0) throw new Error('Expected non-empty published verdicts');
      return;
    }
    case 'decisions': {
      const store = gitGovernanceStore({ repository: meta.repo!, git }, 'gate-decision');
      const nextDecision: DirectGateDecision = {
        schemaVersion: 2,
        kind: 'gate-decision',
        decision: 'merge',
        effectLevel: 'required',
        subject: {
          host: 'gitbox.invalid',
          port: null,
          path: 'team/age-probe',
          target: 'main',
          base: hex('new-base', 40),
          head: hex('new-head', 40),
          tree: hex('new-tree', 40),
        },
        inputs: { verify: hex('new-verify') },
      };
      controller.markBegin();
      await store.add(nextDecision);
      controller.markEnd();
      return;
    }
    case 'runs': {
      const { host, lines } = createSilentHost(meta.home!);
      controller.markBegin();
      const exit = await run(
        [
          'observe',
          '--repository',
          meta.work!,
          '--main',
          'refs/heads/main',
          '--root',
          meta.obsRoot!,
          '--claude-projects',
          meta.emptyClaude!,
          '--codex-home',
          meta.emptyCodex!,
          '--git',
          git,
        ],
        host,
      );
      controller.markEnd();
      if (exit !== 0) throw new Error(`observe failed (${exit}): ${lines.join('\n')}`);
      return;
    }
    case 'jobs': {
      const { host } = createSilentHost(meta.home!);
      const places = placesOf(meta.home!);
      const security = { exclude: [], secretPatterns: [] };
      controller.markBegin();
      const result = await readView(
        host,
        places,
        { repository: meta.work!, base: meta.base!, candidate: meta.candidate!, git },
        security,
        Date.now() + 60_000,
      );
      controller.markEnd();
      if (!('view' in result)) throw new Error(`readView failed: ${JSON.stringify(result)}`);
      return;
    }
    case 'commits': {
      const { host, lines } = createSilentHost(meta.home!);
      controller.markBegin();
      const verifyExit = await run(
        ['verify', 'run', '--repository', meta.work!, '--base', meta.base!, '--git', git],
        host,
      );
      if (verifyExit !== 0) {
        controller.markEnd();
        throw new Error(`verify run failed (${verifyExit}): ${lines.join('\n')}`);
      }
      const observeExit = await run(
        [
          'observe',
          '--repository',
          meta.work!,
          '--main',
          'refs/heads/main',
          '--root',
          meta.obsRoot!,
          '--claude-projects',
          meta.emptyClaude!,
          '--codex-home',
          meta.emptyCodex!,
          '--git',
          git,
        ],
        host,
      );
      controller.markEnd();
      if (observeExit !== 0)
        throw new Error(`observe failed (${observeExit}): ${lines.join('\n')}`);
      return;
    }
  }
}

await main();
