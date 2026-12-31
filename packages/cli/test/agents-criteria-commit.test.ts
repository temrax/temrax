import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { criterionLine } from '../src/procedure.ts';
import { makeProject, runPrinted, verifyOnly } from './support/agents-world.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { deliveries, withInstructions } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath, KEY_VALUE } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

function printedCommands(output: string): string[] {
  const lines = output.split('\n');
  const start = lines.findIndex((line) => line.startsWith('Not in effect yet. To bring '));
  assert.notEqual(start, -1, output);
  const commands: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('  ')) break;
    commands.push(line.slice(2));
  }
  return commands;
}

function prepareMainCheckout(work: string, bare: string, base: string) {
  git(work, ['config', 'user.name', 'Example']);
  git(work, ['config', 'user.email', 'e@example.invalid']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  git(work, ['switch', '-c', 'main', base]);
  git(work, ['remote', 'set-url', 'origin', bare]);
  git(work, ['fetch', '--quiet', 'origin']);
  git(work, ['remote', 'set-head', 'origin', '--auto']);
}

async function applyAgents(
  work: string,
  host: Awaited<ReturnType<typeof setup>>['world']['host'],
  lines: string[],
  args: readonly string[],
) {
  const before = lines.length;
  const exit = await run(['agents', ...args, '--repository', work], {
    ...host,
    environment: { ...host.environment, TEMRAX_OPENAI_API_KEY: KEY_VALUE },
  });
  assert.equal(lines.length, before + 1);
  assert.equal(exit, EXIT.passed, lines.at(-1));
  return lines.at(-1)!;
}

function deliverOnBranch(
  at: Awaited<ReturnType<typeof setup>>,
  branch: string,
): ReturnType<typeof deliveries> {
  const { row, service, target } = at;
  row.branch = branch;
  const expected = `repos/${NAME}/pulls?state=open&per_page=10&head=example-org%3A${encodeURIComponent(branch)}`;
  const baseHost = at.hostFor([row]);
  return deliveries({
    ...at,
    target: { ...target, branch },
    hostFor: () => ({
      ...baseHost,
      github: () => ({
        run: async (args, input, limit) => {
          if (args[0] === 'api' && args[1] === '--hostname' && args[3] === expected) {
            return { exit: 0, stdout: Buffer.from(JSON.stringify([row])) };
          }
          return service.runner.run(args, input, limit);
        },
      }),
    }),
  });
}

test('printed lines of agents apply on a 1.6.0 project deliver without stopping', async (t) => {
  const at = await withInstructions(t);
  const { work, bare, base, host, world } = at.world;
  prepareMainCheckout(work, bare, base);

  const output = await applyAgents(work, host, world.lines, [
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
  ]);
  const commands = printedCommands(output);
  for (const line of commands) {
    if (line.startsWith('git ')) runPrinted(work, line);
  }

  git(work, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
  const { deliver } = deliverOnBranch(at, 'temrax-agents');
  const { exit, answer } = await deliver();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.equal(answer.proof.state, 'open');
  assert.equal(answer.proof.none, 'only Temrax settings');
  assert.deepEqual(answer.proof.criteria, []);
  assert.ok(
    answer.message.startsWith(
      'Checks passed, proof open: no result was named (only Temrax settings). ',
    ),
    answer.message,
  );
  assert.equal(at.service.advances().length, 1);
  assert.deepEqual(commands, [
    'git switch -c temrax-agents',
    'git add temrax.config.json',
    'git commit -m "Set who reviews changes" -m "Criterion none: only Temrax settings" temrax.config.json',
    'git push -u origin temrax-agents',
    'gh pr create --fill',
    'temrax deliver',
  ]);
});

test('older projects without criteria in base AGENTS.md keep their printed lines byte for byte', async (t) => {
  const at = await setup(t, 'pass', false, {
    configText: JSON.stringify(verifyOnly),
    files: {
      ...VERIFIED_PROJECT,
      'AGENTS.md': '# Older project rules without criteria\n',
    },
  });
  const { work, bare, base, host, world } = at.world;
  prepareMainCheckout(work, bare, base);
  // Even when the working tree has criteria instructions, only the base commit decides.
  writeFileSync(join(work, 'AGENTS.md'), `Use \`${criterionLine}\` here.\n`);

  const output = await applyAgents(work, host, world.lines, [
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
  ]);
  const commands = printedCommands(output);
  assert.deepEqual(commands, [
    'git switch -c temrax-agents',
    'git add temrax.config.json',
    'git commit -m "Set who reviews changes" temrax.config.json',
    'git push -u origin temrax-agents',
    'gh pr create --fill',
    'temrax deliver',
  ]);

  git(work, ['checkout', '--', 'AGENTS.md']);
  for (const line of commands) {
    if (line.startsWith('git ')) runPrinted(work, line);
  }
  git(work, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
  const { deliver } = deliverOnBranch(at, 'temrax-agents');
  const { exit, answer } = await deliver();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.equal(answer.proof.state, 'open');
  assert.equal(answer.proof.none, null);
  assert.doesNotMatch(answer.message, /Checks passed, proof open/u);
});

test('agents review and setup commit follow the same base criteria rule across shells', async (t: TestContext) => {
  const project = makeProject(t, verifyOnly);
  const { folder } = project;
  const runGit = (...args: string[]) =>
    execFileSync(
      gitPath(),
      [
        '-C',
        folder,
        '-c',
        'user.name=Example',
        '-c',
        'user.email=e@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );
  runGit('config', 'user.name', 'Example');
  runGit('config', 'user.email', 'e@example.invalid');
  runGit('config', 'commit.gpgsign', 'false');

  // 1. agents review on an older base (no criteria in origin/trunk) keeps its line byte for byte.
  assert.equal(
    (
      await project.run(
        'agents',
        'apply',
        '--setup',
        'review',
        '--writers',
        'claude',
        '--repository',
        folder,
      )
    ).exit,
    EXIT.passed,
  );
  const olderReview = await project.run(
    'agents',
    'review',
    '--written-by',
    'anthropic',
    '--by',
    'openai',
    '--repository',
    folder,
  );
  assert.equal(olderReview.exit, EXIT.passed, olderReview.text);
  assert.equal(
    printedCommands(olderReview.text)[2],
    'git commit -m "Set who reviews changes" temrax.config.json',
  );

  // 2. First setup commit on an older base keeps its line byte for byte, even after init writes AGENTS.md locally.
  rmSync(join(folder, 'temrax.config.json'));
  writeFileSync(join(folder, 'package.json'), '{"name":"toy"}\n');
  runGit('add', '--all');
  runGit('commit', '--quiet', '-m', 'remove config');
  runGit('push', '--quiet', 'origin', 'trunk');
  assert.equal((await project.run('init', '--repository', folder)).exit, EXIT.passed);
  const olderSetup = await project.run(
    'agents',
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
    '--repository',
    folder,
  );
  assert.equal(olderSetup.exit, EXIT.passed, olderSetup.text);
  const olderSetupCommit = printedCommands(olderSetup.text)[1]!;
  assert.match(olderSetupCommit, /^git commit -m "Set up Temrax" /u);
  assert.doesNotMatch(olderSetupCommit, /Criterion none/u);

  // 3. Once origin/trunk holds AGENTS.md with criteria, both setup and agents review include Criterion none.
  runGit('reset', '--quiet', '--hard', 'HEAD');
  runGit('clean', '--quiet', '-dfx');
  writeFileSync(join(folder, 'AGENTS.md'), `Use \`${criterionLine}\` here.\n`);
  runGit('add', 'AGENTS.md');
  runGit('commit', '--quiet', '-m', 'add criteria instructions');
  runGit('push', '--quiet', 'origin', 'trunk');
  assert.equal((await project.run('init', '--repository', folder)).exit, EXIT.passed);
  const criteriaSetup = await project.run(
    'agents',
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
    '--repository',
    folder,
  );
  assert.equal(criteriaSetup.exit, EXIT.passed, criteriaSetup.text);
  const setupCommands = printedCommands(criteriaSetup.text);
  assert.match(
    setupCommands[1]!,
    /^git commit -m "Set up Temrax" -m "Criterion none: only Temrax settings" /u,
  );
  // Execute the printed setup lines through cmd.exe on Windows (or /bin/sh on POSIX).
  runPrinted(folder, setupCommands[0]!, 'cmd');
  runPrinted(folder, setupCommands[1]!, 'cmd');
  const message = runGit('log', '-1', '--format=%B').trim();
  assert.match(message, /^Set up Temrax\r?\n\r?\nCriterion none: only Temrax settings$/u);

  // Push setup to origin/trunk so agents review prints the PR delivery commands on the 1.6.0 base.
  runGit('push', '--quiet', 'origin', 'trunk');
  const criteriaReview = await project.run(
    'agents',
    'review',
    '--written-by',
    'anthropic',
    '--by',
    'openai',
    '--repository',
    folder,
  );
  assert.equal(criteriaReview.exit, EXIT.passed, criteriaReview.text);
  assert.equal(
    printedCommands(criteriaReview.text)[2],
    'git commit -m "Set who reviews changes" -m "Criterion none: only Temrax settings" temrax.config.json',
  );

  // 4. On a feature branch with an unmerged commit ahead of origin/trunk, omit Criterion none
  //    even if a local graft tries to present HEAD as an ancestor of origin/trunk.
  runGit('checkout', '--', 'temrax.config.json');
  runGit('switch', '-c', 'feature/app-work');
  writeFileSync(join(folder, 'app.js'), 'export const value = 1;\n');
  runGit('add', 'app.js');
  runGit('commit', '--quiet', '-m', 'Add application change');
  const featureReview = await project.run(
    'agents',
    'review',
    '--written-by',
    'anthropic',
    '--by',
    'openai',
    '--repository',
    folder,
  );
  assert.equal(featureReview.exit, EXIT.passed, featureReview.text);
  assert.equal(
    printedCommands(featureReview.text)[2],
    'git commit -m "Set who reviews changes" temrax.config.json',
  );
  const baseSha = runGit('rev-parse', 'origin/trunk').trim();
  const featureSha = runGit('rev-parse', 'HEAD').trim();
  writeFileSync(join(folder, '.git', 'info', 'grafts'), `${baseSha} ${featureSha}\n`);
  runGit('checkout', '--', 'temrax.config.json');
  const graftedReview = await project.run(
    'agents',
    'review',
    '--written-by',
    'anthropic',
    '--by',
    'openai',
    '--repository',
    folder,
  );
  assert.equal(graftedReview.exit, EXIT.passed, graftedReview.text);
  assert.equal(
    printedCommands(graftedReview.text)[2],
    'git commit -m "Set who reviews changes" temrax.config.json',
  );
});

test('agents apply on a feature branch with unmerged work omits Criterion none so deliver still asks for criteria', async (t) => {
  const at = await withInstructions(t);
  const { work, bare, base, host, world } = at.world;
  prepareMainCheckout(work, bare, base);

  git(work, ['switch', '-c', 'feature/app-work']);
  writeFileSync(join(work, 'app.mjs'), 'export const ready = true;\n');
  git(work, ['add', 'app.mjs']);
  git(work, ['commit', '--quiet', '-m', 'Add application code without criteria']);

  const output = await applyAgents(work, host, world.lines, [
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
  ]);
  const commands = printedCommands(output);
  assert.deepEqual(commands, [
    'git switch -c temrax-agents',
    'git add temrax.config.json',
    'git commit -m "Set who reviews changes" temrax.config.json',
    'git push -u origin temrax-agents',
    'gh pr create --fill',
    'temrax deliver',
  ]);

  for (const line of commands) {
    if (line.startsWith('git ')) runPrinted(work, line);
  }
  git(work, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
  const { deliver } = deliverOnBranch(at, 'temrax-agents');
  const { exit, answer } = await deliver();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
  assert.equal(answer.outcome, 'blocked');
  assert.equal(answer.stage, 'criteria');
  assert.equal(answer.reason, 'criteria_missing');
  assert.equal(at.service.advances().length, 0);
});
