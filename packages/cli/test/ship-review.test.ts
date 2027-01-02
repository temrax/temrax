import assert from 'node:assert/strict';
import { test } from 'node:test';
import { procedure } from '../src/procedure.ts';
import { skillFiles } from '../src/skills.ts';

test('a missing required review starts alongside tests in both SHIP skills and AGENTS.md', () => {
  const skills = skillFiles.filter(({ name }) => name.endsWith('/temrax-ship/SKILL.md'));
  assert.equal(skills.length, 2);
  for (const { name, text } of [{ name: 'AGENTS.md', text: procedure }, ...skills]) {
    const ship = text.replace(/\s+/gu, ' ');
    assert.ok(
      ship.includes(
        'With reviews enabled (`temrax agents`), start reviews requested by `temrax review status` alongside tests and await approval before `temrax deliver`.',
      ),
      name,
    );
    assert.doesNotMatch(ship, /if delivery asks for a review/iu);
    assert.ok(ship.includes('Run only affected tests: `temrax deliver` runs all.'), name);
    assert.ok(ship.trim().split(' ').length <= (name === 'AGENTS.md' ? 525 : 560), name);
  }
});
