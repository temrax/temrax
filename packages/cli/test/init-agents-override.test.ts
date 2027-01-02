// V1.482: warn during setup when AGENTS.override.md hides AGENTS.md from Codex.
import assert from 'node:assert/strict';
import test from 'node:test';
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

  const plain = project(t, base);
  const control = await plain.init();
  assert.equal(control.exit, EXIT.passed);
  assert.doesNotMatch(plain.shown(), /AGENTS\.override\.md/u);
});
