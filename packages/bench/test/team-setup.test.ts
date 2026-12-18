// The operator supplies the queue decision and approver. No machine default may do so.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, mergeGovernanceSettings, operationSettings } from '@temrax/core/config';
import { copySyntheticSuite, readSyntheticSuite } from '../src/synthetic.ts';
import { shelfGit } from '../src/shelf.ts';

const example = new URL('../../../docs/delivery/team/', import.meta.url);

test('an empty project needs a queue decision and an approver before team delivery', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'team-project-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'example');
  const suite = readSyntheticSuite(fileURLToPath(new URL('../synthetic/', import.meta.url)));
  copySyntheticSuite(suite, project, 'initial');
  const repo = join(project, '.git');
  mkdirSync(repo);
  const git = shelfGit(project, repo);
  git(['init', '--quiet', '--initial-branch=main']);
  assert.equal(git(['rev-list', '--all']), '');

  const config = JSON.parse(readFileSync(new URL('temrax.config.json', example), 'utf8'));
  const override = readFileSync(new URL('override.json', example), 'utf8');
  assert.deepEqual(JSON.parse(override), { schemaVersion: 7 });
  const source = { kind: 'installation', directory: project } as const;
  function load(fields: object) {
    writeFileSync(join(project, 'temrax.config.json'), JSON.stringify(fields));
    return loadConfig({ source, override });
  }
  await assert.rejects(load({ ...config, delivery: undefined }), {
    code: 'team_queue_gate_required',
  });
  await assert.rejects(load({ ...config, mergeGovernance: { approvers: [] } }), {
    code: 'team_approvers_required',
  });
  const resolved = await load(config);
  assert.deepEqual(await loadConfig({ source }), resolved);
  assert.equal(resolved.schemaVersion, 7);
  assert.equal(operationSettings(resolved).mode, 'team');
  assert.equal(resolved.delivery?.stages?.at(-1)?.component, 'queue-gate');
  assert.equal(resolved.delivery?.stages?.at(-1)?.stage, 'required');
  const rules = mergeGovernanceSettings(resolved);
  assert.deepEqual(rules.approvers, ['example-owner']);
  assert.equal(resolved.evidence.verify.effectLevel, 'required');
  assert.equal(rules.verdict.effectLevel, 'required');
  assert.equal(rules.gate.effectLevel, 'required');
});
