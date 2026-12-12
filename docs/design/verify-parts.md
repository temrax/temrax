# Running the confirmed plan in parts

In the [stage 1b queue run](queue-gate.md#trust-boundaries-of-g-and-v), one Node step can occupy
most of V's 30 minutes. The v4 shadow gives each part a separate V job with that same limit.
P still plans one pull request and one contract for base B, head H, group commit Q and tree T
(REQ-VERIFY-019). Only G can publish the decision (REQ-GATE-011). The required v3 workflow stays
in place.

## P selects once

P runs `planServerRun` on the original server plan. Correspondence compares step identities,
so splitting a step before that check would invalidate a confirmation for the same tree.
The selected Node step's members give the complete file list. P reads Q as data. The planner,
adapter and runner come from the verified tool checkout (claim 11).

For one selected `node --test` step alongside independent fixed checks, P uses
[`testParts`](../../scripts/ci/test-parts.ts) from the pin and reads `scripts/ci/linux-times.json`
from B. The [Linux planner](linux-test-parts.md) assigns 30 seconds to an unmeasured file and
models three concurrent files. It tries up to eight parts and chooses the smallest count within
5% of the fastest prediction. The target for the slowest part is about six minutes. If a long
file puts that out of reach, keep the balanced split and report the estimate. Timings never
add or remove files.

P checks that the sorted, nonempty lists cover the original members exactly once. It assigns
typecheck and format once, to part 1. With unusable weights, an unsupported step mix or no valid
split, P schedules the whole selected plan in one part. A refusal to plan still starts nothing.
Once P has published a plan, no job can fall back to a smaller set or choose a different split.

## What the manifests bind

The two [CI records](../../packages/schema/src/ci.ts) get closed version 2 schemas. Readers
check versions, bounds, ordering, uniqueness and content digests before use. Version 1 remains
readable as a single run. A version 1 artifact cannot fill a version 2 part.

- **Plan.** `ci-verify-plan` keeps the original binding, groups and obligations. It adds the
  digest of the base plan for execution and an ordered `parts` array. Each entry names its
  one-based index, execution step IDs and the SHA-256 of the canonical JSON array of sorted
  member paths. The array length gives the part count. Both plans travel under their digests.
  P outputs the digest of the exact manifest bytes and derives the matrix from that manifest.
- **Execution.** For several parts the pinned Node runner builds a qualified command per subset
  with three concurrent files, literal members and a distinct JUnit output. Recompute each
  `stepIdentity` from the actual step. Replace the original step in every group that held it,
  preserving the group's file set, risks, criteria, fixed checks and decisions. V and G check
  that exact expansion against the original. One part uses the original plan unchanged.
- **Run.** `ci-verify-run` binds the repository, workflow ref and commit, run ID, current attempt,
  B, H, Q, T, pull request, pin, P's manifest digest, index, count and file digest. It names the
  execution plan, contract, confirmation, profile, server approval, inventory and assigned steps.
  For several parts it carries step-to-record references and per-file counts from the runner.
  The artifact holds the fresh step records and their dispatches under their byte digests.
  Only a single-part run can supply a green record.

## V runs its assignment

Before candidate code runs, V checks P's digest against P's job output and matches its matrix
entry to the plan. Each job has a separate checkout, no permissions, secrets or shared cache.
The wrapper prepares only the tools needed by the assigned files. Versions and digests match
[CI](../../.github/workflows/ci.yml) and come from the trusted checkout.

- The pinned `needsGitleaks` mapping covers `.githooks/test/`, `scripts/test/bootstrap-hooks.test.ts`
  and `scripts/test/checked-gh.test.ts`. Verify the Linux archive digest before extraction.
  The checked command tests supply their own `gh`.
- Check the runner's `gh` for `scripts/test/pinned-review.test.ts` and npm for the offline
  install in `packages/core/test/packed.test.ts`. Neither test needs a token.
- `packages/cli/test/stack-adapter.test.ts`, `packages/cli/test/synthetic-suite.test.ts` and
  `packages/runner-pytest/test/real-pytest.test.ts` need Python with pytest. Use the trusted
  [wheel hashes](../../.github/python/requirements.txt) and set `TEMRAX_PYTHON` to the virtual
  environment's interpreter.
- For `packages/bench/test/resources-docker.test.ts`, enable `TEMRAX_DOCKER_EVIDENCE` with
  the runner's Docker and the pinned image digest.

P and V bind the same explicit environment, including stable tool locations. Keep setup actions'
incidental PATH changes out of it. Pass only the planned test settings through the queue runner.
A missing required tool stops the part. Skips stay separate from passes.

V checks the contract chain and replans Q. The server approval binds the scaffold of the
expanded plan. All parts admit that full plan with the same pre-run inventory. Node is
`not_listable`. Each V checks growth before dispatch. From the admitted steps it takes exactly
the IDs in its part and runs them through the supervisor. A foreign member, an unqualified
command or a report missing a member fails the part. Keep failing paths and counts even on red.

For several parts, derive one verify run ID from P's manifest digest and the current run ID and
attempt (first 32 hex digits of SHA-256 over the canonical JSON tuple). Each job keeps its own
journal. V stops at receipts, before the after-run growth check, a passed verify result or any
green record. One part retains the existing `verify run` path and both growth checks.

## G joins before green

1. G takes P's manifest by P's output digest and rechecks the subject and confirmation on the
   original plan. A retained P from an earlier attempt can still supply that exact plan. All V
   jobs must run in G's attempt. A partial rerun cannot borrow a previous part.
2. From its own run's artifact list G requires exactly one `temrax-verify-<attempt>-<index>-of-<count>`
   per planned index for this attempt. Check names against contents and each manifest digest
   against the corresponding matrix job output. The workflow fixes the output slot by index.
   Require every job to finish and exactly the named records, each under its own digest.
   Missing, extra, duplicated, unreadable or mismatched evidence leaves verification missing.
3. Rebuild the scaffold and approval with G's own history basis. Check every binding, step class,
   receipt, dispatch, attempt and run ID. Require exactly the assigned steps, fresh and passed.
   Compare reported paths with each subset, recompute the file digests and check the disjoint
   union against the original selection. Reconcile file totals with receipts. Reject overflow,
   failed cases and test steps without a passed case.
4. Recheck pre-run growth. Sum the final receipts once per execution step and call
   `growthAfterRun` on the whole execution plan. Compare each group, test kind and total with
   both the initial and previous [server basis](queue-gate.md#history-retention-and-evidence-import).
   Growth strictly above B's threshold or from zero to positive needs approval. The existing
   missing-basis rule applies. Approval cannot replace missing case evidence (REQ-VERIFY-016).
5. Only then does G write one `green-record` for a multipart run, naming the actual execution
   steps and their receipts. For one part G validates V's green record as before.
   The existing history index keeps the execution plan and its counts.
   The join is internal to G and needs no separate record. A failed join adds no green entry.

**Residual trust.** Candidate code can influence the reports and upload in its own V job.
The per-job digest binds each upload to its slot. It cannot prove what happened inside that
runner. Each part depends on its own isolation. P and G execute no candidate code.

## Calling the three commands

The original calls keep version 1. The matrix uses all three version 2 calls together.

- Add `--parts` to `gate queue-plan`. The answer gives `manifest` (the digest), `parts`
  (the same array as in the manifest) and `slowestMs` for the Node tests, or `null` without
  an estimate. The installed runner carries the Linux calculation so that it never imports
  repository scripts. A test compares it with CI-16.
- Add `--plan-digest D --part I --parts N` to `verify queue-run`, even for N = 1. In the
  order of the assigned part's `tools`, pass one `--part-tool name@version:digest` for each
  verified installation. The wrapper verifies downloads. V matches the installation identities
  against the plan and its own tool policy and checks that the programs are executable.
  The Python identity pins the setup action and interpreter version. The pytest digest covers
  the complete wheel requirements file. The other two digests cover the Linux gitleaks archive
  and the postgres image. The `host` list names additional runner programs.
- Use the same home and original PATH for P and all V jobs. Under that home install
  `.temrax/suite/bin/gitleaks` and `.temrax/suite/venv/bin/{python,pytest}` only where needed.
  The CLI sets the paths and Docker settings for the union of requirements in the plan.
  Each V outputs `part` and `manifest` (the run manifest digest). Its `ran` means its steps
  passed. For a split, `green` stays null.
- Add one `--part-digest I:D` to `gate queue-run` for each V output, in ascending order
  starting at 1, alongside P's `--plan-digest`. Only use outputs from the corresponding
  successful jobs. Missing outputs leave verification unsatisfied.

## Join truth table

Take two passing parts with files `[a, b]` and `[c, d]`, both fixed checks in the first,
60 cases each, a basis of 100 cases in both comparisons and a 20% threshold.
Each row changes only the stated input.

| Input                                             | G's result                    | Permitted twin                                  |
| ------------------------------------------------- | ----------------------------- | ----------------------------------------------- |
| Part 2 missing                                    | Refuse incomplete set         | Supply part 2 from this attempt                 |
| Part 1 twice                                      | Refuse duplicate index        | Supply part 1 once                              |
| Extra part 3                                      | Refuse extra index            | Supply only 1 and 2                             |
| `b` also in part 2                                | Refuse overlap                | Keep `b` only in part 1                         |
| `d` in neither part                               | Refuse gap                    | Restore `d` in part 2                           |
| Part 2 from another plan or attempt               | Refuse foreign evidence       | Same plan digest and current attempt            |
| Part 2 names a different file with the same count | Refuse foreign file           | Use the planned file and its receipt            |
| Format receipt missing                            | Refuse incomplete obligations | One bound format receipt in part 1              |
| Part 2 has a failed test                          | No green record               | Both parts pass with usable reports             |
| 60 + 61 cases, growth unapproved                  | Block growth at 121           | 60 + 60 at the threshold, or 121 with approval  |
| All bindings hold and both parts pass             | Verify once with 120 cases    | Same result with the artifacts in reverse order |
