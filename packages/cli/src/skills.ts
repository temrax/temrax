import { createHash } from 'node:crypto';
import { criterionLine, reviewOrder, testOrder } from './procedure.ts';

// The commands SPEC, DEFINE and SHIP that `temrax init` installs for coding agents.
const spec162 = `# SPEC: from raw input to milestones

The order is the text or file given with this command. Work in a worktree beside the project folder
and on its own branch, as SHIP in \`AGENTS.md\` says.
Plan only: change nothing outside \`docs/plan/\`, build nothing, and start neither DEFINE nor SHIP.
If \`AGENTS.md\` has no Temrax section, stop and name \`temrax init\`. If its SPEC section still asks
for a list of packages, this file wins.

First run \`temrax observe session --role architect\`. It notes whose work this is, so that its cost has
a name. Without a local copy use \`npx temrax\`. If it answers \`not_marked\`, follow its hint once.
Then go on, whatever it answers.

1. **Keep the source.** Leave out secrets. In a public repository, ask before you store the text;
   without a yes, keep only the plan. Save pasted input word for word as \`docs/plan/SOURCE.md\`,
   later input as \`SOURCE-2.md\` and so on; never overwrite a source. Link files that are already
   in the repository. Read all of it, the plan so far and what the repository does today. Note the
   base commit. Take from the source what the product must do and which priorities it states. Old
   working instructions in it, such as which file to edit, do not bind this run.
   Keep product requirements, priorities and limits. Leave out separate instructions for running
   this session, such as who opens the pull request.
2. **Find the contexts.** Collect the words the source uses for things, people and actions. Then
   ask: Who may decide what? Which rules must hold together? Which fact does one area need from
   another? A context is an area where the words keep one meaning and the rules have one owner. A
   word that changes its meaning is a clue; draw the boundary where the rules differ too. A
   permission role, a screen or a technical layer is no context. Give each context a name, one
   sentence of responsibility and the terms that set it apart. Mark the core: the part this product
   exists for. Where the code already draws a boundary, start from it. If one vocabulary and one
   business area cover everything, write "One context" and go on.
3. **Find what needs what.** Name the smallest fact or capability one part needs from another. Only
   that is a prerequisite, not the whole part it comes from. If two need each other, find the
   smallest result that holds both. A shared page, file or team is no prerequisite.
4. **Cut milestones.** A milestone gives a named user a result they can use and check, inside one
   context or as a thin path through several. An operator is a user too when the result is a
   guarantee that can be checked, such as a restore that works. The first milestone is the
   thinnest path to one decision or action the product exists for. Sample data may support it;
   administration and import of that data come later. Order the rest by prerequisite, then by the
   priorities the source states; say where you inferred the order. A feature that runs through
   every part, such as built-in help, is a milestone of its own only if a user can use it by
   itself. Never cut by layer (database, API, screens) or by team. A milestone usually holds
   several packages. Join neighbors that serve the same users in the same area when each would be
   only one package. A request that fits a handful of packages is one milestone.
5. **Account for everything.** Every promise in the source belongs to a milestone, to behavior
   that already exists (say where), or to the remainder (say why). What the source plans for
   later is a later milestone; its title, user and source are enough for now. Only what the
   source excludes, or names as a mere possibility, goes to the remainder. Rules that bind every
   milestone, such as access, audit, languages, visual style or response times, stand once under
   "For every milestone" and hold from the first action they concern. Where the source says "all"
   of something, name the set, what exists already and what is left out. Add nothing the source
   does not carry. Record each decision that had a real alternative. A decision is the
   owner's if it drops or weakens a promise, adds notable cost or is listed under "Owner
   decisions" in \`AGENTS.md\`.
6. **Write \`docs/plan/PLAN.md\`** in the form below. List no packages. DEFINE lists them for one
   milestone at a time, at the code as it stands then.
7. **Hand over.** Open a draft pull request titled \`PLAN <topic>\` that holds only the plan
   files. Where GitHub refuses a draft, as in a private repository of a Free or Pro account, open
   it as a ready one and go on in the same way. Then run
   \`temrax observe session --role architect --pull-request <number>\` with its number, so that this
   work counts for it, and go on whatever it answers. Show the owner the
   milestones and the owner decisions with your recommendation, then stop. After the owner's yes,
   write the answers into the plan and land it like any change. Next is DEFINE for the first open
   milestone.

When a plan exists, compare the new input with the agreed milestones and with the code. Add
milestones for what is new. Where the input changes an agreed promise, get the owner's yes, then
correct the open entries it touches and those that need them. What is delivered stays as written;
a later change to it gets a new ID. Never renumber: pull requests and commits point to these IDs.
A milestone nobody wants any more keeps its ID and gets the line \`- Dropped: <reason>\`.

    # Plan: <outcome in one sentence>

    Source: <links> · Base: <commit>

    ## Contexts
    - **<Name>** (core): <responsibility>. Terms: <terms>. Needs: <context: capability | nothing>.

    ## For every milestone
    - <rule>: <source>

    ## Milestones
    ### M1 <a user can ...>
    - For: <who>
    - Result: <what they can do or see afterwards>
    - Check: <one observable sentence>
    - Needs: <milestone or existing capability | nothing>
    - Contexts: <names | all>
    - Source: <file, sections>
    - Packages: [M1.md](M1.md)

    ## Decisions
    - <decision>. Rejected: <alternative>, because <reason>. Owner: <yes | no>.

    ## Already there
    - <promise>: <where the product does it today>

    ## Remainder
    - <promise or idea>: <why it is not planned>`;

const define161 = `# DEFINE: from a milestone to packages, from a package to its acceptance

The order is a milestone ID, a package ID or a clear request. Work in a worktree beside the project
folder and on its own branch, as SHIP in \`AGENTS.md\` says. DEFINE ends before building. Look at
the open pull requests first. If your order already has a draft that nobody is building, continue
there. If somebody is building it, stop and say so. If two drafts claim the same package, the
earlier one keeps it. If \`AGENTS.md\` has no Temrax section, stop and name \`temrax init\`.

First run \`temrax observe session --role architect\`. It notes whose work this is, so that its cost has
a name. Without a local copy use \`npx temrax\`. If it answers \`not_marked\`, follow its hint once.
Then go on, whatever it answers.

## A milestone, such as \`M2\`

Read its entry and "For every milestone" in \`docs/plan/PLAN.md\`, the source sections it names and
the code as it is now, with everything earlier milestones delivered. If the entry has only a
title, complete it first. Then write \`docs/plan/M2.md\`.

1. List the packages. Start from a cut the source already gives. A package is the smallest change
   after which a named user can do or check something new. A technical user counts only with a
   named guarantee it can rely on right after the merge. One package is one pull request. If a
   package may hold two results, say so under "Boundary"; its own DEFINE decides.
2. Give each package an ID (\`M2.1\`, \`M2.2\`), the user, the usable result, the acceptance check,
   the prerequisite, the source and the boundary or open decision. Name the existing code it
   extends, so that nothing is built twice. For a public contract or a protective function, name
   what it protects.
3. A prerequisite is the smallest capability that is missing without the other package, or
   something from outside, such as approved data. Packages can run at the same time when neither
   needs the other. Name code that both will change. Ticks in the plan file do not count.
4. Account for every promise of the milestone: a package, existing behavior or the remainder with
   its reason. If the source says "all", name the set, what exists already, what is left out and
   the package that checks the whole set. If the code shows that the milestone itself is cut wrong,
   propose the change to \`PLAN.md\`; it needs the owner's yes when it changes what a user gets.
   Correct the open entries that depended on it. Do not bend the packages around a wrong milestone.
5. Recommend the first package. Write no sizes unless you counted them in the code.
6. Publish the list before you stop; a list that is only in your worktree is lost. If several
   packages start at the same time, or an owner decision is open, land the file first in its own
   pull request, titled \`M2 packages\`. Otherwise open the draft pull request of the first package
   with it; DEFINE and SHIP of that package continue there. Each time this pull request is open or
   changed, run \`temrax observe session --role architect --pull-request <number>\` with its number,
   so that this work counts for it, and go on whatever it answers. Show the list. Ask the owner
   only about owner decisions. Choose routine details such as method names yourself. Do not
   ask for optional preferences.

The list binds the scope, the decisions and the real prerequisites. It does not bind the cut,
the order beyond prerequisites or the wording. A package nobody needs any more keeps its ID and
gets \`- [x] dropped: <reason>\` instead of \`delivered\`.

## A package, such as \`M2.1\`, or a clear request

Read its entry, its milestone, "For every milestone", the decisions and the source sections it
names, then the code. The plan says what is owed, the code says what exists. If the code shows two
results that can be used separately, replace the entry with \`M2.1a\` and \`M2.1b\`, correct "Needs"
and "Order", and go on with the first. A split needs no new order. Open the draft pull request;
with a plan, the package ID stands first in the title. Where GitHub refuses a draft, as in a
private repository of a Free or Pro account, open it as a ready one and go on in the same way.
Write the user, the result and the check into the draft. For a public contract or a protective
function, write the observable acceptance before building: the refusal with its reason and the
nearest valid case. If the change touches a \`qa.required\` path, run \`temrax qa\`. Each time the
draft is open or changed, run
\`temrax observe session --role architect --pull-request <number>\` with its number, so that this
work counts for it, and go on whatever it answers. Show the draft and stop.

A request without a plan needs none. For one user the pull request is the order. A team starts
with its authorized contract.

    # M2 <milestone title>

    Plan: [PLAN.md](PLAN.md) · Base: <commit>

    ### M2.1 <a user can ...>

    - [ ] delivered
    - For: <who>
    - Result: <what they can do or see afterwards>
    - Check: <refusal and valid case, observable>
    - Extends: <existing code; leave the line out if everything is new>
    - Needs: <package, existing capability or outside input | nothing>
    - Source: <file, sections>
    - Boundary: <what is left out, or the open decision>

    ## Order
    First: <ID>. At the same time: <IDs>.

    ## Decisions
    - <decision>. Rejected: <alternative>, because <reason>. Owner: <yes | no>.

    ## Already there and remainder
    - <promise>: <where it exists | why it is not planned>`;

const ship140 = `# SHIP: deliver one package

If \`AGENTS.md\` has no Temrax section, stop and name \`temrax init\`. Follow its SHIP section for the
order given with this command. If the package already has a pull request, draft or ready, continue
there. If it lacks the acceptance or the QA plan that the DEFINE section asks for, do that first.

First run \`temrax observe session --role implementer\`. It notes whose work this is, so that its cost has
a name. Without a local copy use \`npx temrax\`. If it answers \`not_marked\`, follow its hint once.
Then go on, whatever it answers.

Use \`temrax image check --image <file> --expect <claim>\` for a visible risk that assertions cannot cover.
For a QA image demand, have the test record the exact claim and run \`temrax image check --from-tests\` after verification.

If the order is a package from \`docs/plan/\`, read its entry, its milestone, "For every milestone",
the decisions and the source sections it names. In the same pull request, tick \`delivered\` on that
package's own line; change other lines of the plan only for a split. A package is delivered when
its pull request is merged. Where the plan and the default branch disagree about what is delivered or
how the product behaves today, the default branch is right.

On GitHub, \`temrax deliver\` evaluates the checks required for this change and can reuse matching results.
Give the command as long as the tests take, even when it is quiet. Read the outcome.
A queued change is still waiting. Confirm that the pull request has merged before reporting delivery.

In Antigravity, or in any other sandbox, run this after the merge with the repository root
as your working directory. Use \`temrax observe\` for local collection. On GitHub, finish the
background collection with the repository and pull request number using
\`temrax observe --fetch --main refs/remotes/origin/<default branch> --github-repository <owner/repo> --github-pull-request <number>\`.
Then go on, whatever it answers.`;

const spec163 = spec162
  .replace(
    '   files. Where GitHub refuses a draft, as in a private repository of a Free or Pro account, open\n   it as a ready one and go on in the same way. Then run\n',
    '   files. Put the line `Criterion none: only the plan` into its commit message. Where GitHub\n   refuses a draft, as in a private repository of a Free or Pro account, open it as a ready one and\n   go on in the same way. Then run\n',
  )
  .replace(
    'land it like any change. Next is DEFINE for the first open\n   milestone.',
    'land it like any change. While the default\n   branch has no `temrax.config.json`, nothing can land: settle the technology with the owner,\n   commit the smallest project with one running test to the default branch, run `temrax init` there\n   and commit its files. Then bring the branch of the plan up to date and land it. Next is DEFINE\n   for the first open milestone.',
  );

const spec164 = spec163
  .replace(
    '   milestone at a time, at the code as it stands then.\n',
    '   milestone at a time, at the code as it stands then. If the source numbers its points, such as\n   `FR-012`, list all numbers with a search, not from memory, and check that each one stands in the\n   plan, goals included. One without a place goes to the remainder with its reason. Say the count to\n   the owner: `12 of 12 points have a place`.\n',
  )
  .replace(
    'open it as a ready one and\n   go on in the same way. Then run\n',
    'open it as a ready one and\n   go on in the same way. A Git server other than GitHub has no draft for Temrax: push the branch\n   instead, and after the yes land it with `temrax deliver`. Then run\n',
  );

// Two people or orders with the same name are one record until somebody says what tells them apart.
const spec = [
  [
    'Record each decision that had a real alternative. A decision is the\n   owner\'s if it drops or weakens a promise, adds notable cost or is listed under "Owner\n   decisions" in `AGENTS.md`.',
    'Record each decision that had a real alternative. What tells two\n   people, orders or things with the same name apart is one, if the source does not say it. A\n   decision is the owner\'s if it drops or weakens a promise, adds notable cost or is listed under\n   "Owner decisions" in `AGENTS.md`.',
  ],
  [
    ' It notes whose work this is, so that its cost has\na name. Without a local copy use `npx temrax`. If it answers `not_marked`, follow its hint once.\nThen go on, whatever it answers.',
    ' Without a local copy\nuse `npx temrax`. On `not_marked`, follow its hint once. Always go on.',
  ],
  [
    'Then run\n   `temrax observe session --role architect --pull-request <number>` with its number,',
    'On GitHub, run\n   `temrax observe session --role architect --pull-request <number>` with its number,',
  ],
  [
    "After the owner's yes,\n   write the answers into the plan and land it like any change.",
    "After the owner's yes,\n   write the answers into the plan, run the project's documented install and build in a new\n   worktree, and land it like any change.",
  ],
  [
    'Next is DEFINE\n   for the first open milestone.',
    'Tell the user the next step in a fresh conversation is `/temrax-define M1` (the first open\n   milestone).',
  ],
].reduce((text, [before, after]) => text.replace(before!, after!), spec164);

const spec120 = spec162.replace(
  '   Keep product requirements, priorities and limits. Leave out separate instructions for running\n   this session, such as who opens the pull request.\n',
  '',
);
const previousSpec = spec120
  .replace(
    'Work in a worktree beside the project folder\nand on its own branch, as SHIP in `AGENTS.md` says.',
    'Work in a separate worktree and branch.',
  )
  .replace(
    '   files. Where GitHub refuses a draft, as in a private repository of a Free or Pro account, open\n   it as a ready one and go on in the same way. Then run\n   `temrax observe session --role architect --pull-request <number>` with its number, so that this\n   work counts for it, and go on whatever it answers. Show the owner the',
    '   files. Then run `temrax observe session --role architect --pull-request <number>` with its\n   number, so that this work counts for it, and go on whatever it answers. Show the owner the',
  );

const define162 = define161.replace(
  'Show the draft and stop.',
  'Show the draft and stop.\nIf you planned this change as `architect` and now build it yourself, first run `temrax observe session --role implementer`.',
);

const define163 = define162.replace(
  'pull request, titled `M2 packages`. Otherwise',
  'pull request, titled `M2 packages`, with the line `Criterion none: only the plan` in the commit\n   message. Otherwise',
);

// Tests stay green when an output that others read gets a new field, so the draft has to say it.
const define164 = define163
  .replace(
    'Write the user, the result and the check into the draft. For',
    'Write the user, the result and the check into the draft, and what existing output, interface or\ndata changes for whom. For',
  )
  .replace(
    'Otherwise open the draft pull request of the first package\n   with it;',
    'On a Git server other than\n   GitHub push the branch and land the list with `temrax deliver`. Otherwise open the draft pull\n   request of the first package with it;',
  )
  .replace(
    'open it as a ready one and go on in the same way.\nWrite the user',
    'open it as a ready one and go on in the same way.\nOn a Git server other than GitHub the message of the first, empty commit takes the place of the\ndraft. Push the branch.\nWrite the user',
  )
  .replace(
    'Account for every promise of the milestone: a package, existing behavior or the remainder with\n   its reason.',
    'Account for every promise of the milestone and every rule under "For every milestone": a package\n   whose check proves it, existing behavior or the remainder with its reason. A numbered point that\n   stands only under "Source" is not covered.',
  );

const beforeAcceptance = define164.replace(
  'what it protects.',
  `what it protects.
   If the same number, list or state appears in several places (page, table, export, message,
   API), say in one statement of \`Check\` that they agree for the same choice. Name the choice and
   its value (such as team Blue) in that statement, including the date if it is in the past.`,
);

const define = beforeAcceptance
  .replace('    ### M2.1', '    - [ ] accepted\n\n    ### M2.1')
  .replace(
    'Otherwise open the draft pull\n   request of the first package with it;',
    'Otherwise open the draft pull\n   request of the first package with it (after the empty order commit);',
  )
  .replace(
    'Each time this pull request is open or\n   changed, run `temrax observe session --role architect --pull-request <number>`',
    'On GitHub, each time this pull request is open or\n   changed, run `temrax observe session --role architect --pull-request <number>`',
  )
  .replace(
    'Look at\nthe open pull requests first.',
    'Look at\nthe open pull requests first (on another Git server, pushed branches).',
  )
  .replace(
    'If the code shows two\nresults that can be used separately,',
    'Make the empty order commit first, then write into the plan (never `git stash`). If the code shows two\nresults that can be used separately,',
  )
  .replace(
    'On a Git server other than GitHub the message of the first, empty commit takes the place of the\ndraft. Push the branch.',
    'On a Git server other than GitHub the message of the first, empty commit takes the place of the\ndraft. Result names start with a-z and use only a-z, 0-9, - or _ (1-64 characters, no dots); expected values are plain single-line text up to 200 characters (no quotes, line breaks or JSON). Push the branch.',
  )
  .replace(
    'the refusal with its reason and the\nnearest valid case.',
    'the refusal with its reason and the\nnearest valid case. A stand-in for a server refuses in the test what the real one refuses.',
  )
  .replace(
    'Each time the\ndraft is open or changed, run\n`temrax observe session --role architect --pull-request <number>`',
    'On GitHub, each time the\ndraft is open or changed, run\n`temrax observe session --role architect --pull-request <number>`',
  )
  .replace(
    'Show the draft and stop.\nIf you planned this change as `architect` and now build it yourself, first run `temrax observe session --role implementer`.',
    'Show the draft and stop. Tell the user the next step in a fresh conversation is `/temrax-ship <ID>`.\nOnly if you build this change in the same conversation, first run `temrax observe session --role implementer`.',
  );

const define120 = define161.replace(
  ' Choose routine details such as method names yourself. Do not\n   ask for optional preferences.',
  '',
);
const previousDefine = define120
  .replace(
    'Work in a worktree beside the project\nfolder and on its own branch, as SHIP in `AGENTS.md` says. DEFINE ends before building. Look at\nthe open pull requests first. If your order already has a draft that nobody is building, continue\nthere. If somebody is building it, stop and say so. If two drafts claim the same package, the\nearlier one keeps it. If `AGENTS.md` has no Temrax section, stop and name `temrax init`.',
    'Work in a separate worktree and\nbranch. DEFINE ends before building. Look at the open pull requests first. If your order already\nhas a draft that nobody is building, continue there. If somebody is building it, stop and say so.\nIf two drafts claim the same package, the earlier one keeps it. If `AGENTS.md` has no Temrax\nsection, stop and name `temrax init`.',
  )
  .replace(
    'with a plan, the package ID stands first in the title. Where GitHub refuses a draft, as in a\nprivate repository of a Free or Pro account, open it as a ready one and go on in the same way.\nWrite the user, the result and the check into the draft. For a public contract or a protective\nfunction, write the observable acceptance before building: the refusal with its reason and the\nnearest valid case. If the change touches a `qa.required` path, run `temrax qa`. Each time the\ndraft is open or changed, run',
    'with a plan, the package ID stands first in the title. Write the user, the result and the check\ninto the draft. For a public contract or a protective function, write the observable acceptance\nbefore building: the refusal with its reason and the nearest valid case. If the change touches a\n`qa.required` path, run `temrax qa`. Each time the draft is open or changed, run',
  );

const criteriaShip = ship140.replace(
  `On GitHub, \`temrax deliver\` evaluates the checks required for this change and can reuse matching results.
Give the command as long as the tests take, even when it is quiet. Read the outcome.
A queued change is still waiting. Confirm that the pull request has merged before reporting delivery.`,
  `In the first, empty commit, put each requested result on its own line below the title
(\`${criterionLine}\`, e.g. \`Criterion empty-order: an order without items is refused with this message => Order is empty\`;
\`<value>\` is short and measurable—two statements need two lines).
Copy a message or number the user gave exactly as written.
Let the test assert the result, then report the measured value under that name on its last line
(\`temrax deliver\` shows the line for your tool). Report what the test measured, never the expected text itself.
\`temrax deliver\` evaluates the checks required for this change and can
reuse matching results, comparing named criteria against reported values. Give the command as long
as the tests take, even when it is quiet. Read the outcome: \`"outcome": "verified"\` means local
checks passed and nothing merged yet; \`"outcome": "enqueued"\` is still waiting in the queue.
Confirm that the pull request has merged before reporting delivery. If delivery asks for a review,
write the user's request word for word into a file outside the checkout and pass it with
\`temrax review run --request-file <file>\` (it goes to the reviewer's provider under the same data
release).`,
);

const ship161 = criteriaShip.replace(
  'Follow its SHIP section for the\norder given with this command.',
  'Follow its SHIP section.\nSave client defaults in a separate change with `temrax agents set` and `--client`. Never hand-edit JSON.',
);

const ship163 = ship161
  .replace(
    'In the first, empty commit, put each requested result on its own line below the title',
    'In the first, empty commit, list one requested result per line below the title',
  )
  .replace('`, e.g. `Criterion empty-order:', '`, lowercase name, e.g. `Criterion empty-order:');

// A proof at a helper function can hold while the running program breaks the same promise.
const ship164 = [
  [
    'Copy a message or number the user gave exactly as written.\n',
    'Copy a message or number the user gave exactly as written.\nFor a package from the plan, write one line per statement of its `Check`, refusals included, measured in\nthe running program (answer, page, log), not at a helper. To prove absence, first send it through.\n',
  ],
  [
    'If it answers `not_marked`, follow its hint once.\nThen go on, whatever it answers.',
    'On `not_marked`, follow its hint once.\nAlways go on.',
  ],
  [
    'the acceptance or the QA plan that the DEFINE section asks for',
    'the acceptance or QA plan that DEFINE asks for',
  ],
  ['even when it is quiet. Read the outcome:', 'even when quiet.'],
  [
    'never the expected text itself.\n',
    'never the expected text itself.\nName in the pull request which existing output, interface or data changes for whom.\n',
  ],
  [
    ' It notes whose work this is, so that its cost has\na name. Without a local copy use `npx temrax`.',
    ' Without a local copy\nuse `npx temrax`.',
  ],
  [
    'disagree about what is delivered or\nhow the product behaves today, the default branch is right.',
    'disagree, the\ndefault branch is right.',
  ],
  [
    'finish the\nbackground collection with the repository and pull request number using',
    'finish the\nbackground collection with',
  ],
  ['<number>`.\nThen go on, whatever it answers.', '<number>`.'],
].reduce((text, [before, after]) => text.replace(before!, after!), ship163);

// A review that starts after the tests costs a second run of them for every correction.
const packageShip = [
  [
    'Name in the pull request which existing output, interface or data changes for whom.\n',
    `Name in the pull request which existing output, interface or data changes for whom.

${reviewOrder}
For review, save the user's exact request outside the checkout and run
\`temrax review run --request-file <file>\`. The reviewer's provider receives it under the same data release.
${testOrder}
`,
  ],
  [
    ` If delivery asks for a review,
write the user's request word for word into a file outside the checkout and pass it with
\`temrax review run --request-file <file>\` (it goes to the reviewer's provider under the same data
release).`,
    '',
  ],
  [
    `If the order is a package from \`docs/plan/\`, read its entry, its milestone, "For every milestone",
the decisions and the source sections it names. In the same pull request, tick \`delivered\` on that
package's own line; change other lines of the plan only for a split. A package is delivered when
its pull request is merged. Where the plan and the default branch disagree, the
default branch is right.`,
    `For a \`docs/plan/\` package, read its entry, milestone, "For every milestone",
the decisions and source sections it names. In the same PR, tick this package's \`delivered\` box.
Edit other plan lines only for splits. Delivery requires a merged PR.
The default branch overrules the plan.`,
  ],
].reduce((text, [before, after]) => text.replace(before!, after!), ship164);

const ship = `# SHIP: delivery

Follow \`AGENTS.md\` SHIP. Missing? Stop: \`temrax init\`.
Offline remote: refresh before delivery/acceptance.

## M2

List IDs/boxes/authors: \`git grep -hE "^(### |- \\[)" <base> -- docs/plan/M2.md\` (\`<remote>/<default>\`/local); keep \`M2.md\` and commit messages closed until played.
Unless asked to replay, ship the first open package. Otherwise:

Unknown builders? Ask once. If your provider built any package,
stop. State both options below. Continue only if fresh and the user says single provider.

If \`docs/plan/M2-ACCEPTANCE.md\` exists, replay only failed and unplayed cases in scope and what repairs touched. Otherwise:
Passing cannot exclude faults. Read only \`docs/plan/SOURCE*.md\`, \`PLAN.md\`'s \`Source:\` files, startup instructions.
List every requirement and condition before opening plans, code, tests, reports, commits.
Predict results, vary inputs, play via interface, include refusals.
Compare views, totals, exported rows (unfiltered and per filter).
Missing features and discrepancies fail.

Record commit, provider, date, count played in \`docs/plan/M2-ACCEPTANCE.md\`.
Append replays; never change earlier observations.
Per condition: steps, expected, actual (holds, does not hold, could not be played).
Now open the plan. Name exclusions. Only owners drop requirements.
Add an \`M2.md\` package per failure (\`Check\` reproduces it). Fix nothing.
Failures and unplayed cases block acceptance; end with next command (\`/temrax-define <ID>\`). User-only check: say what to inspect and answer in \`/temrax-ship M2\`.
When all latest verdicts hold, mark \`- [x] accepted: <provider>, <commit>, <n> of <m> played\` (single provider: \`same provider\`).
Land with \`Criterion none: only the plan\`.

## M2.1

Run \`temrax observe session --role implementer\` (GitHub: \`--pull-request <number>\` once open); follow \`not_marked\`, continue.
Save client defaults in a separate change with \`temrax agents set\` and \`--client\`. Never hand-edit JSON.
Continue its pull request, draft or ready. Complete missing DEFINE or QA first, then continue.
Other Git servers: continue on the pushed draft branch and land with \`temrax deliver\`.
Read package, milestone, rules, decisions, sources; tick only \`- [x] delivered: <provider>\`.
Name which existing output, interface or data changes for whom.
Write one line per statement of its \`Check\`, refusals included.
\`${criterionLine}\` (lowercase name, e.g. \`Criterion empty-order: an order without items is refused with this message => Order is empty\`; plain 1-line value, no quotes/JSON, <=200 chars).
Copy a message or number the user gave exactly as written. Measure in the running program, not at a helper. To prove absence, first send it through.
Let the test assert the result, then report the measured value under that name on its last line, never the expected text.
Visual risks: \`temrax image check --image <file> --expect <claim>\`. QA: \`temrax image check --from-tests\`.
${reviewOrder}
\`temrax review run --request-file <file>\`.
${testOrder}
Selects checks required for this change and can reuse matching results.
Give the command as long as the tests take.
Confirm that the pull request has merged before reporting delivery.
In Antigravity, or in any other sandbox, run this after the merge with the repository
root as cwd: \`temrax observe\`. On GitHub:
\`temrax observe --fetch --main refs/remotes/origin/<default branch> --github-repository <owner/repo> --github-pull-request <number>\`.
Follow \`deliver\`'s \`next\` commands (unless client-owned). After the last package report M2 unfinished.
Always say: \`/temrax-ship M2\` in another provider's fresh session.
Single provider? Fresh session, record "same provider".`;

const previousShipCurrentBeforeImage = ship140.replace(
  '\n\nUse `temrax image check --image <file> --expect <claim>` for a visible risk that assertions cannot cover.\nFor a QA image demand, have the test record the exact claim and run `temrax image check --from-tests` after verification.',
  '',
);

const previousShipCurrentWithoutMainFlag = previousShipCurrentBeforeImage.replace(
  '--main refs/remotes/origin/<default branch> ',
  '',
);

const previousShipCurrentOnMain = previousShipCurrentBeforeImage.replace(
  'Where the plan and the default branch disagree about what is delivered or\nhow the product behaves today, the default branch is right.',
  'Where the plan and `main` disagree about what is delivered or how the\nproduct behaves today, `main` is right.',
);

const previousShip110 = ship140
  .replace('On GitHub, `temrax deliver` evaluates', '`temrax deliver` evaluates')
  .replace(
    `In Antigravity, or in any other sandbox, run this after the merge with the repository root
as your working directory. Use \`temrax observe\` for local collection. On GitHub, finish the
background collection with the repository and pull request number using
\`temrax observe --fetch --main refs/remotes/origin/<default branch> --github-repository <owner/repo> --github-pull-request <number>\`.`,
    `In Antigravity, or in any other sandbox, run this after the merge with the repository and the pull
request number, and read its answer. The sandbox ends the collection that \`temrax deliver\` starts
in the background:
\`temrax observe --fetch --main refs/remotes/origin/<default branch> --github-repository <owner/repo> --github-pull-request <number>\`.`,
  );

const previousShipBeforeImage = previousShip110.replace(
  '\n\nUse `temrax image check --image <file> --expect <claim>` for a visible risk that assertions cannot cover.\nFor a QA image demand, have the test record the exact claim and run `temrax image check --from-tests` after verification.',
  '',
);

const previousShipWithoutMainFlag = previousShipBeforeImage.replace(
  '--main refs/remotes/origin/<default branch> ',
  '',
);

const previousShipOnMain = previousShipBeforeImage.replace(
  'Where the plan and the default branch disagree about what is delivered or\nhow the product behaves today, the default branch is right.',
  'Where the plan and `main` disagree about what is delivered or how the\nproduct behaves today, `main` is right.',
);

const previousShipOnMainWithoutFlag = previousShipWithoutMainFlag.replace(
  'Where the plan and the default branch disagree about what is delivered or\nhow the product behaves today, the default branch is right.',
  'Where the plan and `main` disagree about what is delivered or how the\nproduct behaves today, `main` is right.',
);

const previousShip = previousShipOnMainWithoutFlag.replace(
  'order given with this command. If the package already has a pull request, draft or ready, continue\nthere. If it lacks the acceptance or the QA plan that the DEFINE section asks for, do that first.',
  'order given with this command. If the package already has a draft pull request, continue there. If\nthe draft lacks the acceptance or the QA plan that the DEFINE section asks for, do that first.',
);

const runs = 'Runs only when the user calls it.';
const commands = [
  [
    'temrax-spec',
    `Turn raw requirements into a milestone plan in docs/plan/. ${runs}`,
    spec,
    // The renewal test reads 1.6.3 from the last entry.
    [spec120, previousSpec, spec162, spec164, spec163],
  ],
  [
    'temrax-define',
    `List the packages of one milestone, or write the acceptance of one package. ${runs}`,
    define,
    // Upgrade fixtures read 1.6.1 from the last entry.
    [define162, define163, define164, beforeAcceptance, define120, previousDefine, define161],
  ],
  [
    'temrax-ship',
    `Check one package with Temrax and follow its delivery. ${runs}`,
    ship,
    [
      // Upgrade fixtures derive pre-1.4 texts from the first entry. Keep its position stable.
      ship140,
      previousShipCurrentBeforeImage,
      previousShipCurrentWithoutMainFlag,
      previousShipCurrentOnMain,
      previousShip110,
      previousShipBeforeImage,
      previousShipWithoutMainFlag,
      previousShipOnMain,
      previousShipOnMainWithoutFlag,
      previousShip,
      packageShip,
      ship164,
      ship163,
      // Upgrade fixtures read 1.6.1 from the last two entries.
      criteriaShip,
      ship161,
    ],
  ],
] as const;

const guard = 'disable-model-invocation: true\n';
const shipDescription = `Package delivery, milestone acceptance. ${runs}`;
const skill = (name: string, description: string, text: string, more = '') =>
  `---\nname: ${name}\ndescription: ${description}\n${more}---\n\n${text}\n`;

// Only this complete generated file may be renewed. A local edit remains a conflict.
export const previousShipFile = skill('temrax-ship', commands[2][1], previousShip, guard);

/**
 * Claude Code reads `.claude/skills`; Codex, Antigravity and most other clients read
 * `.agents/skills`. The field `disable-model-invocation` keeps a command from starting by itself in
 * Claude Code, GitHub Copilot in VS Code, opencode and, as seen with version 1.6.3, Antigravity.
 * Codex has its own file for that. A client that knows neither has the rule in the description.
 */
export function skillFilesFor(yamlIndent = '  ') {
  return commands.flatMap(([name, description, text, earlier]) => [
    {
      name: `.claude/skills/${name}/SKILL.md`,
      text: skill(name, name === 'temrax-ship' ? shipDescription : description, text, guard),
      previous: earlier.map((old) => skill(name, description, old, guard)),
    },
    {
      name: `.agents/skills/${name}/SKILL.md`,
      text: skill(name, name === 'temrax-ship' ? shipDescription : description, text, guard),
      previous: earlier.map((old) => skill(name, description, old, guard)),
    },
    {
      name: `.agents/skills/${name}/agents/openai.yaml`,
      text: `policy:\n${yamlIndent}allow_implicit_invocation: false\n`,
      previous: [] as readonly string[],
    },
  ]);
}

export const skillFiles = skillFilesFor();

// SHA-256 of each complete SKILL.md generated by 89739bca, shared by both client folders.
const earlierSkills = new Map([
  ['temrax-spec', '8d6cfa70619c6c28427d41ba5b2a1dcbefaf17282b2820315d96b6e10c26d6af'],
  ['temrax-define', '2d6a8c82496bc464208136cbba2cc06247de97b5dac23459462b3f47cc22b6a9'],
  ['temrax-ship', 'e1cc9fe28bc5ecfd42146032f84b59918534853f94d506e0e073338239bd3fde'],
]);

export function isEarlierSkill(name: string, previous: string): boolean {
  if (!name.endsWith('/SKILL.md')) return false;
  const expected = earlierSkills.get(name.split('/').at(-2)!);
  if (expected === undefined || (previous.includes('\r\n') && /(?<!\r)\n/u.test(previous)))
    return false;
  const text = previous.replaceAll('\r\n', '\n');
  return createHash('sha256').update(text).digest('hex') === expected;
}
