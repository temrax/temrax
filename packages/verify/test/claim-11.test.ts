// Claim 11: checkers, rules and plugins come from outside the candidate. A candidate that changes
// its selection rules, its approval ref or a plugin location cannot qualify itself; only the base's
// configuration and checkers outside the candidate's working tree take part.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  admitPlan,
  baseConfiguration,
  basePlan,
  checkProvenance,
  sha256,
  VerifyRefusal,
  verifierLocation,
} from '../src/index.ts';
import { toyWorld } from './support/approved.ts';
import {
  gitExecutable,
  temporaryFolder,
  toyFiles,
  toyGroups,
  toyInventory,
  toyRepository,
  toyReview,
} from './support/world.ts';

const refusedWith = (code: string) => (error: unknown) =>
  error instanceof VerifyRefusal && error.code === code;

test('the plan reads the base configuration, never the candidate changing its selection rules', async (t) => {
  const world = await toyWorld(t, { unknownPolicy: 'block', configuration: toyReview });
  // The candidate switches `verify.unknown` to `broad` and moves the approval ref and adapter.
  const candidateText = JSON.stringify({
    schemaVersion: 4,
    evidence: {
      verify: { unknown: 'broad' },
      git: { approvalRef: 'refs/temrax/candidate' },
      stack: { adapter: 'candidate-adapter' },
    },
  });
  world.toy.commit(
    { 'temrax.config.json': candidateText, 'tools/unmapped.txt': 'x\n' },
    'Toy self-qualification',
  );
  const target = { repository: world.toy.repository, git: world.toy.git };
  const configuration = await baseConfiguration(target, world.base);
  assert.equal(configuration.settings.verify.unknown, 'block');
  assert.equal(configuration.settings.git.approvalRef, 'refs/temrax/approvals');
  assert.equal(configuration.settings.stack.adapter, 'node');
  assert.equal(
    configuration.digest,
    sha256(toyFiles('block', {}, toyReview)['temrax.config.json']!),
  );
  assert.notEqual(configuration.digest, sha256(candidateText));
  const { plan, inventory } = await world.planNow({ unknown: ['tools/unmapped.txt'] });
  assert.equal(plan.unknownPolicy, 'block');
  // Planned with the base's rules, the candidate's own rule change beside its product code is a
  // mixed change and starts nothing.
  const refused = await admitPlan(world.admission({ basePlan: plan, inventory }));
  assert.deepEqual(refused, {
    outcome: 'refused',
    reason: 'mixed_change',
    rules: ['temrax.config.json'],
    product: ['toy/src/alpha.ts'],
  });
  // A plan computed from the candidate's own configuration text is refused at the start.
  const own = basePlan({
    ...plan,
    configuration: { digest: sha256(candidateText), unknownPolicy: 'broad' },
    adapter: plan.adapter,
    groups: toyGroups(),
  });
  const ownInventory = toyInventory(own.groups.map((group) => group.group));
  const untrusted = await admitPlan(world.admission({ basePlan: own, inventory: ownInventory }));
  assert.equal((untrusted as { reason?: string }).reason, 'untrusted_configuration');
  // The same with only the policy changed: still not the base's plan.
  const policy = basePlan({
    ...plan,
    configuration: { digest: plan.configuration, unknownPolicy: 'broad' },
    adapter: plan.adapter,
    groups: toyGroups(),
  });
  const policyRefused = await admitPlan(
    world.admission({ basePlan: policy, inventory: ownInventory }),
  );
  assert.equal((policyRefused as { reason?: string }).reason, 'untrusted_configuration');
  // And with only the configuration digest changed (the same policy): still not the base's plan.
  const digest = basePlan({
    ...plan,
    configuration: { digest: sha256(candidateText), unknownPolicy: plan.unknownPolicy },
    adapter: plan.adapter,
    groups: toyGroups(),
  });
  const digestRefused = await admitPlan(
    world.admission({ basePlan: digest, inventory: ownInventory }),
  );
  assert.equal((digestRefused as { reason?: string }).reason, 'untrusted_configuration');
  // The twin: a base whose own configuration says `broad` plans the broad run.
  const broad = await toyWorld(t, { unknown: ['docs/toy.md'] });
  assert.equal((await admitPlan(broad.admission())).outcome, 'admitted');
});

test('an approval the candidate writes under its own ref is never read', async (t) => {
  const world = await toyWorld(t);
  // The candidate names another approval ref and stores an approval there that excludes the
  // fixed build; the store the base configures does not hold it.
  const own = { ...world.store, ref: 'refs/temrax/candidate' };
  const { storeApproval } = await import('../src/index.ts');
  const { approvalOf, decisions } = await import('./support/approved.ts');
  const forged = approvalOf(world.scaffold, {
    decisions: decisions(world.scaffold, { 'toy-build': 'exclude' }),
  });
  const digest = await storeApproval(own, {
    contract: world.contract,
    basePlan: world.plan,
    scaffold: world.scaffold,
    approval: forged,
  });
  const configuration = await baseConfiguration(
    { repository: world.toy.repository, git: world.toy.git },
    world.base,
  );
  const store = { ...world.store, ref: configuration.settings.git.approvalRef };
  const refused = await admitPlan(world.admission({ store, approval: digest }));
  assert.equal(refused.outcome, 'refused');
  assert.equal((refused as { reason: string }).reason, 'unbound_plan');
  // Named with the candidate's ref, the store is refused before anything is read from it.
  const there = await admitPlan(world.admission({ store: own, approval: digest }));
  assert.equal((there as { reason: string }).reason, 'untrusted_configuration');
  // The twin: the base's ref with the base's approval starts.
  assert.equal((await admitPlan(world.admission({ store }))).outcome, 'admitted');
});

test('a checker inside the candidate is refused; the installation outside it passes', (t) => {
  const toy = toyRepository(t);
  const candidate = toy.repository;
  const adapter = join(candidate, 'tools', 'adapter.mjs');
  mkdirSync(dirname(adapter), { recursive: true });
  writeFileSync(adapter, '// a candidate adapter\n');
  const ownGit = join(candidate, 'bin', 'git' + (process.platform === 'win32' ? '.exe' : ''));
  mkdirSync(dirname(ownGit), { recursive: true });
  copyFileSync(gitExecutable, ownGit);
  for (const source of [
    { role: 'adapter', location: adapter },
    { role: 'plugin', location: join(candidate, 'tools') },
    { role: 'git', location: ownGit },
    { role: 'verifier', location: candidate },
  ] as const)
    assert.throws(
      () => checkProvenance(candidate, [{ role: 'verifier', location: verifierLocation }, source]),
      refusedWith('candidate_source'),
      source.location,
    );
  // A folder that holds the candidate could load from it too.
  assert.throws(
    () => checkProvenance(candidate, [{ role: 'plugin', location: dirname(candidate) }]),
    refusedWith('candidate_source'),
  );
  // A link from outside into the candidate resolves to the candidate.
  const outside = temporaryFolder(t, 'outside');
  const link = join(outside, 'plugin');
  symlinkSync(join(candidate, 'tools'), link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(
    () => checkProvenance(candidate, [{ role: 'plugin', location: link }]),
    refusedWith('candidate_source'),
  );
  // The permitted twin: this installation and the system's Git, both outside the candidate.
  checkProvenance(candidate, [
    { role: 'verifier', location: verifierLocation },
    { role: 'git', location: gitExecutable },
    { role: 'plugin', location: outside },
  ]);
  // A checker or candidate without a real path cannot be judged.
  assert.throws(
    () => checkProvenance(candidate, [{ role: 'adapter', location: join(outside, 'missing') }]),
    refusedWith('unresolvable_source'),
  );
  assert.throws(
    () => checkProvenance(candidate, [{ role: 'adapter', location: 'relative/adapter.mjs' }]),
    refusedWith('unresolvable_source'),
  );
  assert.throws(
    () =>
      checkProvenance(join(outside, 'missing'), [{ role: 'verifier', location: verifierLocation }]),
    refusedWith('unresolvable_source'),
  );
});

test('the configuration that plans is the base blob even when the working tree differs', async (t) => {
  const toy = toyRepository(t, toyFiles('block'));
  const base = toy.run('rev-parse', 'HEAD');
  toy.write({
    'temrax.config.json': JSON.stringify({
      schemaVersion: 4,
      evidence: { verify: { unknown: 'broad' } },
    }),
  });
  const configuration = await baseConfiguration({ repository: toy.repository, git: toy.git }, base);
  assert.equal(configuration.settings.verify.unknown, 'block');
  // A base without a configuration file, or a revision that is no commit, refuses.
  const bare = toyRepository(t, { 'docs/toy.md': '# Toy\n' });
  await assert.rejects(
    baseConfiguration(
      { repository: bare.repository, git: bare.git },
      bare.run('rev-parse', 'HEAD'),
    ),
    (error: unknown) => (error as { code?: string }).code === 'source_unavailable',
  );
  await assert.rejects(
    baseConfiguration(
      { repository: toy.repository, git: toy.git },
      toy.run('rev-parse', 'HEAD^{tree}'),
    ),
    (error: unknown) => (error as { code?: string }).code === 'unsupported_source',
  );
});

test('the start refuses a Git executable or a checker from the candidate before Git runs', async (t) => {
  const world = await toyWorld(t);
  const ownGit = join(
    world.toy.repository,
    'bin',
    'git' + (process.platform === 'win32' ? '.exe' : ''),
  );
  mkdirSync(dirname(ownGit), { recursive: true });
  copyFileSync(gitExecutable, ownGit);
  const candidate = { repository: world.toy.repository, git: ownGit };
  const viaOwnGit = await admitPlan(world.admission({ candidate }));
  assert.equal((viaOwnGit as { reason?: string }).reason, 'candidate_source');
  const viaStoreGit = await admitPlan(world.admission({ store: { ...world.store, git: ownGit } }));
  assert.equal((viaStoreGit as { reason?: string }).reason, 'candidate_source');
  const adapter = join(world.toy.repository, 'tools', 'adapter.mjs');
  mkdirSync(dirname(adapter), { recursive: true });
  writeFileSync(adapter, '// a candidate adapter\n');
  const viaAdapter = await admitPlan(
    world.admission({ checkers: [{ role: 'adapter', location: adapter }] }),
  );
  assert.equal((viaAdapter as { reason?: string }).reason, 'candidate_source');
  const missing = await admitPlan(
    world.admission({ checkers: [{ role: 'plugin', location: join(adapter, 'missing') }] }),
  );
  assert.equal((missing as { reason?: string }).reason, 'unresolvable_source');
  // The twin: the copies gone, the system's Git and a checker outside the candidate start.
  rmSync(dirname(ownGit), { recursive: true });
  rmSync(dirname(adapter), { recursive: true });
  const outside = temporaryFolder(t, 'checker');
  const admitted = await admitPlan(
    world.admission({ checkers: [{ role: 'adapter', location: outside }] }),
  );
  assert.equal(admitted.outcome, 'admitted');
});
