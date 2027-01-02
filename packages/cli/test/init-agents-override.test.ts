// V1.482: warn during setup when AGENTS.override.md hides AGENTS.md from Codex.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { previousProcedures } from '../src/procedure.ts';
import { EXIT } from '../src/outcome.ts';
import { project } from './support/init-project.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('init warns when AGENTS.override.md hides AGENTS.md from Codex and stays quiet without it', async (t) => {
  const base = {
    'go.mod': 'module example.org/x\n',
    'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
  };
  const overridden = project(t, { ...base, 'AGENTS.override.md': '# Local override\n' });
  const { exit, answer } = await overridden.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.ok(
    (answer.notes as string[] | undefined)?.some((note) =>
      /AGENTS\.override\.md takes precedence over AGENTS\.md in Codex/u.test(note),
    ),
    JSON.stringify(answer.notes),
  );
  assert.match(
    overridden.shown(),
    /AGENTS\.override\.md takes precedence over AGENTS\.md in Codex/u,
  );

  assert.match(JSON.stringify(answer.notes), /Copy the Temrax section.*Keep it in AGENTS\.md/u);
  const override = join(overridden.folder, 'AGENTS.override.md');
  const agents = join(overridden.folder, 'AGENTS.md');
  const read = (file: string) => readFileSync(file, 'utf8');
  const installed = read(agents);
  const section = /<!-- temrax:start -->[\s\S]*?<!-- temrax:end -->/u.exec(installed)![0];
  const original = read(override);
  const again = async (copy: string) => {
    const contents = original + '\n' + copy + '\n';
    writeFileSync(override, contents);
    const rerun = await overridden.init();
    assert.equal(rerun.exit, EXIT.passed, JSON.stringify(rerun.answer));
    assert.equal(read(override), contents);
    assert.equal(read(agents), installed);
    return [overridden.shown(), JSON.stringify(rerun.answer.notes ?? [])];
  };
  for (const text of await again(section.replace(/\r?\n/gu, '\r\n')))
    assert.doesNotMatch(text, /AGENTS\.override\.md/u);
  const old = ['<!-- temrax:start -->', previousProcedures.at(-1), '<!-- temrax:end -->'].join(
    '\n',
  );
  for (const text of await again(old)) assert.match(text, /older version.*copy.*AGENTS\.md/u);
  for (const text of await again(section.replace('## SHIP', '## SHIP my changes')))
    assert.match(text, /edited Temrax section/u);

  const plain = project(t, base);
  const control = await plain.init();
  assert.equal(control.exit, EXIT.passed);
  assert.doesNotMatch(plain.shown(), /AGENTS\.override\.md/u);
});
