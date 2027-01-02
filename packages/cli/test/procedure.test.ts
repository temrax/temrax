import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { criterionLine, previousProcedures, procedure } from '../src/procedure.ts';
import { skillFiles } from '../src/skills.ts';
import { makeHost } from './support/world.ts';

function withinBudget(text: string, limit = 525) {
  return (text.match(/\S+/gu)?.length ?? 0) <= limit;
}

test('the shared project procedure fits 525 words, including its headings', async (t) => {
  const { root, host } = makeHost(t);
  assert.equal(await run(['init', '--repository', root], host), EXIT.passed);
  const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  const skill = readFileSync(join(root, '.agents/skills/temrax-ship/SKILL.md'), 'utf8');
  assert.ok(skill.includes('temrax image check --from-tests') && withinBudget(skill, 560));
  assert.ok(skill.includes(criterionLine));
  assert.match(text, /Accept milestones independently with `\/temrax-ship M2`/u);
  assert.match(skill, /first open package/u);
  assert.match(skill, /If your provider built any package,\s+stop/u);
  assert.match(
    skill,
    /stop\. State both options below\. Continue only if fresh and the user says single provider\./u,
  );
  assert.match(
    skill,
    /Always say: .*another provider's fresh session\.\nSingle provider\? Fresh session, record "same provider"/u,
  );
  assert.match(skill, /SOURCE\*\.md[\s\S]+Now open the plan/u);
  // SPEC links a request that is already in the repository, so there may be no SOURCE.md.
  assert.match(
    skill,
    /Read only `docs\/plan\/SOURCE\*\.md`, `PLAN\.md`'s `Source:` files, startup/u,
  );
  assert.match(skill, /M2-ACCEPTANCE\.md/u);
  assert.match(skill, /Criterion none: only the plan/u);
  assert.match(skill, /Failures and unplayed cases block acceptance/u);
  assert.match(
    skill,
    /- \[x\] accepted: <provider>, <commit>, <n> of <m> played` \(single provider: `same provider`\)/u,
  );
  assert.match(skill, /Offline remote: refresh before delivery\/acceptance\./u);
  assert.match(
    skill,
    /List IDs\/boxes\/authors: `git grep -hE "\^\(### \|- \\\[\)" <base> -- docs\/plan\/M2\.md` \(`<remote>\/<default>`\/local\); keep `M2\.md` and commit messages closed until played\./u,
  );
  assert.match(skill, /before opening plans, code, tests, reports, commits\./u);
  assert.match(
    skill,
    /Failures and unplayed cases block acceptance; end with next command \(`\/temrax-define <ID>`\)\. User-only check: say what to inspect and answer in `\/temrax-ship M2`\./u,
  );
  assert.match(skill, /tick only `- \[x\] delivered: <provider>`\./u);
  assert.match(skill, /Follow `deliver`'s `next` commands \(unless client-owned\)\./u);
  assert.doesNotMatch(skill, /Main may lag\. Worktree remains\./u);
  assert.match(skill, /\(GitHub: `--pull-request <number>` once open\)/u);
  assert.match(
    skill,
    /Continue its pull request, draft or ready\. Complete missing DEFINE or QA first, then continue\./u,
  );
  const specSkill = readFileSync(join(root, '.agents/skills/temrax-spec/SKILL.md'), 'utf8').replace(
    /\s+/gu,
    ' ',
  );
  assert.match(
    specSkill,
    /Tell the user the next step in a fresh conversation is `\/temrax-define M1`/u,
  );
  assert.match(
    specSkill,
    /On GitHub, run `temrax observe session --role architect --pull-request <number>`/u,
  );
  assert.match(
    specSkill,
    /write the answers into the plan, run the project's documented install and build in a new worktree, and land it like any change\./u,
  );
  const defineSkill = readFileSync(
    join(root, '.agents/skills/temrax-define/SKILL.md'),
    'utf8',
  ).replace(/\s+/gu, ' ');
  assert.match(
    defineSkill,
    /Make the empty order commit first, then write into the plan \(never `git stash`\)\./u,
  );
  assert.match(
    defineSkill,
    /Result names start with a-z and use only a-z, 0-9, - or _ \(1-64 characters, no dots\); expected values are plain single-line text up to 200 characters \(no quotes, line breaks or JSON\)\./u,
  );
  assert.ok(skill.includes('plain 1-line value, no quotes/JSON, <=200 chars'));
  assert.match(
    defineSkill,
    /On GitHub, each time this pull request is open or changed, run `temrax observe session --role architect --pull-request <number>`/u,
  );
  assert.match(
    defineSkill,
    /On GitHub, each time the draft is open or changed, run `temrax observe session --role architect --pull-request <number>`/u,
  );
  assert.match(skill, /last package report M2 unfinished/u);
  assert.ok(skill.includes('lowercase name, e.g. `Criterion empty-order:'));
  assert.ok(skill.includes('temrax review run --request-file <file>'));
  const block = text.match(/<!-- temrax:start -->([\s\S]+)<!-- temrax:end -->/u)?.[1];
  assert.ok(block);
  assert.ok(withinBudget(block));
  assert.equal(criterionLine, 'Criterion <name>: <request> => <value>');
  assert.ok(procedure.includes(criterionLine));
  for (const earlier of previousProcedures) assert.ok(withinBudget(earlier));
  const section = (name: string) =>
    block
      .split('## ' + name + '\n')[1]
      ?.split('## ')[0]
      ?.replace(/\s+/gu, ' ') ?? '';
  assert.doesNotMatch(
    block,
    /model and\s+effort from `agents` in\s+`temrax\.config\.json`, if set/u,
  );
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
  assert.doesNotMatch(ship, /with permission|Read `review\.required`|For each required review/iu);
  let position = 0;
  for (const step of [
    'Open a PR, draft where available, from an empty commit, package ID first.',
    'In that commit\'s message, below line 1, put one line per requested result: `Criterion <name>: <request> => <value>` (`empty-order`-style name; bare `90`, not "the total is 90"; two statements, two lines).',
    'Assert each value, then report the measurement by name, never the expected text (see `temrax deliver --help`).',
    'Push the branch.',
    'Run only affected tests: `temrax deliver` runs all.',
    'Mark drafts ready only on success.',
    '`temrax deliver` from a trusted external installation',
  ]) {
    const start = ship.indexOf(step, position);
    assert.notEqual(start, -1, step);
    position = start + step.length;
  }
  // The sentence must name the commit message so an agent does not place criteria in the PR body,
  // and refusals with next steps must not be halted by "Stop on refusals."
  assert.doesNotMatch(ship, /Below its title,/u);
  assert.ok(ship.includes('Stop on other refusals.'));
  assert.ok(ship.includes('Obtain required acceptance for this head.'));
  assert.ok(section('DEFINE').includes('Start here when the order is clear.'));
  assert.ok(
    skill.includes(
      'Criterion empty-order: an order without items is refused with this message => Order is empty',
    ),
  );
  assert.ok(skill.includes('Copy a message or number the user gave exactly as written.'));
  assert.ok(
    skill.includes(
      'Let the test assert the result, then report the measured value under that name on its last line, never the expected text.',
    ),
  );
  assert.ok(ship.includes('Fix blockers and majors.'));
  assert.equal(ship.match(/temrax review run/gu)?.length, 1);
  assert.ok(ship.includes('Watch the merge and later checks.'));
  // An answer that hands the landing over is no landing, and nobody forces one or merges against user rules.
  assert.match(
    ship,
    /`verified` landed nothing\. If offered, run `next\.merge` once, unless the merge stays with the user\. Report GitHub's answer\. Never force it\./u,
  );
  assert.ok(ship.includes('In a team, start with the authorized contract.'));
  const priority =
    "User prompts override `agents` in `temrax.config.json` for client agents' model and effort.";
  assert.ok(ship.includes(priority));
  assert.equal(
    previousProcedures.at(-2),
    previousProcedures
      .at(-1)!
      .replace('budget, raising `review.rounds`,', 'the agreed budget,')
      .replace('`python3`/`py -3`/`python` `-m venv` (pytest).', '`python3 -m venv` with pytest.'),
  );
  assert.equal(
    previousProcedures.at(-3),
    previousProcedures
      .at(-2)!
      .replace('`empty-order`-style name; bare `90`', 'bare value, e.g. `90`'),
  );
  assert.equal(
    previousProcedures.at(-4),
    previousProcedures
      .at(-3)!
      .replace(
        priority,
        "Take each agent's model and effort from `agents` in `temrax.config.json`, if set.",
      ),
  );
  assert.ok(
    skill.includes(
      'Save client defaults in a separate change with `temrax agents set` and `--client`. Never hand-edit JSON.',
    ),
  );
  assert.ok(ship.includes('Teams follow the configured approval and queue rules.'));
  assert.equal(
    section('Owner decisions').trim(),
    [
      'Ask before spending beyond budget, raising `review.rounds`, releasing, tagging, changing visibility or',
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

test('word 526 crosses the limit even with mixed whitespace', () => {
  const boundary = 'item\titem\r\n'.repeat(262) + 'item';
  assert.ok(withinBudget(boundary));
  assert.equal(withinBudget(boundary + ' extra'), false);
});

test('a delivery gets its worktree beside the project folder, by a command that the text names', async (t) => {
  const { root, host } = makeHost(t);
  assert.equal(await run(['init', '--repository', root], host), EXIT.passed);
  const read = (name: string) => readFileSync(join(root, name), 'utf8').replace(/\s+/gu, ' ');
  const ship = read('AGENTS.md').split('## SHIP ')[1]?.split('## ')[0] ?? '';
  assert.ok(
    ship.includes(
      'Give one delivery its own branch and worktree beside the project folder: fetch target remote if any; `git worktree add --no-track ../<name> -b <branch> <base>` (`<remote>/<default>` or local).',
    ),
    ship,
  );
  // Why not inside, what a client does that may write only in its folder, and one that has a place of its own.
  assert.ok(ship.includes('Inside it, test tools count its tests and Temrax stops.'));
  assert.ok(ship.includes('Without write access beside it, use a branch here.'));
  assert.ok(
    ship.includes(
      "Stay in a worktree your client gave you. Refresh only this delivery's clean worktree from `<base>`; else stop and say why.",
    ),
  );
  assert.ok(ship.includes('Omit credentials, private files and host paths from changes/messages.'));
  assert.ok(ship.includes('Limit follow-ups to fixes.'));
  assert.ok(ship.includes('Keep the main checkout clean.'));
  assert.doesNotMatch(ship, /separate Git worktree/u);
  // The three files of a review are no part of the change either.
  assert.ok(
    ship.includes(
      'Keep `temrax review run` files outside the checkout. Add `--author <family>` if asked.',
    ),
  );
  for (const name of ['spec', 'define'])
    for (const folder of ['.claude', '.agents']) {
      const skill = read(`${folder}/skills/temrax-${name}/SKILL.md`);
      assert.doesNotMatch(skill, /separate worktree/u, `${folder} ${name}`);
      assert.ok(
        skill.includes(
          'Work in a worktree beside the project folder and on its own branch, as SHIP in `AGENTS.md` says.',
        ),
        `${folder} ${name}`,
      );
    }
});

// Two strangers played one milestone: the second wrote the record anew, and the failures were gone.
test('a second acceptance looks for the record before it plays and keeps what stands there', () => {
  const ships = skillFiles.filter(({ name }) => name.endsWith('/temrax-ship/SKILL.md'));
  assert.equal(ships.length, 2);
  for (const { name, text } of ships) {
    const milestone = text.slice(text.indexOf('## M2\n'), text.indexOf('## M2.1\n'));
    let position = 0;
    for (const step of [
      // The record also stands there while repairs are open, and then the repairs come first.
      'Unless asked to replay, ship the first open package. Otherwise:',
      'If `docs/plan/M2-ACCEPTANCE.md` exists, replay only failed and unplayed cases in scope and what repairs touched. Otherwise:',
      'List every requirement and condition',
      'Record commit, provider, date, count played in `docs/plan/M2-ACCEPTANCE.md`.',
      'Append replays; never change earlier observations.',
      'When all latest verdicts hold, mark `- [x] accepted:',
    ]) {
      const start = milestone.replace(/\s+/gu, ' ').indexOf(step, position);
      assert.notEqual(start, -1, `${name}: ${step}`);
      position = start + step.length;
    }
  }
});
