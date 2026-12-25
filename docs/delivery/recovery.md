For maintainers of Temrax. You do not need this page to use it.

# Recovery

**Stop the affected delivery.** On the pull request (PR), record the base and head commits,
the expected result and the run or refusal that contradicts it. Check the
[stage plan](self-hosting.md#stage-plan) at the base. The required gate blocks on every reason.
Check the [workflow](../../.github/workflows/queue-gate.yml) and CI separately.

The [owner](../../AGENTS.md#owner-decisions) decides whether to use the emergency path.
Record the decision and reason on **one repair PR only**. Keep applicable contracts,
hooks, unaffected checks and [reviews](../../AGENTS.md#project-delivery). Keep product changes
out of a rule or tool PR. Use the [merge queue](merge-queue.md) throughout. If GitHub
is down, prepare locally and wait. Never extend an exception to a second PR.

## Where to start

- **A control blocks a valid change.** Compare its refusal, crash or timeout with the checks
  and review for the same commit pair. Preserve the failing case and correct stale inputs first.
  For a defective required control with an observing mode, the owner can choose a pin return
  or a rule PR lowering just that control to `observing`. For the router, change
  `router.effectLevel` and its `delivery.stages` record in [temrax.config.json](../../temrax.config.json)
  together. Update the stage plan in [self-hosting.md](self-hosting.md#stage-plan) in the same
  PR.
- **A control lets a defect through.** A later test, review or [main audit](../../.github/workflows/main-audit.yml)
  contradicts a pass. Identify the affected commits, stop relying on that pass and alert the
  owner. If a merge turned `main` red, only the fix or revert may land, within 60 minutes
  ([Delivery](../../AGENTS.md#project-delivery)). Isolate the faulty control as above. A real test
  failure is never grounds to lift a CI check.
- **The pin does not start.** If [the starter](../../scripts/pinned-review.ts) refuses before
  review, compare the [pin record](../../temrax.pin.json) at the base with the clean,
  detached checkout. Recreate a damaged [clone and runtime](self-hosting.md#the-pin)
  and repeat the starter's `--check`. If the tool itself is unusable, isolate
  [the replacement](#repairing-the-pin-or-wrapper).

- **CI itself is broken.** A ready head or merge group gets no usable `ci-gate` because the
  workflow, planner or runner failed. Inspect [CI](../../.github/workflows/ci.yml) and its
  `plan` job first. Retry a transient failure. A dropped group needs a fresh enqueue
  ([queue behaviour](../design/queue-gate.md#the-invocation)). If the defect prevents its own repair,
  [isolate the repair PR](#when-ci-cannot-check-its-own-repair).
- **No router runs.** A starter refusal, failed probe or missing verdict leaves a required
  review outstanding. Save the reason from `starter.json` or `result.json`. If the view or its
  omissions are wrong, stop sending and tell the owner immediately. Follow
  [the review steps](#when-no-router-can-review-the-repair).

## When CI cannot check its own repair

First distinguish the two rules in [repository-settings.json](../../.github/repository-settings.json).
The repository ruleset `main` requires the **status check** `ci-gate` from GitHub Actions
(integration `15368`). The organisation ruleset `temrax-queue-gate` separately requires the
**workflow** `.github/workflows/queue-gate.yml` from `refs/heads/main`. Both have empty
`bypass_actors` lists.

Keep the required workflow on main. If the workflow cannot run its own static checks,
stop and tell the owner. A passing status check alone cannot replace that workflow.

For a failure of **CI** itself, only the owner or an agent expressly authorized for this PR by
the owner or an appointed deputy may lift the check. The operator also needs permission to edit
the ruleset. Appointment of a Temrax deputy is **open**. Until then only the owner can delegate.

1. **Freeze submissions.** The architect stops other submissions and verifies that the queue
   is empty. Compare the live `main` ruleset with the file above and save its settings.
   The rule applies to the whole branch. The one-PR limit depends on keeping everyone else out
   of the queue. If that cannot be ensured, stop.
2. **Prove the repair locally.** At the exact repair head, use trusted tools in isolated
   environments to run the commands from [ci.yml](../../.github/workflows/ci.yml). Start with
   `pnpm install --frozen-lockfile`, `pnpm format:check` and `pnpm typecheck`. Every repair needs
   the full Linux suite on both Node lines, Docker, the synthetic suite and the history scans.
   It also needs the full Windows suite and its proof where the base-to-head diff
   [can alter their result](../../scripts/ci/select.ts). Changes to `ci.yml` or `scripts/ci/`
   always can. Include the commands, sanitized output and results in the PR. Stop if any local
   proof is missing or red. Changes to required checks still need a review and an independent
   counter-test.
3. **Name the exception before use.** In **Evidence** of the [PR template](../../.github/pull_request_template.md)
   identify the PR, base and head, failed run, cause, `main` check to be lifted, operator,
   authorizer and restoration plan. Put the decision and its reason under **Owner words**.
   Check public text and use a body file as [AGENTS.md](../../AGENTS.md#project-delivery)
   requires. A changed base or head needs fresh evidence.
4. **Lift only the failed requirement.** In repository [Settings → Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/managing-rulesets-for-a-repository#editing-a-ruleset),
   edit `main`. Temporarily clear **Require status checks to pass** (the `required_status_checks`
   rule has only `ci-gate`) and save. Keep the ruleset active, the PR and merge queue mandatory,
   the organisation workflow required and both bypass lists empty. The JSON file remains the
   target for restoration.
5. **Queue only the recorded head.** Confirm the required workflow passed on that head.
   A new [admission run](../../scripts/ci/queue-rules.ts) fails without the check, and
   [the submit command](../../scripts/checked-gh.ts) still demands green admission. If the
   launcher cannot submit, only the owner may enqueue on GitHub
   after verifying the PR and head. If the queue refuses, stop. Never merge directly.
6. **Restore immediately on landing or abort.** Reinstate the saved `required_status_checks`
   rule with `ci-gate` bound to `15368`. Compare the saved and live rulesets and check the
   effective rules at `GET /repos/temrax/temrax/rules/branches/main`. Record the restoration
   time and result on the PR. Keep submissions frozen on any discrepancy.
7. **Catch up before the next merge.** Match the landed commit to the `head_sha` of the
   [merge group](../design/queue-gate.md#the-invocation). In Actions, open **CI** for that
   `merge_group` and [re-run all jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs#re-running-all-the-jobs-in-a-workflow)
   after restoration. Verify that [ci-gate](../../scripts/ci/gate.ts) and all planned jobs
   passed at that SHA. Also require green **Main audit** at the same SHA, rerunning it if it
   saw the temporary rules. Link both runs and the landed SHA in **Evidence** before resuming
   submissions.

The push to `main` starts the audit of history and rules only. [CI](../../.github/workflows/ci.yml)
has no push trigger. A manual run tests the current main without the history scans, and a PR run
covers only the tests near its change. If no group run can be restarted at the landed commit, the
method of obtaining that missing run is **open** for the owner. Keep merges stopped. Neither
local output nor a run at a different SHA closes the gap.

## Repairing the pin or wrapper

Use one rule PR. When the trusted base selects single-user mode, a nonempty diff can
change the pin, the required queue workflow or direct modules of the active wrapper
under [the repair predicate](../../scripts/queue-gate/v5/repair.ts). Nothing else may
change. A renamed file counts at both paths. Keep docs and configuration changes
separate. Use a known working commit on the first-parent history of main.

The normal launcher and server require a successful lookup showing that the
protected pin lacks the queue command. A working pin judges its replacement.
A missing checkout, failed lookup or crash cannot grant a repair.

Run the normal launcher. The installed workflow checks the subject and the proposed
successor before accepting CI as the repair evidence. It can do this without launching
a broken tool. An ordinary product change, a change of stage or a team base cannot
use this path. Check the repair notice in the main audit and test the replacement
on the next ordinary group. If a required check cannot start, stop. Do not redirect the
organisation workflow to a candidate branch.

## When no router can review the repair

1. Keep ordinary PRs needing review on hold. Follow the [stage plan](self-hosting.md#stage-plan)
   for a retry after the cause clears or another subscription route of the same router.
2. Try the base pin first. For a dedicated emergency repair, use only a working route
   the owner has approved. Check the data release, author independence, review contract
   and exact commit pair. Record failures, verdict and findings under **Evidence**.
   Resolve blockers and majors.

3. If none can run, only the owner's explicit risk acceptance for that repair and commit pair
   can stand in for the missing review. Under **Owner words** quote the owner's statement
   verbatim, with an English translation giving both **“Risk accepted” and the specific reason**.
   Mark the review missing in **Evidence**. This is a text rule and supplies no gate verdict
   ([REQ-GATE-003](../requirements/gate.md)). Without those words the repair waits. All CI and
   queue requirements remain in force.

## Restoring a protection

After a return or a stage reduction, deliver the fix under the ordinary rules. Turn the
incident into a counter-test with an independently specified expected result. Before raising
the stage again, show that test passing at the proposed revision and renewed agreement on
two real PRs. Meet the applicable
[stage requirements](../architecture/adr/0016-self-hosting-and-stages.md#decision) and obtain
the owner's decision. In team mode [REQ-GATE-015](../requirements/gate.md) allows only the
previous good pin under the same protected CI identity. Without one the merge stays blocked.

## Drill plan

The date and choice of isolated drill repository remain **open** for the owner. Run once with
the owner's approval, on a throwaway branch targeting that repository's own `main`. Reproduce
the two rulesets there with the drill repository's workflow identity. Keep production settings
untouched.

1. **No router.** Rehearse a proposed router stage reduction on the branch. Withhold the tool
   clones and external route in the drill environment. Record the starter's `--check` refusal
   and walk through both alternatives without sending data. Show that the repair stops without
   owner words. The owner supplies a drill-only risk statement with a reason. Check the PR
   evidence against the pair, then change the head and reject reuse. Close the drill PR without
   enqueueing and revert the proposed stage change on the branch.
2. **Broken CI.** Restore the review route. On the same branch open a fresh drill PR whose
   diff contains only a CI repair, with normal review evidence.
   Simulate an unavailable check by cancelling the drill PR's `ci.yml` run during `plan`.
   Leave the required workflow running. The owner authorizes the rehearsal, lifts and restores
   the drill check personally and handles any platform enqueue. Exercise the
   [seven CI steps](#when-ci-cannot-check-its-own-repair), including
   the rerun on the landed commit. A cancelled production run calls for a retry.
3. **Measure and close.** Record time to detect each failure and to obtain substitute evidence,
   time without the check, time to green, commit IDs, run links, rules before and after, and the
   number of other PRs admitted (expected zero). Verify the queue is empty and protections match
   before retiring the branch. Record any failed step.
