import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../src/cli.ts';
import type { DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { previousProcedures } from '../src/procedure.ts';
import { skillFilesFor } from '../src/skills.ts';
import { makeDoctorWorld as makeWorld, type World } from './support/world.ts';

const GUIDE = fileURLToPath(
  new URL('../../../docs/delivery/plan-a-larger-request.md', import.meta.url),
);
const PREVIOUS_SHIP_FIXTURE = fileURLToPath(
  new URL('./support/previous-ship.txt', import.meta.url),
);
const report = (world: World) => JSON.parse(world.lines.at(-1)!) as DoctorReport;
const initAnswer = (world: World) =>
  JSON.parse(world.lines.at(-1)!) as {
    readonly next?: string;
    readonly changed: string[];
    readonly outdated?: string[];
  };

const writeProject = (dir: string) => {
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }) + '\n',
  );
  writeFileSync(join(dir, 'test/demo.test.js'), 'export {};\n');
};

const earlierProcedureBlock = () =>
  `<!-- temrax:start -->\n\n${previousProcedures.at(-1)!}\n\n<!-- temrax:end -->\n`;

const earlierShipSkill = () => {
  const ship = skillFilesFor().find(({ name }) => name === '.agents/skills/temrax-ship/SKILL.md')!;
  return { name: ship.name, text: ship.previous.at(-1)! };
};

test('V1.489: doctor notes older project texts with temrax init without failing, and stays quiet on current or edited texts', async (t) => {
  const world = makeWorld(t);
  const dir = join(world.root, 'project');
  writeProject(dir);

  // Current setup: procedure is current, no older-texts step.
  assert.equal(await run(['init', '--repository', dir], world.host), EXIT.passed);
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(report(world).procedure, 'current');
  assert.equal(
    report(world).operatorSteps.some((step) => /older version/u.test(step)),
    false,
  );

  // Untouched older AGENTS.md (e.g. 1.6.4): procedure is earlier, exit stays 0, one sentence names temrax init.
  const agentsPath = join(dir, 'AGENTS.md');
  const currentAgents = readFileSync(agentsPath, 'utf8');
  writeFileSync(agentsPath, earlierProcedureBlock());
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(report(world).procedure, 'earlier');
  const olderSteps = report(world).operatorSteps.filter((step) => /older version/u.test(step));
  assert.equal(olderSteps.length, 1);
  assert.match(olderSteps[0]!, /temrax init/u);

  // Current AGENTS.md + untouched older SKILL.md: still reports the one sentence without failing.
  writeFileSync(agentsPath, currentAgents);
  const ship = earlierShipSkill();
  const shipPath = join(dir, ship.name);
  const currentShip = readFileSync(shipPath, 'utf8');
  mkdirSync(dirname(shipPath), { recursive: true });
  writeFileSync(shipPath, ship.text);
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(report(world).procedure, 'current');
  assert.equal(
    report(world).operatorSteps.filter((step) => /older version.*temrax init/u.test(step)).length,
    1,
  );

  // User-edited SKILL.md (even alongside an older AGENTS.md): no older-version notice, edits untouched.
  const editedShip = ship.text + '\nCustom project note.\n';
  writeFileSync(agentsPath, earlierProcedureBlock());
  writeFileSync(shipPath, editedShip);
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(
    report(world).operatorSteps.some((step) => /older version/u.test(step)),
    false,
  );
  assert.equal(readFileSync(shipPath, 'utf8'), editedShip);

  // User-edited AGENTS.md: procedure is changed, no older-version notice.
  writeFileSync(shipPath, currentShip);
  const editedAgents = currentAgents.replace('Minimize changes.', 'Custom team rule.');
  writeFileSync(agentsPath, editedAgents);
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(report(world).procedure, 'changed');
  assert.equal(
    report(world).operatorSteps.some((step) => /older version/u.test(step)),
    false,
  );
});

test('V1.489: init after renewal tells the user to review and commit on the default branch before verify check', async (t) => {
  const world = makeWorld(t);
  const dir = join(world.root, 'renew-project');
  writeProject(dir);

  // Fresh init keeps verify check first.
  assert.equal(await run(['init', '--repository', dir], world.host), EXIT.passed);
  assert.match(initAnswer(world).next ?? '', /^Run "temrax verify check"/u);

  // Replace AGENTS.md and SHIP with untouched earlier versions, then renew with init.
  writeFileSync(join(dir, 'AGENTS.md'), earlierProcedureBlock());
  const ship = earlierShipSkill();
  writeFileSync(join(dir, ship.name), ship.text);

  const shown: string[] = [];
  const interactiveHost = {
    ...world.host,
    terminal: () => ({
      show: (text: string) => {
        shown.push(text);
      },
      ask: async () => null,
    }),
  };
  assert.equal(await run(['init', '--repository', dir], interactiveHost), EXIT.passed);
  const renewed = initAnswer(world);
  assert.ok(renewed.changed.includes('AGENTS.md'));
  assert.ok(renewed.changed.includes(ship.name));
  assert.equal(
    renewed.next,
    'Review and commit the renewed files on the default branch, then run "temrax verify check".',
  );
  assert.equal(shown.join('\n').split('\n')[0], renewed.next);

  // Repeat init with nothing left to renew keeps the normal verify check hint.
  assert.equal(await run(['init', '--repository', dir], world.host), EXIT.passed);
  assert.deepEqual(initAnswer(world).changed, []);
  assert.match(initAnswer(world).next ?? '', /^Run "temrax verify check"/u);
});

test('V1.489: doctor does not promise init renewal for a preserved previous SHIP file (doctor -> init -> doctor)', async (t) => {
  const world = makeWorld(t);
  const dir = join(world.root, 'preserved-ship');
  writeProject(dir);
  assert.equal(await run(['init', '--repository', dir], world.host), EXIT.passed);

  const shipName = '.agents/skills/temrax-ship/SKILL.md';
  const shipPath = join(dir, shipName);
  const preserved = readFileSync(PREVIOUS_SHIP_FIXTURE, 'utf8').replaceAll('\r\n', '\n');
  writeFileSync(shipPath, preserved);

  // First doctor: exit 0, no ineffective renewal promise for the preserved file.
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(
    report(world).operatorSteps.some((step) => /older version/u.test(step)),
    false,
  );

  // init preserves the file without changing anything and reports it under outdated.
  assert.equal(await run(['init', '--repository', dir], world.host), EXIT.passed);
  assert.deepEqual(initAnswer(world).changed, []);
  assert.deepEqual(initAnswer(world).outdated, [shipName]);
  assert.equal(readFileSync(shipPath, 'utf8'), preserved);

  // Second doctor stays quiet as well.
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(
    report(world).operatorSteps.some((step) => /older version/u.test(step)),
    false,
  );
});

test('V1.489: guide explains where to add the accepted line in an older plan without one', () => {
  const guide = readFileSync(GUIDE, 'utf8');
  assert.match(
    guide,
    /replace the open box[\s\S]*below the milestone title if an older plan has none[\s\S]*`- \[x\] accepted: <provider>, <commit>, <n> of <m> played`/u,
  );
});
