For maintainers of Temrax. You do not need this page to use it.

# Two developers in the GitHub merge queue

**Maintainer test procedure (not a team setup guide):** This page describes how Temrax's
maintainers test two developers racing in a disposable GitHub merge queue using internal scripts
from this repository (`scripts/checked-gh.ts`, `scripts/pinned-gate.ts`). To use Temrax with your
own GitHub merge queue, see [Temrax with your merge queue](your-merge-queue.md).

This is the live procedure for [claim 12](../requirements/claims.md). Use a disposable
organization repository with its own protected `main`. The test deliberately changes
a head while checks are running. A project in single-user mode with an observing gate
cannot demonstrate enforcement.

## Start an empty team project

Keep a small tools directory outside the project. In that directory run
`npm install --save-exact --ignore-scripts temrax@<version>` with the release
you selected. Keep `package.json` and `package-lock.json` together in version
control. Use `npm ci --ignore-scripts` to hold that version even when another
one is available. Run the installed command from `node_modules/.bin`.

Copy [the example](team/temrax.config.json) to the new project's root.
Replace the example login with an account authorized to approve. Replace the
date and evidence with the team's actual decision after configuring the
required queue workflow below. Commit the configuration on the trusted base
before accepting deliveries. The team preset requires verification, verdicts
and the gate. Omitting the required merge-queue check or the approvers blocks setup.
The [empty override](team/override.json) is optional input for a launcher.
Keep it outside the project. It grants no authority.

To change versions, update the exact dependency and lockfile together in the
tools directory. To roll back, restore both files from the last working
revision, run `npm ci --ignore-scripts`, and check the CLI and the project
before continuing. Leave project history, approvals and protections in place.

The [offline proof](../../scripts/team-setup-proof.ts) takes two trusted local
[pack outputs](releasing.md#tooling) in version order. Run
`node scripts/team-setup-proof.ts <old-directory> <new-directory>` in the
Temrax checkout. It checks the example in a new repository, installs the
first set twice, upgrades, restores the original lock and replays the team
case. The proof uses simulated accounts and local Git.

## Before opening the pull requests

- Check the protected base for `operation.mode: "team"` and a required queue gate.
  Use a squash queue with build concurrency one, one pull request per group, no bypass
  and the [required workflow](../design/queue-gate.md) from the protected base. Check
  the active rules with `temrax doctor --config-dir <protected-base> --vcs github --gh <program> --repository-name <owner/repo>`.
- Use one personal account and a [GitHub App installation](../design/vcs-github.md#github-app-as-a-developer)
  on the test repository. Give the app repository access to contents, pull requests and
  merge queues, plus [Actions read access](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository)
  for admission. Keep the app off the approver list. Keep signing material outside all
  checkouts and runners. Use separate developer sessions and one shared records repository.
- Use the checked commands from the protected checkout. For the person, omit the app
  options. For the app, append `--github-app-id <id> --github-app-key <absolute-file>`
  to each command below. Keep the pair together and omit `--gh`. The locked Temrax version
  configured on the base branch must support app authentication on `gate --preliminary`.

  ```text
  node scripts/checked-gh.ts pr create --draft --head <branch> --base main --title <title> --body-file <file>
  node scripts/checked-gh.ts pr ready <number>
  node scripts/pinned-gate.ts --pull-request <number> --expected-head <head> --repository <records> --contract <file> --tool <pinned-clone>
  ```

  Run these at the draft, ready and submission steps respectively. Record only the
  pull request number and verified platform identity. Keep command lines out of logs.

- Check that the writer and the locked Temrax version on the server both read
  [v3 team reviews](../design/bot-accounts.md) and preserve historical v1 and v2 records. Keep CI
  on GitHub Actions for both developers.

## Run two deliveries

1. Start both branches at the same base. On `codex/team-person` and `codex/team-app`,
   make small changes in disjoint paths under separate authorized contracts. Choose
   changes that leave the other delivery's review view and verification selection intact.
   Each developer opens their own draft through the checked PR client. Save the PR
   numbers and GitHub author logins. Check that the second author is the installation's
   bot and the two logins differ.
2. For each final head H, run the required `temrax review run` with `--vcs github`.
   Select `--gh <program>` for the person and `--github-app-id <id> --github-app-key <absolute-file>`
   for the app. Read the v3 verdict by digest. Compare its repository, pull request, head
   and full `team.account` with GitHub. Check that the report used the same login.
   The architect confirms each predicted merge in a separate session. Use a listed
   approver for any required acceptance. An interactive app attempt must return
   `approver_unlisted` without moving the acceptance ref.
3. Once both ready heads pass admission, submit each through the test project's protected
   gate with its expected head. Submit the second while the first is still in the queue.
   Capture both entry IDs in one queue read, including the waiting second entry. If the
   first has already landed, repeat with fresh deliveries to show actual overlap.
4. Exercise stale publication on the leading entry. After planning and before final
   judgement, push a small follow-up commit on its branch through the normal hooks.
   Capture the displaced group and the new head. A completed stale judgement must show
   `void`, a null decision and no `decision.json`. If GitHub cancels the run, verify
   that the old group did not land and no passing decision was published for it.
   A cancellation alone does not demonstrate the gate's final read.
5. Repeat review, confirmation, admission and submission for the changed head. Track
   any reformed group by its new ID. If transfer fails, obtain fresh evidence against
   the new base before resubmitting. Use the observed queue order for the two landings.

## Reconcile the evidence

For each successful `merge_group` run, save the run ID and attempt, PR, entry, base B,
head H, group Q, tree T, record digests and the final decision from the required job.
Fetch the objects and check these equalities independently.

| Evidence                                       | Expected value                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| Group parent, from `git show -s --format=%P Q` | B alone                                                              |
| Group tree, from `git rev-parse Q^{tree}`      | T, also the output of `git merge-tree --write-tree B H`              |
| Server verification                            | Passed on Q with base B and tree T                                   |
| Final queue read and decision                  | Same entry and H, current on B, passing decision bound to B, H and T |
| GitHub PR merge commit                         | Q, with the second landing based on the first landed Q               |
| Developer records                              | Both distinct platform logins, each on its own final H               |

Check the target history and post-merge audit. Reject a run with a missing binding, a stale
publication or only preliminary green results. Keep credentials, key paths and raw HTTP
traffic out of the evidence. The recorded responses in `github-team.test.ts` and
`review-github.test.ts` exercise the adapter, stored review, preliminary gate and queue reads offline. Only a live merge supplies the landing proof.
The [first live app merge](gaps.md#team-and-review) remains open.
