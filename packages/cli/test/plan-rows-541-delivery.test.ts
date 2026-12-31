import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  baseConfiguration,
  basePlan,
  canonicalText,
  commandStep,
  localEvidenceStore,
  planBinding,
  planScaffold,
  storeFullSelection,
} from '@temrax/verify';
import { checkGreenRecord } from '../../verify/src/green-record.ts';
import {
  temporaryFolder,
  toyContract,
  toyInventory,
  toyProfile,
  toyRepository,
} from '../../verify/test/support/world.ts';
import { run } from '../src/cli.ts';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { type Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { command, commitAll, configuration } from './support/test-command.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('omission details stay local on fresh and reused delivery and both owners run after broadening', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'scoped');
  const starts = () =>
    readFileSync(join(world.world.root, 'starts'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)[0]);
  for (let i = 0; i < 2; i++) {
    const original = hostFor([row]);
    const traffic: string[] = [];
    const host: Host = {
      ...original,
      github: (gh) => {
        const runner = original.github!(gh);
        return {
          run: async (args, input, limit) => {
            traffic.push(JSON.stringify(args), input ? Buffer.from(input).toString('utf8') : '');
            return runner.run(args, input, limit);
          },
        };
      },
    };
    assert.equal(await deliverProject(host, target), EXIT.passed);
    assert.ok(traffic.length > 0);
    assert.doesNotMatch(
      traffic.join('\n'),
      /node-2|skippedCommands|No changed path matched this command/u,
    );
    assert.deepEqual(starts(), ['unit.json']);
  }
  row.head = commitAll(world.work, { 'slow/b.ts': 'export const b = 1;\n' });
  const next = hostFor([row]);
  assert.equal(await deliverProject(next, await project(next, world.work, gitPath())), EXIT.passed);
  assert.deepEqual(starts().slice(1).sort(), ['slow.json', 'unit.json']);
});

test('the gate checks an always-run owner and the exact command body before reading receipts', async (t) => {
  const commands = [command({ name: 'web', paths: ['web/'] }), command({ name: 'smoke' })];
  const repo = toyRepository(t, { 'temrax.config.json': JSON.stringify(configuration(commands)) });
  const base = repo.run('rev-parse', 'HEAD');
  const head = repo.commit({ 'web/a': 'new' });
  const cfg = await baseConfiguration(repo, base);
  const store = { ...repo, ref: cfg.settings.git.approvalRef };
  const journal = temporaryFolder(t, 'gate');
  const evidence = localEvidenceStore(journal);
  const contract = toyContract();
  for (const mode of ['omit', 'alter', 'complete']) {
    const names = mode === 'omit' ? ['web'] : ['smoke', 'web'];
    const groups = names.map((group) => {
      const step = commandStep(group);
      return {
        group,
        steps: [
          mode === 'alter' && group === 'web'
            ? {
                ...step,
                command: { ...step.command, args: ['--report=.temrax/reports/other.json'] },
              }
            : step,
        ],
      };
    });
    const plan = basePlan({
      base,
      configuration: { digest: cfg.digest, unknownPolicy: cfg.settings.verify.unknown },
      adapter: { name: 'command', version: 1 },
      changed: ['web/a'],
      unknown: [],
      groups,
    });
    const binding = planBinding({
      base,
      head,
      tree: repo.run('rev-parse', head + '^{tree}'),
      contract,
      profile: toyProfile,
      basePlan: plan,
    });
    const scaffold = planScaffold({ binding, basePlan: plan, inventory: toyInventory(names) });
    const approval = await storeFullSelection(store, { contract, basePlan: plan, scaffold });
    const green = await evidence.put(
      Buffer.from(
        canonicalText({
          schemaVersion: 1,
          kind: 'green-record',
          binding,
          scaffold: approval,
          approval,
          run: '0'.repeat(32),
          mode: 'required',
          finishedAt: '2026-12-23T20:00:00Z',
          steps: plan.steps.map(({ id }, i) => ({ step: id, record: String(i + 1).repeat(64) })),
        }),
      ),
    );
    const result = await checkGreenRecord({ store, evidence, journal }, green);
    assert.equal(result.outcome, 'invalid');
    assert.equal(result.reason, mode === 'complete' ? 'receipt_broken' : 'unbound_record', mode);
  }
});
