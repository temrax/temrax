// A real output folder and a stand-in for the platform let the next group check store tips.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { previousGroupOutput, type ActionsApi } from '@temrax/ci-github-actions';
import type { QueueRunAnswer, QueueRunInput } from '@temrax/gate';
import { readStoreTips } from '@temrax/verify';
import { writeZip } from '../../ci-github-actions/test/support/zip.ts';
import { historyArtifact, REPOSITORY } from '../../verify/test/support/history.ts';
import { makeHost } from './support/world.ts';

const now = '2026-12-12T12:00:00.000Z';
const parent = 'a'.repeat(40);
const base = 'b'.repeat(40);
const group = 'c'.repeat(40);
const tips = [{ ref: 'refs/temrax/contracts', commit: 'd'.repeat(40) }];
const workflow = '.github/workflows/queue-gate.yml';
const ref = REPOSITORY + '/' + workflow + '@refs/heads/main';
const required = 'https://api.github.com/repos/' + REPOSITORY + '/actions/required_workflows/77';

function archive(manifest: string, files: Map<string, Uint8Array>) {
  return writeZip([
    { name: 'manifest.json', bytes: Buffer.from(manifest) },
    ...[...files].map(([digest, bytes]) => ({ name: 'evidence/' + digest, bytes })),
  ]);
}

let pinBefore = '1'.repeat(40);
let pinAfter = '1'.repeat(40);
let expired4711 = false;
let continuityAnswer: QueueRunAnswer['continuity'];
let lastHistoryResult: Awaited<ReturnType<NonNullable<QueueRunInput['storeHistory']>>> | undefined;

const archives = new Map<string, Uint8Array>();
const unexpected = (): never => {
  throw new Error('unexpected platform call');
};
function platform(path: string, workflowUrl: string): ActionsApi {
  return {
    repository: REPOSITORY,
    branchHead: unexpected,
    dispatchWorkflow: unexpected,
    workflowRuns: unexpected,
    queueRuns: async (head) => [
      {
        id: head === base ? '4711' : '4712',
        repository: REPOSITORY,
        path,
        workflowUrl,
        event: 'merge_group',
        head,
        branch: null,
        title: 'Group',
        attempt: 1,
        status: 'completed',
        conclusion: 'success',
      },
    ],
    runArtifacts: async (run) => [
      {
        id: run,
        name: 'temrax-history-1',
        size: (archives.get(run) ?? new Uint8Array()).length,
        expired: run === '4711' ? expired4711 : false,
        run,
        head: run === '4711' ? base : group,
      },
    ],
    artifactArchive: async (id) => archives.get(id)!,
  };
}

// Only the gate under test sees these recorded answers.
export {
  collectPlanArtifacts,
  collectVerifyArtifacts,
  ownWorkflowUrl,
  previousGroupOutput,
} from '@temrax/ci-github-actions';
export { judgeServerVerify, QueueRunSeamRefusal, recordTipsOf } from '@temrax/gate';
export * from '@temrax/verify';
export const actionsApi = () => platform(workflow, required);
export async function fileBlob(_git: unknown, revision: string, path: string) {
  assert.equal(revision, base);
  assert.equal(path, 'temrax.config.json');
  return null;
}
export function resolveCommit(_git: unknown, revision: string) {
  assert.equal(revision, base + '^1');
  return parent;
}
export function execFile(
  _git: string,
  args: string[],
  _options: unknown,
  done: (err: null, stdout?: string) => void,
) {
  if (args[2] === 'ls-tree' && args[6] === 'temrax.pin.json') {
    const oid = args[4] === parent ? pinBefore : pinAfter;
    done(null, `100644 blob ${oid}\ttemrax.pin.json\0`);
    return;
  }
  assert.equal(args[2], 'init');
  done(null, '');
}
export async function judgeQueueRun(input: QueueRunInput): Promise<QueueRunAnswer> {
  assert.equal(input.serverVerify, undefined);
  if (input.storeHistory !== undefined) lastHistoryResult = await input.storeHistory();
  if (!expired4711 && archives.has('4711') && lastHistoryResult?.status === 'confirmed') {
    assert.deepEqual(await input.storeTips?.([]), {
      outcome: 'rewritten',
      reason: 'tip_removed',
      ref: tips[0]!.ref,
    });
  }
  return {
    outcome: 'void',
    repository: REPOSITORY,
    base,
    group,
    pullRequest: 7,
    head: group,
    tree: { group: null, merge: null },
    entry: { first: null, last: null },
    content: null,
    records: { tips, counts: {} },
    ...(continuityAnswer === undefined ? {} : { continuity: continuityAnswer }),
    contract: null,
    decision: null,
    verify: null,
    reasons: [{ code: 'contract_unchosen', detail: {} }],
    judgements: 1,
  };
}

async function command(): Promise<typeof import('../src/gate-queue-run.ts').gateQueueRun> {
  const gate = import.meta.resolve('../src/gate-queue-run.ts?history');
  const site = import.meta.resolve('../src/github-site.ts?history');
  const hook = registerHooks({
    resolve(name, context, next) {
      const { parentURL } = context;
      if (parentURL === gate && (name === './github-site.ts' || name === './github-site.js'))
        return { url: site, shortCircuit: true };
      if (parentURL === site && name === '@temrax/verify')
        return { url: import.meta.url, shortCircuit: true };
      if (
        parentURL === gate &&
        [
          'node:child_process',
          '@temrax/gate',
          '@temrax/ci-github-actions',
          '@temrax/verify',
        ].includes(name)
      )
        return { url: import.meta.url, shortCircuit: true };
      return next(name, context);
    },
  });
  try {
    return (await import(gate)).gateQueueRun;
  } finally {
    hook.deregister();
  }
}

test('G detects a removed ref and writes only observed tips for the next required group', async (t) => {
  const world = makeHost(t, null);
  const gateQueueRun = await command();
  const { root } = world;
  const previous = historyArtifact({
    tips: [{ ref: tips[0]!.ref, commit: '9'.repeat(40) }],
    manifest: { workflow: { ref, sha: parent }, subject: { base: parent, group: base } },
  });
  archives.set('4711', archive(previous.manifest, previous.files));
  const folder = join(root, 'history');
  const args = Object.entries({
    '--remote': root,
    '--repository-name': REPOSITORY,
    '--base': base,
    '--group': group,
    '--run': '4712',
    '--attempt': '1',
    '--enforcing': 'scripts/ci/',
    '--gh': join(root, 'gh'),
    '--git': join(root, 'git'),
    '--workflow-ref': ref,
    '--workflow-sha': base,
    '--pin-tag': 'pin-12',
    '--pin-commit': base,
    '--history-out': folder,
    '--out': join(root, 'out'),
  }).flat();
  const host = { ...world.host, now: () => new Date(now) };
  await assert.rejects(gateQueueRun([...args, '--part-digest', '1:' + 'a'.repeat(64)], host), {
    code: 'invalid_option',
  });
  await gateQueueRun(args, host);
  const evidence = join(folder, 'evidence');
  const files = new Map(readdirSync(evidence).map((id) => [id, readFileSync(join(evidence, id))]));
  const manifest = readFileSync(join(folder, 'manifest.json'), 'utf8');
  archives.set('4712', archive(manifest, files));
  const next = (path: string, workflowUrl: string) =>
    previousGroupOutput(platform(path, workflowUrl), {
      repository: REPOSITORY,
      base: group,
      baseParent: base,
      workflow: { ref: ref.replace(workflow, path), sha: group },
      workflowUrl,
    });
  const output = await next(workflow, required);
  assert.equal(output.outcome, 'previous');
  assert.equal(output.content.files.size, 1);
  assert.deepEqual(readStoreTips(output.content.manifest, output.content.files), tips);
  const [file] = output.content.files.values();
  assert.deepEqual(JSON.parse(new TextDecoder().decode(file)), {
    schemaVersion: 1,
    kind: 'record-tips',
    repository: REPOSITORY,
    tips,
  });

  // Match even the path and source. Only the required-workflow identity is missing.
  assert.deepEqual(await next(workflow, required.replace('required_workflows', 'workflows')), {
    outcome: 'none',
    reason: 'no_run',
  });

  // V1.281a: same pin => confirmed incremental; changed pin => confirmed non-incremental + check still catches rewind;
  // corrupt digest => corrupt (never missing); expired => missing + visible report/JSON continuity disclosure.
  assert.equal(lastHistoryResult?.status, 'confirmed');
  assert.equal(lastHistoryResult?.incremental, true);

  // Pin changed between base^1 and base: forces full history check (incremental: false) while keeping rewind check.
  pinAfter = '2'.repeat(40);
  continuityAnswer = { status: 'verified', incremental: false };
  const outPin = join(root, 'out-pin');
  await gateQueueRun(
    args.map((v) =>
      v === folder ? join(root, 'history-pin') : v === join(root, 'out') ? outPin : v,
    ),
    host,
  );
  assert.equal(lastHistoryResult?.status, 'confirmed');
  assert.equal(lastHistoryResult?.incremental, false);
  assert.deepEqual(await lastHistoryResult.check([]), {
    outcome: 'rewritten',
    reason: 'tip_removed',
    ref: tips[0]!.ref,
  });
  assert.match(readFileSync(join(outPin, 'report.md'), 'utf8'), /full history after pin\/format/);
  pinAfter = '1'.repeat(40);

  // Corrupt evidence file digest in donor archive => hard corrupt, never downgraded to missing.
  const badFiles = new Map(previous.files);
  const [donorDigest] = badFiles.keys();
  badFiles.set(donorDigest!, new TextEncoder().encode('tampered'));
  archives.set('4711', archive(previous.manifest, badFiles));
  const outCorrupt = join(root, 'out-corrupt');
  await gateQueueRun(
    args.map((v) =>
      v === folder ? join(root, 'history-corrupt') : v === join(root, 'out') ? outCorrupt : v,
    ),
    host,
  );
  assert.deepEqual(lastHistoryResult, { status: 'corrupt', reason: 'tips_unreadable' });

  // Expired donor artifact => missing + visible unverified continuity disclosure in report & JSON.
  expired4711 = true;
  continuityAnswer = { status: 'unverified', reason: 'artifact_expired' };
  const outExpired = join(root, 'out-expired');
  await gateQueueRun(
    args.map((v) =>
      v === folder ? join(root, 'history-expired') : v === join(root, 'out') ? outExpired : v,
    ),
    host,
  );
  assert.deepEqual(lastHistoryResult, { status: 'missing', reason: 'artifact_expired' });
  assert.match(
    readFileSync(join(outExpired, 'report.md'), 'utf8'),
    /History continuity: unverified \(`artifact_expired`\); full store history checked/,
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(outExpired, 'queue-run.json'), 'utf8')).continuity,
    {
      status: 'unverified',
      reason: 'artifact_expired',
    },
  );
  expired4711 = false;
  continuityAnswer = undefined;
});
