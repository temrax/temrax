const heading = '## SHIP\n\n';
const work = `Work on one delivery in a separate Git worktree and branch. Keep the main checkout clean.
Open a draft pull request with the package ID first in the title. For one user, the pull
request is the order. In a team, start with the authorized contract.

State who needs the change and how to tell it works. Check existing behavior first.
Test a refusal and the matching valid case. For a protective function, derive the expected
answer independently. Make the smallest change that satisfies the order. Run the affected
tests. Keep credentials, private files and host paths out of changes and public messages.

`;
const ready = 'When ready, push the branch and mark the pull request ready.';

// Reconstruct earlier releases exactly so setup can recognize an untouched block.
const start =
  work +
  `${ready} Read \`review.required\` on the
base. For each required review, use \`temrax review run\` with a fresh read-only reviewer from
a different family than the authors. Fix blockers and majors. Limit any follow-up to those
fixes. List minors in the pull request. Obtain any required acceptance for this head.

`;
const previous = `For one user, fetch the current base and head. Without a queue, include the current base in
the branch and target the same repository's unprotected default branch \`main\`.
On GitHub, run

\`\`\`sh
temrax gate --vcs github --repository <checkout> --repository-name <owner/repo> --pull-request <number> --gh <absolute-path>
\`\`\`

The gate verifies the proposed merge in a clean worktree. If tests need installed tools,
install the project's locked dependencies in the clean head checkout first. Run
\`temrax verify run --repository <checkout> --base <base>\` there, then append
\`--green <digest>\` to the gate command using the passed run's green digest.
`;
const rest = `Teams follow the configured approval and queue rules.
Stop on any refusal. If the base or head changes, refresh both and verify again.
Watch the merge and the checks on main. Fix or revert a broken delivery before shipping more.

## Owner decisions

Ask before spending beyond the agreed budget, releasing, tagging, changing visibility or
protection stages, using an emergency path, adopting outside code or changing a licence.
Ask before adding a dependency unless its licence is clearly compatible. Never bypass checks.

## SPEC

For a broad request, start with the intended outcome and the existing work at a named base.
List each package's ID, user, usable result, acceptance check, prerequisite, source and
boundary or open decision. Account for every promise through a package, demonstrated
behavior or a visible remainder. For “all”, name the set, coverage, exceptions and remaining
work. Recommend the first usable delivery or explain what blocks it. Clarify intent before
changing scope.

## DEFINE

For a public contract or a protective function, write the observable acceptance in the draft
before building. Include the refusal and its valid counterpart. Start here directly when the
order is already clear.`;

const previousProcedure = heading + start + previous + rest;

const originalSetup =
  heading +
  `For single-user setup, inspect the generated files. Commit and push only those files
to an unprotected main with permission. Otherwise use normal review. Never change protections.

` +
  start +
  `For one user on GitHub, include current main. Install locked dependencies in the clean
Node checkout or a trusted external Python environment. Create the latter with
\`venv --copies\`, install pytest there and activate it. Any \`TEMRAX_PYTHON\` must name
its regular interpreter file. From the clean head checkout root run \`temrax deliver\`
with trusted Temrax outside the checkout. It verifies and gates without user input.
` +
  rest;

function withQa(text: string) {
  return (
    text
      .replace(
        '## Owner decisions',
        "A QA plan's expected values are the oracle.\n\n## Owner decisions",
      )
      .replace(
        '## DEFINE',
        'For rows touching a protective function or public contract, name the protective goal or mark it open, and keep acceptance falsifiable.\n\n## DEFINE',
      ) +
    '\nIf the change touches a `qa.required` path, run `temrax qa` on the draft before building and build tests to its plan.'
  );
}

const qaProcedure = withQa(originalSetup);
const npxProcedure = qaProcedure.replace(
  `run \`temrax deliver\`
with trusted Temrax outside the checkout. It verifies and gates without user input.`,
  `run \`temrax deliver\`
from a trusted external installation. With no local copy, use \`npx temrax deliver\`.
Temrax verifies and gates automatically.`,
);

const singleUserProcedure =
  heading +
  `A single user's setup or delivery request authorizes the corresponding steps without another question.
For setup, inspect the generated files. Commit and push only those files to unprotected main.
Otherwise use normal review. Never change protections.

` +
  work +
  `${ready}
For one user on GitHub, include current main. Install locked dependencies.
For Python, activate a trusted external \`venv --copies\` with pytest.
Any \`TEMRAX_PYTHON\` must name its regular interpreter file.
From the clean head checkout root run \`temrax deliver\` from a trusted external installation.
With no local copy, use \`npx temrax deliver\`. Delivery checks required reviews.
Only if delivery reports \`assignment_missing\` for a review role, use \`temrax review run\`
with a fresh read-only reviewer from a different family than the authors.
Fix blockers and majors, then retry delivery. Limit any follow-up to those fixes.
List minors in the pull request. Obtain any required acceptance for this head.
` +
  rest.replace('Stop on any refusal.', 'Stop on any other refusal.');

const firstStable = withQa(singleUserProcedure);

const planning = `## SPEC

For a broad request, plan before building. Keep the plan in \`docs/plan/\`: \`PLAN.md\` names the
outcome, the source and the milestones. Cut milestones along the domain. Each gives a named user
a usable result and names its prerequisite. Account for every promise through a milestone,
existing behavior or a visible remainder. Have the owner confirm the milestones.
Method: \`.agents/skills/temrax-spec/SKILL.md\`.

## DEFINE

For a milestone, list its packages in \`docs/plan/<milestone>.md\` at the current code. Defining
a package may still split it. For a public contract or a protective function, name the
protective goal and write the falsifiable acceptance in the draft before building, with the
refusal and its valid counterpart. Start here when the order is clear.
A delivery ticks its own package in the plan.
Method: \`.agents/skills/temrax-define/SKILL.md\`.
If the change touches a \`qa.required\` path, run \`temrax qa\` on the draft before building and build tests to its plan.`;

const planningProcedure = firstStable.slice(0, firstStable.indexOf('## SPEC')) + planning;

const earlierProcedures = [
  previousProcedure,
  originalSetup,
  qaProcedure,
  npxProcedure,
  firstStable,
  planningProcedure,
];

// Each package adds its own pairs. The whole text keeps to 500 words, so new sentences are paid for with
// shorter ones.
const versionOneOne = [
  [
    `For Python, activate a trusted external \`venv --copies\` with pytest.
Any \`TEMRAX_PYTHON\` must name its regular interpreter file.`,
    `For Python, activate a trusted external \`python3 -m venv\` with pytest.
\`TEMRAX_PYTHON\` must name its interpreter outside the checkout.`,
  ],
  [
    'In a team, start with the authorized contract.\n',
    `In a team, start with the authorized contract.
Take each agent's model and effort from \`agents\` in \`temrax.config.json\`, if set.
`,
  ],
  [
    'Open a draft pull request with the package ID first in the title.',
    // GitHub has no drafts in a private repository of a Free or Pro account.
    'Open a PR, draft where available, from an empty commit, package ID first.',
  ],
  [ready, 'Push the branch. Mark drafts ready only when affected tests pass.'],
  [
    'State who needs the change and how to tell it works.',
    'Identify users and acceptance criteria.',
  ],
  ['the matching valid case', 'its valid counterpart'],
  ['Run the affected\ntests.', 'Run affected\ntests.'],
  ['from a different family than the authors', 'from another family than the authors'],
  ['Limit any follow-up', 'Limit follow-up'],
  ['Obtain any required acceptance', 'Obtain required acceptance'],
  ['only those files to unprotected main.', 'only those files to the unprotected default branch.'],
  ['include current main.', 'include its base.'],
  [
    'If the base or head changes, refresh both and verify again.',
    'Verify again if base or head changes.',
  ],
  [
    'Watch the merge and the checks on main. Fix or revert a broken delivery before shipping more.',
    'Watch the merge and later checks. Fix or revert a broken delivery first.',
  ],
  [
    `For a broad request, plan before building. Keep the plan in \`docs/plan/\`: \`PLAN.md\` names the
outcome, the source and the milestones. Cut milestones along the domain. Each gives a named user
a usable result and names its prerequisite. Account for every promise through a milestone,
existing behavior or a visible remainder. Have the owner confirm the milestones.
`,
    `For a broad request, first write the plan in \`docs/plan/\`: \`PLAN.md\` names outcome, source and
milestones. Cut milestones along the domain, each with a named user, a usable result and its
prerequisite. Account for every promise through a milestone, existing behavior or a visible
remainder. Have the owner confirm the milestones.
`,
  ],
  ['A delivery ticks its own package', 'A delivery ticks its package'],
  // The worktree lies beside the project folder: inside it, a test tool run in the main checkout counts its
  // tests too, and a verification there stops at the folder. A client that has a place of its own keeps it.
  [
    'Work on one delivery in a separate Git worktree and branch. Keep the main checkout clean.',
    `Give one delivery its own branch and worktree beside the project folder:
\`git worktree add ../<name> -b <branch>\`. Inside it, test tools count its tests and Temrax stops.
Without write access beside it, use a branch here. Stay in a worktree your client gave you.
Keep the main checkout clean.`,
  ],
  [
    `Only if delivery reports \`assignment_missing\` for a review role, use \`temrax review run\`
with a fresh read-only reviewer from another family than the authors.`,
    `Only if delivery asks for a review, use \`temrax review run\`,
with \`--author <family>\` if it asks who wrote, its files outside the checkout.`,
  ],
  // An edit of the pull request would end the QA plan that is bound to its text.
  ['List minors in the pull request.', 'List minors in a pull request comment.'],
  // Paid for with what the method files of SPEC and DEFINE and the SHIP command say themselves.
  [
    ' Account for every promise through a milestone, existing behavior or a visible\nremainder.',
    '',
  ],
  [' Defining\na package may still split it. For a public', '\nFor a public'],
  ['A delivery ticks its package in the plan.\n', ''],
  // A wrong interpreter is named by the refusal itself.
  ['`TEMRAX_PYTHON` must name its interpreter outside the checkout.\n', ''],
  [
    'Obtain required acceptance for this head.\n',
    `Obtain required acceptance for this head.
\`verified\` landed nothing. If offered, run \`next.merge\` once. Report GitHub's answer. Never force it.
`,
  ],
  ['For one user, the pull\nrequest is the order.', 'For one user, the PR\nis the order.'],
  ['Make the smallest change that satisfies the order.', 'Make the smallest change needed.'],
  ['out of changes and public messages.', 'out of changes and messages.'],
].reduce((text, [before, after]) => text.replace(before!, after!), planningProcedure);

const sandboxProcedure = versionOneOne.replace(
  `Test a refusal and its valid counterpart. For a protective function, derive the expected
answer independently. Make the smallest change needed. Run affected
tests.`,
  `Test refusals and valid cases. For safeguards, derive expected results independently.
Minimize changes. Run affected tests.
If blocked, request permission for this \`temrax\` command alone outside the sandbox.`,
);

export const criterionLine = 'Criterion <name>: <request> => <value>';

const targetBranchProcedure = sandboxProcedure.replace(
  'For one user on GitHub, include its base.',
  'For one user, include the current target branch.',
);

const criteriaProcedure = [
  ['For setup, inspect', 'Setup: inspect'],
  [
    'Open a PR, draft where available, from an empty commit, package ID first. For one user, the PR\nis the order.',
    `Open a PR, draft where available, from an empty commit, package ID first. In that commit's message, below line 1, put one line per requested result: \`${criterionLine}\` (bare value, e.g. \`90\`, not "the total is 90"; two statements, two lines).\nOne user's PR is the order.`,
  ],
  [
    'Identify users and acceptance criteria. Check existing behavior first.\nTest refusals and valid cases. For safeguards, derive expected results independently.',
    'Check existing behavior.\nTest refusals and valid cases. Assert each value before reporting it under that name (`temrax deliver --help` shows examples). Report what the test measured, never the expected text itself. Derive safeguard expectations independently.',
  ],
  [
    'Keep credentials, private files and host paths out of changes and messages.',
    'Omit credentials, private files and host paths from changes/messages.',
  ],
  ['For one user, include the current target branch.', 'One user: include target branch.'],
  [
    'For Python, activate a trusted external `python3 -m venv` with pytest.',
    'Python: activate trusted external `python3 -m venv` with pytest.',
  ],
  [
    'From the clean head checkout root run `temrax deliver` from a trusted external installation.\nWith no local copy, use `npx temrax deliver`.',
    'From clean head: `temrax deliver` from a trusted external installation (no local copy: `npx temrax deliver`).',
  ],
  ['Limit follow-up to those fixes.', 'Limit follow-ups to fixes.'],
  [
    "`verified` landed nothing. If offered, run `next.merge` once. Report GitHub's answer. Never force it.",
    "`verified` landed nothing. If offered, run `next.merge` once, unless the merge stays with the user. Report GitHub's answer. Never force it.",
  ],
  [
    'Stop on any other refusal. Verify again if base or head changes.',
    'Stop on other refusals. Re-verify if base/head changes.',
  ],
  ['Fix or revert a broken delivery first.', 'Fix/revert broken deliveries first.'],
  [
    'For a broad request, first write the plan in `docs/plan/`: `PLAN.md` names outcome, source and\nmilestones. Cut milestones along the domain, each with a named user, a usable result and its\nprerequisite. Have the owner confirm the milestones.',
    'Broad requests: plan `docs/plan/PLAN.md` (outcome, source, domain milestones: user, result, prerequisite); owner confirms.',
  ],
  [
    'For a milestone, list its packages in `docs/plan/<milestone>.md` at the current code.',
    'List milestone packages in `docs/plan/<milestone>.md` at current code.',
  ],
].reduce((text, [before, after]) => text.replace(before!, after!), targetBranchProcedure);

const promptFirstProcedure = criteriaProcedure.replace(
  "Take each agent's model and effort from `agents` in `temrax.config.json`, if set.",
  "User prompts override `agents` in `temrax.config.json` for client agents' model and effort.",
);

// An agent writes its first criteria before it asks for help, so the form of a name stands here.
const namedCriteriaProcedure = promptFirstProcedure.replace(
  ' (bare value, e.g. `90`,',
  ' (`empty-order`-style name; bare `90`,',
);

// The limit of review rounds is the user's, so it stands among their decisions. Two words pay for two.
// On Windows `python3` is often the Microsoft Store placeholder, so `py -3` and `python` stand beside it.
const procedure164 = [
  ['beyond the agreed budget,', 'beyond budget, raising `review.rounds`,'],
  [
    'Python: activate trusted external `python3 -m venv` with pytest.',
    'Python: activate trusted external `python3`/`py -3`/`python` `-m venv` (pytest).',
  ],
].reduce((text, [before, after]) => text.replace(before!, after!), namedCriteriaProcedure);

export const reviewOrder =
  'With reviews enabled (`temrax agents`), start reviews requested by `temrax review status` alongside tests and await approval before `temrax deliver`.';
// Agents ran the whole suite, and the delivery ran it again.
export const testOrder = 'Run only affected tests: `temrax deliver` runs all.';

const packageProcedure = procedure164
  .replace(
    'Assert each value before reporting it under that name (`temrax deliver --help` shows examples). Report what the test measured, never the expected text itself.',
    'Assert each value, then report the measurement by name, never the expected text (see `temrax deliver --help`).',
  )
  .replace('Minimize changes. Run affected tests.', 'Minimize changes.')
  .replace(
    'Push the branch. Mark drafts ready only when affected tests pass.',
    `Push the branch. ${reviewOrder}
Keep \`temrax review run\` files outside the checkout. Add \`--author <family>\` if asked.
Fix blockers and majors. Limit follow-ups to fixes.
${testOrder} Mark drafts ready only on success.`,
  )
  .replace(
    ` Delivery checks required reviews.
Only if delivery asks for a review, use \`temrax review run\`,
with \`--author <family>\` if it asks who wrote, its files outside the checkout.
Fix blockers and majors, then retry delivery. Limit follow-ups to fixes.`,
    '',
  );

const acceptanceProcedure = packageProcedure
  .replace(
    'If blocked, request permission for this `temrax` command alone outside the sandbox.',
    'Request permission per blocked `temrax` command outside sandbox.',
  )
  .replace(
    "A QA plan's expected values are the oracle.",
    "A QA plan's expected values are the oracle.\nAccept milestones independently with `/temrax-ship M2`.",
  );

export const previousProcedures = [
  ...earlierProcedures,
  acceptanceProcedure,
  // Keep the published versions at the end for upgrade checks.
  packageProcedure,
  versionOneOne,
  sandboxProcedure,
  targetBranchProcedure,
  criteriaProcedure,
  promptFirstProcedure,
  namedCriteriaProcedure,
  procedure164,
];

export const procedure = acceptanceProcedure
  .replace(
    '`git worktree add ../<name> -b <branch>`.',
    'fetch any remote; `git worktree add --no-track ../<name> -b <branch> <base>` (`<remote>/<default>` or local).',
  )
  .replace(
    'Stay in a worktree your client gave you.',
    'Stay in a worktree your client gave you. Existing worktree: include `<base>` first.',
  )
  .replace("One user's PR is the order.", 'One user: PR is order.')
  .replace(
    'Check existing behavior.\nTest refusals and valid cases.',
    'Check behavior; test refusals, valid cases.',
  )
  .replace(
    'Request permission per blocked `temrax` command outside sandbox.',
    'Request unsandboxed permission per blocked `temrax` command.',
  )
  .replace(
    'Omit credentials, private files and host paths from changes/messages.',
    'Omit credentials, private files, host paths.',
  )
  .replace('Limit follow-ups to fixes.', 'Follow-ups fix only.')
  .replace('One user: include target branch.', 'One user: include target.')
  .replace('From clean head:', 'Clean head:')
  .replace('Re-verify if base/head changes.', 'Re-verify on base/head change.')
  .replace('Broad requests: plan `docs/plan/PLAN.md`', 'Broad requests: `docs/plan/PLAN.md`')
  .replace(
    'List milestone packages in `docs/plan/<milestone>.md` at current code.',
    'List packages in `docs/plan/<milestone>.md` at head.',
  );
