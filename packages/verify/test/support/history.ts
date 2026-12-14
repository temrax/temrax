import { createHash } from 'node:crypto';
import type { CiHistoryRun } from '@temrax/schema/ci';
import type { RecordTips } from '@temrax/schema/governance';

export const BASE = 'b'.repeat(40);
export const TREE = 'c'.repeat(40);
export const REPOSITORY = 'toy-owner/toy-repo';

export function historyArtifact(
  options: { readonly tips?: RecordTips['tips']; readonly manifest?: Partial<CiHistoryRun> } = {},
) {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      kind: 'record-tips',
      repository: REPOSITORY,
      tips: options.tips ?? [],
    }),
  );
  const index = createHash('sha256').update(bytes).digest('hex');
  const manifest: CiHistoryRun = {
    schemaVersion: 1,
    kind: 'ci-history-run',
    repository: REPOSITORY,
    run: { id: '4711', attempt: 1 },
    workflow: {
      ref: 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
      sha: BASE,
    },
    subject: { base: BASE, group: 'e'.repeat(40) },
    index,
    records: [index],
    ...options.manifest,
  };
  return { manifest: JSON.stringify(manifest), files: new Map([[index, bytes]]) };
}
