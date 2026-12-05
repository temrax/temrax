# Verify (P4) acceptance evidence

Phase P4 delivers verification: the verify records and configuration version 4 in `schema`, the
stack-adapter protocol and the evidence seams in `core`, `@temrax/verify` (base plan, binding,
approval, provenance, mixed-change guard, impact selection, execution with journal and receipts,
reuse, case growth, recheck, aggregate run and marker), the stack adapters `node` and `python` with
the runners `node`, `vitest`, `playwright` and `pytest`, the public synthetic suite, the CI adapter
for GitHub Actions, and the CLI command `verify` with the verify checks of `doctor` and the live
`verify-result` telemetry source. This record collects the P4 evidence at one evidence commit, for
the acceptance of milestone M4.

- **Evidence commit:** `e5b7fd0`, `main` after [M4.11a](https://github.com/temrax/temrax/pull/87).
  Commits after it change only this record, the gap note it closes and the package row. Every run
  below ran at it: the suite, the case files, the counter-tests and the real workload. After it,
  M4.21 put the recheck, the aggregate run and the CI shard job behind `temrax verify` and added the claim 7 cases
  with live results; the claim 7 section names where those ran.
- **CI at the evidence commit:** [run 47525630079](https://github.com/temrax/temrax/actions/runs/47525630079)
  on `main`, all 23 jobs passed.
- **Stage:** verification is not in Temrax's own use at the evidence commit. It enters as
  `observing` with `pin-6` after this acceptance, beside the full suite and never in the path of the
  required checks.
- **Acceptance rule:** every claim P4 owns has its evidence at the stated level; each protective
  claim (2, 3, 4, 11, 18) has green case pairs and its counter-test (Gegenprobe), an oracle written
  independently of the implementation, rerun at the evidence commit; claim 14 has a real run on the
  second stack; the suite is green; each run names its environment; no model verdict replaces a
  point.
- **Row rule:** a row is `passed` only when every part of its acceptance is shown at the evidence
  commit in the environments it names; otherwise `partial`, with the missing part named; `gap` when
  nothing of it is shown. A counter-test counts only when it ran at the evidence commit.

## Environments

Every statement below names one of these. "Windows" alone is never used: the development host and
the hosted Windows Server differ in application control.

| Name                  | What it is                                                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Windows 11 host**   | Windows 11 Home, build 10.0.26300, x64, with **Smart App Control on** and the Code Integrity log readable; Node 24.14.0, Git 2.50.1.windows.1, Python 3.14.3 with pytest 9.2.0 in a virtual environment                   |
| **Windows Server CI** | GitHub-hosted `windows-latest`: Microsoft Windows Server 2025 Datacenter 10.0.26100, image `windows-2025-vs2026` version 20261129.326.1, Node 26.13.1; the suite in eight parts. Smart App Control does not exist there   |
| **Linux CI**          | GitHub-hosted `ubuntu-latest`: Ubuntu 26.04.1 LTS, image `ubuntu-26.04` version 20261129.15.1, Node 24.12.0 and 26.13.1, three parts each; the `synthetic-suite` job with Python and pytest from hash-pinned requirements |

## Suite

| Environment                     | Tests | Passed | Failed | Skipped | Note                                                                 |
| ------------------------------- | ----: | -----: | -----: | ------: | -------------------------------------------------------------------- |
| Windows 11 host (`pnpm test`)   | 2,656 |  2,608 |      0 |      48 | 621 s; with a Python for the synthetic-suite cases (`TEMRAX_PYTHON`) |
| Linux CI, Node 24.12.0          | 2,656 |  2,605 |      0 |      51 | three parts                                                          |
| Linux CI, Node 26.13.1          | 2,656 |  2,605 |      0 |      51 | three parts; plus the offline bench check, 3 of 3                    |
| Windows Server CI, Node 26.13.1 | 2,516 |  2,465 |      0 |      51 | eight parts                                                          |
| Linux CI, `synthetic-suite` job |    13 |     13 |      0 |       0 | the synthetic suite through the `python` adapter and pytest          |
| Linux CI, `release-dry-run`     |     – |      – |      – |       – | the shipped packages' tests against the packed tarballs, passed      |

## Claims at a glance

| Claim | Kind       | Case files at the evidence commit (Windows 11 host)                                              | Counter-test at the evidence commit (Windows 11 host)                                                          | Row                                           |
| ----- | ---------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 2     | protective | `verify/test/claim-2.test.ts` 14 of 14                                                           | `verify/test/claims-2-11-oracle.test.ts` 197 of 197                                                            | partial: team mode                            |
| 3     | protective | `claim-3.test.ts` 6 of 6, `claim-3-inputs.test.ts` 10 of 10, `claim-3-receipts.test.ts` 10 of 10 | `claim-3-oracle.test.ts` 32 of 32, `claim-3-oracle-2.test.ts` 77 of 77                                         | passed as a mechanism; enabled for no adapter |
| 4     | protective | `claim-4.test.ts` 31 of 31                                                                       | `claim-4-oracle.test.ts` 231 of 231; a seeded defect on a real Vitest graph, 6 of 6 scenarios as named by hand | passed                                        |
| 11    | protective | `verify/test/claim-11.test.ts` 5 of 5, `cli/test/stack-arguments.test.ts` 2 of 2                 | `claims-2-11-oracle.test.ts` (above)                                                                           | partial: team mode                            |
| 14    | capability | `bench/test/synthetic-suite.test.ts` 8 of 8, `cli/test/synthetic-suite.test.ts` 3 of 3           | hand inventory of the synthetic suite                                                                          | passed                                        |
| 18    | protective | `verify/test/claim-18.test.ts` 7 of 7; runner files below                                        | `verify/test/claim-18-oracle.test.ts` 59 of 59                                                                 | passed                                        |

Each file ran alone on the Windows 11 host, one after the other, with no failure and nothing
skipped (a Python was given for the synthetic-suite files). The same files ran in the suite on
Linux CI and Windows Server CI at the evidence commit with no failure.

## Claim 2 (protective): a stale or unbound plan starts nothing

The approval binds head, tree, base, package, contract, environment profile and base plan; the start
rule (`admitPlan`) recomputes them from the candidate as it is.

- **Case pairs** (`claim-2.test.ts`, 14 of 14): the correctly bound and approved plan starts with
  every group it runs; a candidate changed after approval is stale and, re-approved, starts; a
  changed base, profile, contract or package is stale while the approved values start; a changed
  base plan or case inventory is stale; no approval, or one the store does not hold, starts
  nothing; a dirty working tree or a base that is no ancestor starts nothing; a fixed obligation, a
  risk class of the contract and, under `verify.unknown` `broad`, every group of an unknown mapping
  cannot be deselected, each beside the twin that runs it and starts; under `block` an unknown
  mapping starts nothing even fully approved; every group needs exactly one decision; evidence must
  name an existing non-blank line of a versioned file; a mixed change or an incomplete layout
  starts nothing; a team approval is refused (`unsupported_mode`).
- **Counter-test** (`claims-2-11-oracle.test.ts`, 197 of 197): every expectation written by hand
  from the requirements, the record contracts and the package README, nothing from the sources.
- **Uncovered deviation:** a criterion test that no group holds blocks the plan as `uncovered`
  (`claim-4.test.ts`, "a criterion test no group holds blocks as uncovered").
- **Unbound green run:** a green record applies only to its own head or that head merged onto the
  base, never to a commit on top of it (`verify/test/recheck.test.ts`, in the suite).
- **Through the command:** `temrax verify run` under an approval digest the store does not hold is
  `blocked` `unbound_plan`, recorded, and exits 1 under `required`
  (`cli/test/verify.test.ts`, in the suite).
- **Missing:** team approval from the implementer's session. Team mode is not part of this release;
  the start rule refuses every team approval.

## Claim 3 (protective): reuse only for identical effective inputs

**Implemented, shown with a demonstration grant, enabled for no adapter.** Reuse needs a tier-3
grant (adapter, version and the digest of bench acceptance evidence) from protected installation
configuration. No such configuration and no bench acceptance evidence exist in this release. So
`temrax verify run` asks for reuse without a grant and every obligation runs fresh
(`tier_unqualified`), which every real run below shows, and `temrax doctor` reports `verify.reuse`
`not_run` `no_grant`. The case files and the counter-test use an invented grant, a mechanism
demonstration and not bench evidence.

- **Case pairs** (26 cases in three files): the execution witness is the test's own slot API,
  which counts every command a hold is asked to run, apart from the journal and the records. Each
  refusal beside its eligible twin that is reused without a fresh execution mark: no grant or a
  grant of another adapter or version, one byte changed anywhere in the tree or in an untracked
  file, a changed output, a link out of the checkout, a newer overlapping failure, an incomplete
  receipt, another host, same-name obligations with other members, a changed step body or adapter,
  a retry, an unreadable journal, resume from the named run only.
- **Counter-test** (`claim-3-oracle.test.ts` 32 of 32, `claim-3-oracle-2.test.ts` 77 of 77):
  written from the contract texts alone; expected states and fakes in
  `verify/test/support/claim-3-oracle.ts`; grant states, bytes, ignored files, inputs that move
  while the command runs, newer failures, retries, receipts, names, hosts, outputs, resume, records,
  ancestry, profiles and journals.

## Claim 4 (protective): impact selection misses no failure in the mandatory set

- **Case pairs** (`claim-4.test.ts`, 31 of 31): a change reaches its tests through the test graph;
  a selection error (unmapped path, failed or foreign graph, adapter refusal) is `UNKNOWN` and
  never empty or narrower; the clean mapped twin runs the narrowed selection.
- **Counter-test** (`claim-4-oracle.test.ts`, 231 of 231): every expected value written by hand from
  the requirements, records and design notes, never from the implementation; with claim 8 at the
  test-graph boundary and the graph cache.
- **Seeded defect, failing tests named by hand** (Windows 11 host, rerun at the evidence commit):
  an invented shop project with Vitest 4.1.10, four modules and four test files; the defect makes
  rounding floor instead of round in the shared money module. Named by hand from the arithmetic
  before any run: the cart, money and tax tests fail, the greeting test passes. The test graph is
  Vitest's own module graph of the bound tree, produced by a harness that asks Vitest itself (no
  graph producer ships in this release), through `planChange` with the graph cache.

  | Scenario                                        | Selection                         | Selected tests   | Failed in the selected run | Failed in a full run |
  | ----------------------------------------------- | --------------------------------- | ---------------- | -------------------------- | -------------------- |
  | seeded defect                                   | complete, narrowed                | cart, money, tax | cart, money, tax           | cart, money, tax     |
  | the same candidate again (graph from the cache) | complete, narrowed                | cart, money, tax | cart, money, tax           | cart, money, tax     |
  | twin: a comment in the greeting module          | complete, narrowed                | greeting         | none                       | none                 |
  | a change of the runner's configuration path     | complete, whole                   | all four         | none                       | none                 |
  | an unmapped file beside the defect              | `unknown` (`unmapped`), whole     | all four         | cart, money, tax           | cart, money, tax     |
  | a graph of another runner version               | `unknown` (`graph_failed`), whole | all four         | cart, money, tax           | cart, money, tax     |

  The failing tests named by hand are exactly the failures of the full run, and every one is
  selected: no failure in the mandatory set is missed.

- Temrax's own use is tier 1: no test-graph source is installed, so `temrax verify` plans the whole
  suite and never narrows.

## Claim 11 (protective): checkers, rules and plugins come from outside the candidate

- **Case pairs** (`claim-11.test.ts`, 5 of 5; `cli/test/stack-arguments.test.ts`, 2 of 2): a
  candidate that changes its selection rules, its approval ref or a plugin location cannot qualify
  itself; only the base's configuration and checkers outside the candidate's working tree take
  part; the adapter process receives the base's check kinds in exactly one fixed argument form.
- **Counter-test** (`claims-2-11-oracle.test.ts`, above): provenance refusals with this
  installation, the adapter, a plugin or Git inside the candidate, each refused before Git runs.
- **Through the command** (`cli/test/verify.test.ts`, in the suite): a candidate whose own
  configuration asks for an observing run and a lint check is planned with the base's rules
  (required, no check) and refused at admission as a mixed change; check kinds the configured
  adapter has no part for are refused, never dropped; a repository Git configuration that could
  steer Git stops the plan before Git reads anything else.
- **Missing:** the team-mode part (the server's own plan). Not part of this release.

## Claim 14 (capability): the core supports a second stack

`temrax verify` on the public synthetic suite (three packages, a hand inventory of 14, 20 and 13
cases), with the `python` adapter and pytest, a plan without Playwright, on the Windows 11 host at
the evidence commit:

| Step                         | Result                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `plan`                       | adapter `python` version 1, one group `pytest`, selection `complete`; no Playwright step (the adapter has only pytest)           |
| `approve`                    | single-user approval stored under the approval ref                                                                               |
| `run`                        | `passed`, mode `observing`, 1 obligation fresh, 47 cases: 47 passed, 0 failed, 0 skipped; green record; reuse `tier_unqualified` |
| pytest itself, same checkout | 47 passed                                                                                                                        |

The listing equals the hand inventory (`bench/test/synthetic-suite.test.ts`, 8 of 8), and the
adapter's run reads pytest's own report (`cli/test/synthetic-suite.test.ts`, 3 of 3). On Linux CI
the `synthetic-suite` job passed 13 of 13.

## Claim 18 (protective): no green without usable results or cases

- **Case pairs** (`claim-18.test.ts`, 7 of 7): an empty report, a report without cases, an
  unqualified runner (the obligation blocks and the plan stays), a spec file with both image and
  functional cases (image evidence covers only the image obligation), each beside the valid twin.
- **Runners** (in the suite and alone): `runner-node/test/evidence.test.ts` 14 of 14,
  `runner-vitest/test/runner.test.ts` 8 of 8, `runner-playwright/test/runner.test.ts` 13 of 13,
  `runner-pytest/test/evidence.test.ts` 13 of 13: each reads its own report exactly and refuses an
  unreadable, foreign or empty one.
- **Counter-test** (`claim-18-oracle.test.ts`, 59 of 59): the execution rules from the contract
  texts alone, with the test's own slot API as execution witness.
- **Through the command:** a listing that does not end with exit code 0, ends unconfirmed, has no
  tool or an unsafe report path leaves its step without an inventory, so the plan cannot be counted
  and a run blocks `inventory_missing`; `doctor` reports `verify.runners` blocked when a step is not
  qualified or the adapter's answer leaves a test uncovered (`cli/test/verify-plan.test.ts`,
  `cli/test/doctor-verify.test.ts`, in the suite).

## Claim 7, verification part: live results through every observer state

**Row: partial.** Claim 7 asks that observation never blocks or alters verification evidence:
verification results equal with a healthy, an absent and a broken observer, evidence reusable
during namespace writes, an invalid record excluded and disclosed while delivery continues.

- **Shown for live results** (the verify result format version 1 that `temrax verify run`
  writes): the `verify-result` telemetry source, adapter version 2, reads them with the
  format's own reader and keeps reading the recorded format `recorded-1`
  (`telemetry/test/verify-result.test.ts`, 10 of 10 at the evidence commit); `temrax observe
--verify-results` binds them to deliveries, and a foreign, partial or recorded-format file among
  them is a gap, never an outcome (`cli/test/observe.test.ts`, in the suite). This closes gap 1 of
  the observer evidence as far as it concerns reading: `temrax observe` now reads verification
  results.
- **Shown with a real run in every observer state** (`cli/test/claim-7.test.ts`, added after the
  evidence commit by M4.21; on the Windows 11 host and in the suite on Linux CI and Windows Server
  CI of that pull request): one invented project is verified by `temrax verify approve` and `run`
  with the observer absent, healthy, with an unwritable destination, a corrupt journal, a failing
  inbox and invalid inbox records, each set up in the verified repository before the run. Exit,
  verdict, counts, obligations and plan of every run equal those of the run without an observer,
  and so does its result file in every field but the run pseudonym, its times and the approval
  digest (each run stores its own approval). Each live result is then read as the
  `verify-result` source, emitted and collected into the file and the Git-ref destination with
  the outcome the state allows, and stays byte-identical; with a healthy observer the journal holds
  its `verification_outcome` (`passed`, `gateValid` `null`, its candidate). The recorded example
  `verify-result-recorded.json` is replayed the same way, and the router cases compare results with
  a healthy, an absent and a broken observer and keep the view binding during namespace writes.
- **Shown under the default predicate with live results** (same file): one delivery with an
  approving router review of its merged head, and `temrax verify run` of that head. A passed run of
  effect level `required` is bound to the delivery and makes it `checked`; the same passed run in
  `observing` mode (`gateValid` `null`) is bound and not counted (`verification_not_green`); a run
  under an approval the store does not hold is recorded `blocked`, bound and not counted
  (`verification_not_green`); without a result the delivery is `verification_missing`; a live
  result cut short is a gap (`source/invalid_record`), never an outcome, and the delivery is judged
  as without it.
- **Missing:** evidence reused while the namespace is written during a run: reuse is enabled for no
  adapter (claim 3), and the observer states above are set up before each run, not written during
  it. By construction `temrax verify` neither calls the observer nor reads the namespace (it writes
  its result file, which `temrax observe` reads later).

Read of the real results on the Windows 11 host at the evidence commit: the five result files the
host held (four `passed`, and one `blocked` from a run of the delivery package before its journal
fix) each give one `verification_outcome` (adapter 2, format `1`) with the verdict as written;
`temrax observe --verify-results` read 5, refused 0, and left all 5 waiting for their binding, since
their candidates belong to no delivery.

## Plan comparison on private trees (differential tests)

Five private product trees, reconstructed read only at earlier merges, compared by position only:
no name, path or value of them enters this record. Two variants, ten comparisons per run, two runs
byte-identical. The oracle (hand-named files that must run) is a regular file outside every
checkout, read after the plans and checked unchanged.

| Variant                                                                              | equal | stricter | looser | of which blocked |
| ------------------------------------------------------------------------------------ | ----: | -------: | -----: | ---------------: |
| shipped composition (`node` adapter with the runners `node`, `vitest`, `playwright`) |     0 |        5 |      0 |                5 |
| a stated workspace stand-in adapter                                                  |     0 |        5 |      0 |                0 |

- The shipped composition refuses all five trees (`adapter_refused`): fail closed, never a looser
  plan.
- The stand-in is stricter on tests at all five (no test of the source plan missing) and, since
  the build and static parts of `stack-node`, equal on checks at all five; before them it was
  looser on checks at all five.
- Oracle: the source plan, the stand-in and the shipped composition (blocked) each hold at all
  five; oracle and comparison calibrated at all five tasks.

## Real workload at the evidence commit (Windows 11 host)

| Run                                                                                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Synthetic Python suite through `temrax verify`                                                         | see claim 14                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Temrax's own suite through `temrax verify` (tier 1, `node` runner, the repository's own configuration) | `passed`, mode `observing`: typecheck passed; tests 2,620 cases, 2,565 passed, 0 failed, 55 skipped; green record; reuse `tier_unqualified`; 711 s. `pnpm test` at the evidence commit counts 2,656 tests: the difference of 36 are suites and tests with subtests, which Node counts and its JUnit report does not list as cases; the host run above set a Python and so skipped 48 instead of 55                                                                                                                                           |
| `temrax doctor --verify-repository` on this repository                                                 | on the installed clone of the evidence commit: `verify.configuration` passed (configuration version 3, the evidence defaults, adapter `node`, no check kinds, `observing`), `verify.adapter` passed (adapter `node` version 1 with the runners `node`, `playwright`, `vitest`), `verify.runners` passed (`node` 1 step qualified), `verify.reuse` `not_run` `no_grant`. On a checkout without installed dependencies the adapter refuses (`verify.adapter` blocked `adapter_refused`, cause `unavailable`) and `verify.runners` does not run |

## Limits

1. **Concurrent same-account interference.** A process of the same account that changes an input
   and restores it while a command runs is not seen; such a process could as well rewrite the
   evidence store and the journals. Protection needs an isolated checkout for verify execution,
   which is later work.
2. **The plan-comparison oracle has no operating-system sandbox.** It lies outside every checkout
   and outside the planners' reach by path and is checked unchanged after the plans; a process of
   the same account could still read it.
3. **One caller per request ID.** Two processes that start the supervisor with the same request ID
   at the same time can see "not started" while the other attempt runs. Slots and execution pass
   fresh IDs (guarded by a test); a per-request claim is later work.
4. **Reports inside the checkout.** The `node` runner's reports and a listing's report are written
   below the checkout (`.temrax/`). Where that folder is not ignored, a second run on the same
   checkout refuses `dirty_tree` until it is removed.
5. **Observing results are never gate-valid.** A result of effect level `observing` carries
   `gateValid` `null`, so the default predicate never counts it green.
6. **CI execution is not available yet.** Since M4.21 the command has the recheck, the aggregate
   run and the CI shard job, but the shard job runs no step (no plan approval reaches the CI
   checkout): every shard reports every obligation `blocked`, with no evidence, so a CI collection
   is never green. Execution in CI (admission carried into the CI job) and the dispatch from the
   command are later work. A run that stops before a base plan exists records no result.

## Open gaps

1. **Team mode** (claims 2 and 11 in part): team approval and the server's own plan are later
   phases.
2. **Claim 3 enabled for no adapter:** a real grant needs bench acceptance evidence.
3. **Claim 7 for live verification results** (verification part partial): evidence reused while
   the namespace is written during a run, which needs reuse enabled for an adapter (gap 2).
