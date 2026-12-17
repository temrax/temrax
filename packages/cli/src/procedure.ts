const heading = '## SHIP\n\n';
const start = `Work on one delivery in a separate Git worktree and branch. Keep the main checkout clean.
Open a draft pull request with the package ID first in the title. For one user, the pull
request is the order. In a team, start with the authorized contract.

State who needs the change and how to tell it works. Check existing behavior first.
Test a refusal and the matching valid case. For a protective function, derive the expected
answer independently. Make the smallest change that satisfies the order. Run the affected
tests. Keep credentials, private files and host paths out of changes and public messages.

When ready, push the branch and mark the pull request ready. Read \`review.required\` on the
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

export const previousProcedure = heading + start + previous + rest;

export const procedure =
  heading +
  `On first setup in a single-user project, inspect the generated files. Keep unrelated
changes out. With permission to update an unprotected default branch, commit just the
setup files there and push that commit before the first task. Otherwise follow the
project's normal review process for setup. Never change protections.

` +
  start +
  `For one user on GitHub, include the current main branch in the work branch.
Install the project's locked dependencies. For Node, use the clean head checkout.
For Python, activate a trusted project environment outside the checkout with pytest
and the locked dependencies. From the root of the clean head checkout
run \`temrax deliver\` using the trusted installation outside the candidate. Do not
run a copy supplied by the work branch. The command verifies the checkout and sends
the result to the gate. Never ask the user for a digest or a pull request number.
` +
  rest;
