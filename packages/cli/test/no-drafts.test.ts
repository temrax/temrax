import assert from 'node:assert/strict';
import { test } from 'node:test';
import { skillFiles } from '../src/skills.ts';

// GitHub has no draft pull requests in a private repository of a Free or Pro account.
test('every command that opens a draft says what to do where GitHub has none', () => {
  const opening = [];
  for (const { name, text } of skillFiles) {
    const said = text.replace(/\s+/gu, ' ');
    if (!/\bOpen (?:a|the) draft pull request/u.test(said)) continue;
    opening.push(name);
    assert.ok(
      said.includes(
        'Where GitHub refuses a draft, as in a private repository of a Free or Pro account, open it as a ready one and go on in the same way.',
      ),
      name,
    );
  }
  assert.deepEqual(opening, [
    '.claude/skills/temrax-spec/SKILL.md',
    '.agents/skills/temrax-spec/SKILL.md',
    '.claude/skills/temrax-define/SKILL.md',
    '.agents/skills/temrax-define/SKILL.md',
  ]);
});

test('SHIP continues in the pull request of the package, draft or ready', () => {
  const ships = skillFiles.filter(({ name }) => name.endsWith('temrax-ship/SKILL.md'));
  assert.equal(ships.length, 2);
  for (const { name, text } of ships)
    assert.ok(
      text
        .replace(/\s+/gu, ' ')
        .includes(
          'Continue its pull request, draft or ready. Complete missing DEFINE or QA first,',
        ),
      name,
    );
});
