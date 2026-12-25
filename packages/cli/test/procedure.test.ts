import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeHost } from './support/world.ts';

function withinBudget(text: string) {
  return (text.match(/\S+/gu)?.length ?? 0) <= 500;
}

test('the shared project procedure fits 500 words, including its headings', async (t) => {
  const { root, host } = makeHost(t);
  assert.equal(await run(['init', '--repository', root], host), EXIT.passed);
  const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  const block = text.match(/<!-- temrax:start -->([\s\S]+)<!-- temrax:end -->/u)?.[1];
  assert.ok(block);
  assert.ok(withinBudget(block));
  const section = (name: string) =>
    block
      .split('## ' + name + '\n')[1]
      ?.split('## ')[0]
      ?.replace(/\s+/gu, ' ') ?? '';
  assert.match(block, /model and\s+effort from `agents` in\s+`temrax\.config\.json`, if set/u);
  const ship = section('SHIP');
  assert.match(
    ship,
    /single user's setup or delivery request authorizes the corresponding steps without another question/u,
  );
  assert.match(
    ship,
    /inspect the generated files\. Commit and push only those files to the unprotected default branch\. Otherwise use normal review\. Never change protections\./u,
  );
  // An edit of its text would end the QA plan of the pull request.
  assert.match(ship, /List minors in a pull request comment\./u);
  assert.doesNotMatch(
    ship,
    /with permission|review status|Read `review\.required`|For each required review/iu,
  );
  assert.match(
    ship,
    /push the branch.*mark the pull request ready.*`temrax deliver` from a trusted external installation/u,
  );
  assert.match(
    ship,
    /`temrax deliver`.*Delivery checks required reviews\. Only if delivery asks for a review, use `temrax review run`[^.]*\. Fix blockers and majors, then retry delivery\./u,
  );
  assert.equal(ship.match(/temrax review run/gu)?.length, 1);
  assert.ok(ship.includes('Watch the merge and later checks.'));
  // An answer that hands the landing over is no landing, and nobody forces one.
  assert.match(
    ship,
    /`verified` landed nothing\. If offered, run `next\.merge` once\. Report GitHub's answer\. Never force it\./u,
  );
  assert.ok(ship.includes('In a team, start with the authorized contract.'));
  assert.ok(
    ship.includes(
      "Take each agent's model and effort from `agents` in `temrax.config.json`, if set.",
    ),
  );
  assert.ok(ship.includes('Teams follow the configured approval and queue rules.'));
  assert.equal(
    section('Owner decisions').trim(),
    [
      'Ask before spending beyond the agreed budget, releasing, tagging, changing visibility or',
      'protection stages, using an emergency path, adopting outside code or changing a licence.',
      'Ask before adding a dependency unless its licence is clearly compatible. Never bypass checks.',
    ].join(' '),
  );
  assert.ok(section('SHIP').includes("A QA plan's expected values are the oracle."));
  assert.ok(
    section('DEFINE').includes(
      'For a public contract or a protective function, name the protective goal and write the falsifiable acceptance in the draft before building, with the refusal and its valid counterpart.',
    ),
  );
  for (const name of ['SPEC', 'DEFINE'])
    assert.ok(
      section(name).includes(`Method: \`.agents/skills/temrax-${name.toLowerCase()}/SKILL.md\`.`),
    );
  assert.ok(
    section('DEFINE').includes(
      'If the change touches a `qa.required` path, run `temrax qa` on the draft before building and build tests to its plan.',
    ),
  );
  for (const name of ['SHIP', 'SPEC', 'DEFINE'])
    assert.match(block, new RegExp('^#+ ' + name + '\\b', 'mu'));
});

test('word 501 crosses the limit even with mixed whitespace', () => {
  const boundary = 'item\titem\r\n'.repeat(250);
  assert.ok(withinBudget(boundary));
  assert.equal(withinBudget(boundary + 'extra'), false);
});
