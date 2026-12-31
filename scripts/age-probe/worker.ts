/**
 * Isolated single-axis worker launched in a fresh Node process with `--import ./hook.ts`.
 * Imports all product modules before `markBegin()` so only the measured delivery work counts.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { governanceRefs, type DirectGateDecision } from '../../packages/schema/src/governance.ts';
import { readStoreSnapshot } from '../../packages/verify/src/digest-store.ts';
import { storeMessage } from '../../packages/verify/src/governance-store.ts';
import { inCommand } from '../../packages/core/src/index.ts';
import { withFolderChecks } from '../../packages/supervisor/src/host.ts';
import { verifyMerge } from '../../packages/cli/src/verify.ts';
import { gitGovernanceStore, repositoryHead } from '../../packages/verify/src/index.ts';
import { run } from '../../packages/cli/src/cli.ts';
import { readView } from '../../packages/cli/src/job-run.ts';
import { placesOf } from '../../packages/cli/src/places.ts';
import { createSilentHost } from './fixtures.ts';
import { probeController, traceReaders } from './hook.ts';
import type { WorkerPayload, Measurement, Phase } from './types.ts';

function hex(seed: string, length: 40 | 64 = 64): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, length);
}

/** The scopes that `run` gives every command: answers remembered once, one shared folder checker. */
function asCommand<T>(work: () => Promise<T>): Promise<T> {
  return inCommand(() => withFolderChecks(work));
}

async function measure(payload: WorkerPayload, phase: Phase, output: string): Promise<Measurement> {
  const { axis, git, meta } = payload;
  const controller = probeController();

  switch (axis) {
    case 'verdicts-read': {
      const expectedCount = Number(meta.count);
      const store = gitGovernanceStore({ repository: meta.repo!, git }, 'verdict');
      controller.markBegin();
      const records = await store.list();
      const measurement = controller.markEnd();
      if (records.length !== expectedCount) {
        throw new Error(`Expected ${expectedCount} verdicts, got ${records.length}`);
      }
      return measurement;
    }
    case 'verdicts-history': {
      const expectedCount = Number(meta.count);
      const store = { repository: meta.repo!, git, ref: governanceRefs.verdict };
      controller.markBegin();
      const snapshot = await readStoreSnapshot(
        store,
        storeMessage('verdict'),
        'governance_store_broken',
      );
      const measurement = controller.markEnd();
      if (snapshot.tip === null || snapshot.entries.size !== expectedCount) {
        throw new Error(
          `Expected ${expectedCount} verdict snapshot entries, got ${snapshot.entries.size}`,
        );
      }
      return measurement;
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
          head: hex(`new-head-${payload.repetition}-${phase}`, 40),
          tree: hex('new-tree', 40),
        },
        inputs: { verify: hex('new-verify') },
      };
      controller.markBegin();
      const added = await asCommand(() => store.add(nextDecision));
      const measurement = controller.markEnd();
      if (added.repeated) throw new Error('Expected a new decision');
      // Restore the exact baseline before the next append, outside the timer.
      execFileSync(
        git,
        ['-C', meta.repo!, 'update-ref', governanceRefs['gate-decision'], meta.tip!],
        { windowsHide: true },
      );
      return measurement;
    }
    case 'runs-known':
    case 'runs-unknown': {
      const root = join(meta.obsRoot!, String(payload.repetition));
      if (phase === 'cold') mkdirSync(root);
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
          root,
          '--claude-projects',
          meta.emptyClaude!,
          '--codex-home',
          meta.emptyCodex!,
          '--git',
          git,
        ],
        host,
      );
      const measurement = controller.markEnd();
      if (exit !== 0) throw new Error(`observe failed (${exit}): ${lines.join('\n')}`);
      const { reportJson } = JSON.parse(lines.at(-1)!);
      const report = JSON.parse(readFileSync(reportJson, 'utf8'));
      const results = report.run.sources.find(
        (source: { adapter: string }) => source.adapter === 'verify-result',
      );
      if (results?.read !== Number(meta.expected) || results.refused !== 0)
        throw new Error('Unexpected verify results: ' + JSON.stringify(results));
      return measurement;
    }
    case 'reuse': {
      const { host } = createSilentHost(meta.home!);
      let original = false;
      controller.markBegin();
      const fresh = await asCommand(() =>
        verifyMerge(
          host,
          { repository: meta.work!, git },
          meta.base!,
          repositoryHead(),
          undefined,
          (digest, _cases, head) => {
            original = digest === meta.green && head === meta.head;
          },
        ),
      );
      const measurement = controller.markEnd();
      if (fresh || !original) throw new Error('Delivery did not reuse the seed green verification');
      return measurement;
    }
    case 'jobs': {
      const { host } = createSilentHost(meta.home!);
      const places = placesOf(meta.home!);
      const readerHost = traceReaders(host, output + '.' + phase);
      const security = { exclude: [], secretPatterns: [] };
      controller.markBegin();
      const result = await asCommand(() =>
        readView(
          readerHost,
          places,
          { repository: meta.work!, base: meta.base!, candidate: meta.candidate!, git },
          security,
          Date.now() + 60_000,
        ),
      );
      if (!('view' in result)) throw new Error(`readView failed: ${JSON.stringify(result)}`);
      const measurement = controller.markEnd();
      // A view adds generations. Remove only those newly completed in this private fixture.
      for (const name of readdirSync(places.gitJobDirectory)) {
        const generation = /^generation-(\d+)$/u.exec(name);
        if (generation && Number(generation[1]) > Number(meta.count))
          rmSync(join(places.gitJobDirectory, name), { recursive: true });
      }
      return measurement;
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
      const measurement = controller.markEnd();
      if (observeExit !== 0)
        throw new Error(`observe failed (${observeExit}): ${lines.join('\n')}`);
      return measurement;
    }
  }
}

const file = process.argv[2];
const output = process.env.TEMRAX_AGE_PROBE_OUT;
if (!file || !output) throw new Error('Expected payload and output paths');
const payload = JSON.parse(readFileSync(file, 'utf8')) as WorkerPayload;
const cold = await measure(payload, 'cold', output);
const warm = await measure(payload, 'warm', output);
writeFileSync(output, JSON.stringify({ cold, warm }), { flag: 'wx' });
