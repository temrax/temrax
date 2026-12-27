// Compiler identity planning in P and installed launcher binding in V.
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseCiRecord } from '@temrax/schema/ci';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { lockfileOf } from '../../stack-node/test/support/lockfile.ts';
import { cloneAt, compilerStandIn, git, groupCommit, planLine } from './support/gate-queue-plan.ts';
import { queueWorld } from './support/queue-world.ts';
import type { VerifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

test('P names the compiler by identity and runs nothing; V binds the installed one and runs it, or names why not', async (t) => {
  const marks = (world: VerifyWorld) => join(world.root, 'marks');
  // The base requires the type check; the candidate holds a TypeScript configuration, its lockfile,
  // and an install hook and a pnpm hook that would each leave a mark if anything ran them.
  const lockfile = lockfileOf(compilerStandIn('7.0.2', null));
  const world = queueWorld(
    t,
    { schemaVersion: 4, evidence: { stack: { adapter: 'node', checks: ['typecheck'] } } },
    {
      'package.json': JSON.stringify({
        scripts: {
          test: 'node --test "test/*.test.mjs"',
          postinstall: "node -e \"require('node:fs').writeFileSync('post', '')\"",
        },
      }),
      'test/a.test.mjs':
        "import test from 'node:test';\ntest('adds', () => {});\ntest('keeps', () => {});\n",
      '.gitignore': '.temrax/\nnode_modules/\n',
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
      'src/a.ts': 'export const a = 1;\n',
      'pnpm-lock.yaml': lockfile,
      '.pnpmfile.cjs':
        "require('node:fs').writeFileSync('pnpmfile-ran', '');\nmodule.exports = {};\n",
    },
  );
  mkdirSync(marks(world));
  const head = world.candidate;
  const { group } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  // The confirming host has no installed workspace dependencies.
  const planFolder = join(world.root, 'plan');
  assert.equal(
    await run(planLine(world, head, group, planFolder), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  assert.equal(world.line().path, 'correspondence');
  // P's base plan names the type check's compiler by identity, never a launcher path.
  const plan = parseCiRecord(
    readFileSync(join(planFolder, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  const basePlan = parseVerifyRecord(
    readFileSync(join(planFolder, 'evidence', plan.binding.basePlan), 'utf8'),
    'base-plan',
  );
  const typecheck = basePlan.steps.find((step) => step.label === 'typecheck')!;
  assert.match(typecheck.command.tool, /^pkg-[0-9a-f]{48}$/u);
  assert.ok(!typecheck.command.args.some((arg) => arg.includes('node_modules')));
  // P stays clean: no hook of the group commit ran, nothing was installed, no mark anywhere.
  for (const folder of [world.repository, world.root, planFolder])
    for (const mark of ['post', 'pnpmfile-ran'])
      assert.equal(existsSync(join(folder, mark)), false, join(folder, mark));
  assert.deepEqual(readdirSync(marks(world)), []);

  // V installs (here: writes the stand-in and pnpm's record of it) and runs.
  const vRun = (checkout: string, out: string) => [
    'verify',
    'queue-run',
    '--repository',
    checkout,
    '--plan',
    planFolder,
    '--out',
    out,
    '--attempt',
    '1',
    '--git',
    gitPath(),
  ];
  const pristine = join(world.root, 'v-pristine');
  cloneAt(world, pristine, group);
  const installed = (name: string, files: Record<string, string>) => {
    const checkout = join(world.root, name);
    cpSync(pristine, checkout, { recursive: true });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(checkout, path, '..'), { recursive: true });
      writeFileSync(join(checkout, path), text);
    }
    return checkout;
  };
  const ran = join(marks(world), 'tsc-ran');
  const good = installed('v', {
    ...compilerStandIn('7.0.2', ran),
    'node_modules/.pnpm/lock.yaml': lockfile,
  });
  assert.equal(
    await run(vRun(good, join(world.root, 'v-out')), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  // The bound launcher ran: the step's own command, with the project's Node.
  assert.equal(readFileSync(ran, 'utf8'), 'ran');
  // Twins: another installed version, another recorded integrity, no launcher installed. Each
  // leaves the type check unbound: V fails and names why, and nothing ran.
  const other = lockfileOf(compilerStandIn('7.0.2', null)).replace(/sha512-[^}]+/u, 'sha512-AAAA');
  for (const [name, files, outcome] of [
    [
      'v-version',
      { ...compilerStandIn('7.0.1', ran), 'node_modules/.pnpm/lock.yaml': lockfile },
      'version_mismatch',
    ],
    [
      'v-integrity',
      { ...compilerStandIn('7.0.2', ran), 'node_modules/.pnpm/lock.yaml': other },
      'integrity_mismatch',
    ],
    ['v-missing', { 'node_modules/.pnpm/lock.yaml': lockfile }, 'missing'],
  ] as const) {
    rmSync(ran, { force: true });
    const checkout = installed(name, files);
    assert.equal(
      await run(vRun(checkout, join(world.root, `${name}-out`)), world.host),
      EXIT.domainBlocked,
      JSON.stringify(world.line()),
    );
    const answer = world.line();
    assert.equal(answer.outcome, 'failed', name);
    assert.deepEqual(
      answer.run.launchers.map((entry: { outcome: string }) => entry.outcome),
      [outcome],
      JSON.stringify(answer),
    );
    assert.equal(existsSync(ran), false, name);
  }
});
