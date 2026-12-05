# Verify (P4) acceptance evidence

Phase P4 delivers verification: the verify records and configuration version 4 in `schema`, the
stack-adapter protocol and the evidence seams in `core`, `@temrax/verify` (base plan, binding,
approval, provenance, mixed-change guard, impact selection, execution with journal and receipts,
reuse, case growth, recheck, aggregate run and marker), the stack adapters `node` and `python` with
the runners `node`, `vitest`, `playwright` and `pytest`, the public synthetic suite, the CI adapter
for GitHub Actions, and the CLI command `verify` with the verify checks of `doctor` and the live
`verify-result` telemetry source. This record collects the P4 evidence at one evidence commit, for
the acceptance of milestone M4.

- **Evidence commit:** `bcfc4ad`, `main` after [M4.21](https://github.com/temrax/temrax/pull/90),
  the state proposed for the M4 acceptance. Every run below ran on a checkout whose code and tests
  are those of `bcfc4ad`: the suite, the case files, the counter-tests, the seeded defect of claim
  4, the real workload and the plan comparison. Commits after it, up to the merge of
  [M4.23](https://github.com/temrax/temrax/pull/92), change only this record and the package rows.
- **Earlier evidence commit:** this record was first made at `e5b7fd0` (`main` after
  [M4.11a](https://github.com/temrax/temrax/pull/87)) by [M4.11b](https://github.com/temrax/temrax/pull/88).
  Code and tests changed after it: M4.21 put the recheck, the aggregate run and the CI shard job
  behind `temrax verify` (changing the command's plan and run code and one export of
  `@temrax/verify`) and added the claim 7 cases with live results;
  [M4.22](https://github.com/temrax/temrax/pull/89) changed the cleanup of three `runner-node` test
  files, among them the claim 18 runner file `runner-node/test/evidence.test.ts`, and the claim 10
  counter-test of P3, which [M4.22b](https://github.com/temrax/temrax/pull/91) changed again. So
  M4.23 reran every run of this record at `bcfc4ad`; no count below is carried over from
  `e5b7fd0`.
- **CI at the evidence commit:** [run 47551615127](https://github.com/temrax/temrax/actions/runs/47551615127)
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

At the evidence commit `bcfc4ad`.

| Environment                     | Tests | Passed | Failed | Skipped | Note                                                                 |
| ------------------------------- | ----: | -----: | -----: | ------: | -------------------------------------------------------------------- |
| Windows 11 host (`pnpm test`)   | 2,669 |  2,620 |      0 |      49 | 433 s; with a Python for the synthetic-suite cases (`TEMRAX_PYTHON`) |
| Linux CI, Node 24.12.0          | 2,669 |  2,618 |      0 |      51 | three parts                                                          |
| Linux CI, Node 26.13.1          | 2,669 |  2,618 |      0 |      51 | three parts; plus the offline bench check, 3 of 3                    |
| Windows Server CI, Node 26.13.1 | 2,529 |  2,477 |      0 |      52 | eight parts                                                          |
| Linux CI, `synthetic-suite` job |    13 |     13 |      0 |       0 | the synthetic suite through the `python` adapter and pytest          |
| Linux CI, `release-dry-run`     |     – |      – |      – |       – | the shipped packages' tests against the packed tarballs, passed      |

## Claims at a glance

| Claim                | Kind        | Case files, each alone (Windows 11 host, `bcfc4ad`)                                                     | Counter-test, alone (Windows 11 host, `bcfc4ad`)                                                                                                                             | Row                                           |
| -------------------- | ----------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 2                    | protective  | `verify/test/claim-2.test.ts` 14 of 14                                                                  | `verify/test/claims-2-11-oracle.test.ts` 197 of 197                                                                                                                          | partial: team mode                            |
| 3                    | protective  | `claim-3.test.ts` 6 of 6, `claim-3-inputs.test.ts` 10 of 10, `claim-3-receipts.test.ts` 10 of 10        | `claim-3-oracle.test.ts` 32 of 32, `claim-3-oracle-2.test.ts` 77 of 77                                                                                                       | passed as a mechanism; enabled for no adapter |
| 4                    | protective  | `claim-4.test.ts` 31 of 31                                                                              | `claim-4-oracle.test.ts` 231 of 231; a seeded defect on a real Vitest graph, 6 of 6 scenarios as named by hand                                                               | passed                                        |
| 11                   | protective  | `verify/test/claim-11.test.ts` 5 of 5, `cli/test/stack-arguments.test.ts` 2 of 2                        | `claims-2-11-oracle.test.ts` (above)                                                                                                                                         | partial: team mode                            |
| 14                   | capability  | `bench/test/synthetic-suite.test.ts` 8 of 8, `cli/test/synthetic-suite.test.ts` 3 of 3                  | hand inventory of the synthetic suite                                                                                                                                        | passed                                        |
| 18                   | protective  | `verify/test/claim-18.test.ts` 7 of 7; runner files below                                               | `verify/test/claim-18-oracle.test.ts` 59 of 59                                                                                                                               | passed                                        |
| 7, verification part | measurement | `telemetry/test/verify-result.test.ts` 10 of 10, `cli/test/claim-7.test.ts` 6 of 6                      | –                                                                                                                                                                            | partial: reuse during namespace writes        |
| 8                    | protective  | the boundary cases named in the claim 8 section, in the suite (`pnpm test`, Windows 11 host, `bcfc4ad`) | the contract oracles `core/test/verify-contracts-oracle.test.ts` and `schema/test/stack-result-oracle.test.ts`, and `claim-4-oracle.test.ts` at the test graph, in the suite | partial: seven seams without a case           |

Each file named with a count ran alone on the Windows 11 host at the evidence commit, one after
the other, with no failure and nothing skipped (a Python was given for the synthetic-suite files).
The same files, and those of the claim 8 row, ran in the suite on the Windows 11 host, Linux CI and
Windows Server CI at the evidence commit with no failure.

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

A first attempt at the evidence commit ran on a clone that the host's Git had checked out with
CRLF line ends while the commits hold LF: `run` refused it at admission (`dirty_tree`: the tree on
disk was not the commit's bytes), recorded `blocked`, and started nothing. The run above used a
clone without line-end conversion.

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
- **Shown with a real run in every observer state** (`cli/test/claim-7.test.ts`, added by M4.21;
  6 of 6 alone on the Windows 11 host at the evidence commit, and in the suite on Linux CI and
  Windows Server CI there): one invented project is verified by `temrax verify approve` and `run`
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

Read of the real results on the Windows 11 host at the evidence commit: the ten result files the
host held (seven `passed`, three `blocked`, among them the refused first attempt of claim 14), from
runs of earlier packages and of this record, each give one `verification_outcome` (adapter 2, format `1`)
with the verdict as written; `temrax observe --verify-results` refused none and left all 10
waiting for their binding, since their candidates belong to no delivery.

## Claim 8 (protective) at the P4 boundaries

Claim 8: at every boundary an invalid example and an unknown version are rejected and the valid
supported twin is accepted. The table lists every external boundary milestone M4 added: bytes
from files, Git, processes, the environment, the command line or an API answer. Calls between
Temrax modules are not boundaries. Every file named is part of the suite that passed at the evidence
commit on the Windows 11 host (`pnpm test`), Linux CI and Windows Server CI, with no failure
(platform-only cases skip on the other platforms); the claim files among them also ran alone
(claims at a glance above).

| Boundary                                                                                                                               | Invalid example and unknown version refused, valid twin accepted                                                                                                                                                                                                                                            | Where                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configuration version 4 (`evidence`)                                                                                                   | version 5, fractional version tokens, `evidence` in versions 1 to 3, an invalid twin of every evidence field, approval or marker refs inside the observation namespace; overrides cannot touch `evidence`; the version 4 example reads and versions 1 to 3 load unchanged                                   | `schema/test/config-v4.test.ts`, `core/test/evidence.test.ts`, `core/test/verify-contracts-oracle.test.ts`                                                                                                                                                            |
| Configuration at the base commit (a Git blob), through `temrax verify` and `doctor`                                                    | an invalid evidence value stops the plan (`configuration_refused`); an unknown adapter, unsupported check kinds, a tree or a missing file are refused; the valid twin plans from the base blob, not the working tree. **Unknown version: gap 1 below**                                                      | `cli/test/verify.test.ts`, `cli/test/doctor-verify.test.ts`, `verify/test/claim-11.test.ts`, `verify/test/claims-2-11-oracle.test.ts`                                                                                                                                 |
| Verify records (nine kinds)                                                                                                            | version 2 and `1e400` are `unsupported_version`; `1.5`, `0`, `"1"`, null or a missing version, another kind, an extra or missing field, bad syntax, duplicate or prototype keys, secret shapes and oversize are refused; every example reads                                                                | `schema/test/verify.test.ts`, `schema/test/verify-coverage.test.ts`, `core/test/verify-contracts-oracle.test.ts`                                                                                                                                                      |
| Contract file (`--contract`)                                                                                                           | another kind, an extra field, version 2, a cut text, non-UTF-8 bytes, a byte order mark and oversize are `contract_refused`; a folder or a missing file is `contract_unreadable`; the valid twin plans                                                                                                      | `cli/test/verify.test.ts` ("the contract file is read exactly"), `verify/test/claims-2-11-oracle.test.ts`                                                                                                                                                             |
| Approval store (Git objects under the approval ref)                                                                                    | a pretty-printed or version 2 record, another kind, a byte order mark, bytes that do not hash to their name are `forged_record`; foreign, executable, tree or tag entries, a repeated digest, a symbolic or blob ref are `approval_store_broken`; the canonical twin reads and survives `git gc`            | `verify/test/approval-store.test.ts` ("claim 8 at the store")                                                                                                                                                                                                         |
| Marker store (Git ref)                                                                                                                 | blob, tree or symbolic refs, extra entries, another name or kind, non-canonical bytes, a byte order mark, version 2, an unreadable loose ref, a folder or link at the ref path are `marker_store_broken`; the canonical blob reads                                                                          | `verify/test/marker-store.test.ts` ("the marker ref is read exactly")                                                                                                                                                                                                 |
| Evidence store, `local` and `ci-artifact` (content-addressed bytes, no version)                                                        | an entry changed on disk is `digest_mismatch`, never read or written over; a malformed digest is refused; exact bytes read back                                                                                                                                                                             | `verify/test/evidence-store.test.ts`, `core/test/evidence-seams.test.ts`, `ci-github-actions/test/artifact-store.test.ts`                                                                                                                                             |
| Green, step and execution records read back from the evidence store                                                                    | a pretty-printed green record is `forged_record`; a record missing an obligation or naming another run or approval is stale; a lost record breaks the receipt; an execution record of version 3 is `unsupported_version`; the twins hold. **Unknown version of a stored green or step record: gap 2 below** | `verify/test/recheck.test.ts`, `verify/test/recheck-receipts.test.ts`, `verify/test/execution-record.test.ts`                                                                                                                                                         |
| Execution journal and green pointer                                                                                                    | journal version 2 is `unsupported_version`, invalid content anywhere is refused, a torn last line breaks every receipt; a pointer that is not one canonical line is `invalid_journal`; the twins read                                                                                                       | `verify/test/journal.test.ts`, `verify/test/recheck-receipts.test.ts`, `verify/test/growth-after.test.ts`                                                                                                                                                             |
| Test graph from a graph source                                                                                                         | versions 2, 3 and 1000 are `unsupported_version`; text that is not exactly a canonical graph, or a graph of another tree, runner or runner version is a failed lookup, never a graph; the canonical twin reads                                                                                              | `verify/test/graph.test.ts`, `verify/test/claim-4-oracle.test.ts` ("readTestGraph (claim 8)")                                                                                                                                                                         |
| Graph cache entries                                                                                                                    | garbage, truncated, pretty-printed, version 2, another kind or key, a digest mismatch, invalid UTF-8, a folder, link or junction are never used (the graph is produced again); the entry for exactly the key is used                                                                                        | `verify/test/claim-4-oracle.test.ts`, `verify/test/graph.test.ts`                                                                                                                                                                                                     |
| Stack-adapter response on stdio (REQ-STACK-004, REQ-STACK-009)                                                                         | version 2 is `unsupported_version`; a fractional, string or missing version, another protocol, an extra field, a callback, another request or operation, a truncated answer or exit 1 block, never succeed; version `1.0` and the real `node` and `python` answers read                                     | `schema/test/stack-protocol.test.ts` ("claim 8 on an adapter response"), `schema/test/stack-result-coverage.test.ts`, `schema/test/stack-result-oracle.test.ts`, `core/test/evidence-seams.test.ts` ("claim 8 on a stdio response"), `cli/test/stack-adapter.test.ts` |
| Stack request on the adapter's stdin, and its argument vector                                                                          | version 2, another protocol, a symbolic tree, unsorted or empty paths, a stale step are refused and answered `invalid_request`; arguments outside the fixed form exit 2; each operation's request reads                                                                                                     | `schema/test/stack-protocol.test.ts` ("claim 8 on a request"), `stack-node/test/stack.test.ts`, `stack-python/test/stack.test.ts`, `cli/test/stack-arguments.test.ts`                                                                                                 |
| JUnit XML reports (`node`, `vitest`, `pytest`)                                                                                         | XML version 1.1 (the only version the format carries), bad declarations, processing instructions, unknown elements, a byte order mark, empty or non-UTF-8 input, deep nesting, oversize, contradicting counts, foreign namespaces are refused; the runners' real reports read                               | `schema/test/junit.test.ts`, `runner-node/test/evidence.test.ts`, `runner-pytest/test/evidence.test.ts`                                                                                                                                                               |
| Runner listings and JSON results (Vitest, Playwright, pytest; no version read)                                                         | a listing that is not the run, an empty or extra-key listing, unreadable results, a retried pass, partial or deselected collections, miscounted summaries are refused; agreeing twins read                                                                                                                  | `runner-vitest/test/runner.test.ts`, `runner-playwright/test/runner.test.ts`, `runner-pytest/test/evidence.test.ts`                                                                                                                                                   |
| Project files read literally (manifests, workspace declarations, TypeScript configurations, Playwright configuration text; no version) | a broken manifest, a declaration or configuration outside the fixed form, a Playwright configuration that is code answer `unknown` or refuse, never fewer tests; fixed-form twins read                                                                                                                      | `core/test/project-files.test.ts`, `core/test/workspaces.test.ts`, `runner-node/test/workspaces.test.ts`, `runner-vitest/test/workspaces.test.ts`, `stack-node/test/checks.test.ts`, `cli/test/stack-workspaces.test.ts`                                              |
| Playwright capture conditions (environment, browser store)                                                                             | headed or debug runs, a relative or missing browser path, a file in place of the build, a climbing revision are `capture_unproven`; a proven store qualifies the image step. **Malformed `browsers.json`: gap 7 below**                                                                                     | `runner-playwright/test/runner.test.ts`                                                                                                                                                                                                                               |
| Command lines of `temrax verify` (every operation) and `doctor --verify-*`                                                             | unknown options, positionals, `--name=value`, another operation's options, short or symbolic digests, relative folders, invalid evidence, exclusions or growth bases are refused before anything is written; valid twins run                                                                                | `cli/test/verify.test.ts` ("claim 8 at the command line"), `cli/test/verify-marker.test.ts`, `cli/test/verify-ci-shard.test.ts`, `cli/test/doctor-verify.test.ts`                                                                                                     |
| CI variables and the request of the shard job                                                                                          | another head or repository, a shard outside the record, `0` or `+1`, a cut, extra-key or missing request, a short head, a non-numeric run, a relative, climbing or linked workspace are refused and nothing is written; the twin writes its result. **Unknown request version: gap 3 below**                | `cli/test/verify-ci-shard.test.ts`                                                                                                                                                                                                                                    |
| CI records (dispatch, shard result)                                                                                                    | version 2 is `unsupported_version`; `1.5`, `0`, `"1"`, null, another kind, missing or extra fields, cut syntax, duplicate or prototype keys, secret shapes, oversize are refused; each example reads                                                                                                        | `schema/test/ci.test.ts`                                                                                                                                                                                                                                              |
| GitHub API answers (against a stub; the API version is fixed in the request)                                                           | not JSON, an array, duplicate or prototype keys, a byte order mark, unknown statuses, contradicting states, inexact integers, short heads, malformed artifact or dispatch answers, more than one page are `invalid_response`; the used fields of a valid answer read                                        | `ci-github-actions/test/github.test.ts`                                                                                                                                                                                                                               |
| Shard artifact (ZIP with a manifest and evidence)                                                                                      | escaping names, links, devices, encryption, ZIP64, other methods, disagreeing headers, a manifest of another kind, a result for another head, run or shard, evidence not matching its name are refused; stored and deflated twins read. **Unknown manifest version: gap 4 below**                           | `ci-github-actions/test/archive.test.ts`, `ci-github-actions/test/collect.test.ts`                                                                                                                                                                                    |
| Verify result file (reader, `verify-result` source, `observe --verify-results`)                                                        | version 2 is `unsupported_version` at the reader and an `unknown_format_version` gap at the source; another kind, an invalid verdict, count or candidate, an extra field or a cut file is a gap, never an outcome; valid files give one outcome. **Invalid folder for the option: gap 6 below**             | `schema/test/verify-result.test.ts`, `telemetry/test/verify-result.test.ts` ("claim 8 for version 1"), `cli/test/observe.test.ts`                                                                                                                                     |
| Synthetic suite (`inventory.json`, task documents)                                                                                     | a wrong task ID or oracle, an unsafe or repeated case, an extra key, another stack, too few tasks, broken JSON, a version 2 or foreign task document, links, extra or missing files are refused; the suite reads. **Unknown inventory version: gap 5 below**                                                | `bench/test/synthetic-suite.test.ts`, `cli/test/synthetic-suite.test.ts`                                                                                                                                                                                              |
| Git output read by verify (`-z` listings, repository configuration; no version)                                                        | a path with a carriage return fails closed; case variants, graft and commit-graph files, includes, drivers, submodules and steering keys are refused; inert keys pass                                                                                                                                       | `verify/test/clean-check.test.ts`, `verify/test/git-configuration.test.ts`, `cli/test/verify.test.ts` ("a repository configuration that could steer Git")                                                                                                             |
| Helper store of the supervisor (M4.14: artifact record, digest files, references, `TEMRAX_HELPER_STORE`; no version)                   | an extra key, a relative path, an uppercase digest, an array or non-JSON record, a partial, changed or linked version, a missing digest file, an invalid store variable are refused; valid twins read                                                                                                       | `supervisor/test/artifact.test.ts`                                                                                                                                                                                                                                    |
| Code Integrity log through `wevtutil` and the first-cause record (M4.13; the log's own version is not read)                            | audit events, doubled fields, unknown references, short hashes, bad times, foreign or nested elements, cut events, other providers give no record; the exact enforced-block event reads; a first-cause record not in its exact form proves nothing                                                          | `supervisor/test/helper-failure.test.ts`                                                                                                                                                                                                                              |

Read only by library code in tests in this phase: `temrax verify` neither dispatches nor collects
(limit 6), so GitHub answers, shard artifacts and the `ci-artifact` store are read against the
stub only; no test-graph producer ships, so the graph and its cache are read only with injected
sources and the seeded-defect harness of claim 4. Written and never read: the workflow file the CI
template writes. Verification events go through the observation inbox, which validates them; that
boundary is P2 evidence.

**Gaps** (no case at the seam; the reader behind each seam has its own unknown-version case, named
above):

1. The base commit's configuration through `temrax verify` and `doctor`: no case with an unknown
   configuration version; shown only at the configuration reader.
2. Green, step and dispatch records read back from the evidence store: no stored record of an
   unknown version; shown only at the record reader.
3. The shard job's request (`TEMRAX_CI_REQUEST`): no request of an unknown version.
4. The shard result manifest during collection: no manifest of an unknown version.
5. The synthetic suite's `inventory.json`: it carries a version, but no case changes it.
6. `temrax observe --verify-results`: no case with a missing, relative or linked folder.
7. Playwright's `browsers.json`: only a climbing revision is refused; no malformed or non-JSON case.

**Row: partial.** Every boundary has refused invalid examples and an accepted twin; the seven gaps
above lack a case at the seam.

## Plan comparison on private trees (differential tests)

Five private product trees, reconstructed read only at earlier merges, compared by position only:
no name, path or value of them enters this record. Rerun at the evidence commit on the Windows 11
host (the public checkout installed at `bcfc4ad`), one run: two variants, ten comparisons. The
harness is the one of the first comparison (two runs byte-identical, before the build and static
parts of `stack-node`), adapted when M4.19 ([#79](https://github.com/temrax/temrax/pull/79)) added
those parts so that both variants ask the adapter for the build and static kinds; the result at
the evidence commit is byte-identical to the one at the head of M4.19. The oracle (hand-named files
that must run) is a regular file outside every checkout and the installation, read after the
plans and checked unchanged. One load slot was held over the comparison and the exclusive window
over the measurement; the switch between them passed 69 ms without a hold, since the slot API
offers no upgrade from a load slot to the window. The private mechanics case (one delivery of
the suite replayed through `@temrax/suite-format` and the `vcs-local` merge, without a model) ran
at the evidence commit too: the shelf as it is was merged and the shelf after `main` moved was
blocked `stale_base`, each as the oracle named it before the run (2 of 2).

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

| Run                                                                                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Synthetic Python suite through `temrax verify`                                                         | see claim 14                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Temrax's own suite through `temrax verify` (tier 1, `node` runner, the repository's own configuration) | a fresh clone of the evidence commit with a one-byte candidate: `passed`, mode `observing`: typecheck passed; tests 2,633 cases, 2,577 passed, 0 failed, 56 skipped; green record; reuse `tier_unqualified`; 441 s. `pnpm test` at the evidence commit counts 2,669 tests: the difference of 36 are suites and tests with subtests, which Node counts and its JUnit report does not list as cases; the host run above set a Python and so skipped 49 instead of 56                                                     |
| `temrax doctor --verify-repository` on this repository                                                 | on that installed clone: `verify.configuration` passed (configuration version 3, the evidence defaults, adapter `node`, no check kinds, `observing`), `verify.adapter` passed (adapter `node` version 1 with the runners `node`, `playwright`, `vitest`), `verify.runners` passed (`node` 1 step qualified), `verify.reuse` `not_run` `no_grant`. On a checkout without installed dependencies the adapter refuses (`verify.adapter` blocked `adapter_refused`, cause `unavailable`) and `verify.runners` does not run |

## Requirement rows

Every row whose release column names P4, plus REQ-STACK-009 (release `Open`, decided in P4) and
the installation row of record 0017. A row that also names PS (the bench) or TM (team mode) is
judged on its P4 part, which the row names. "Claim N above" cites that claim's section at the
evidence commit; every file named is a test of the suite that passed at the evidence commit on
the Windows 11 host, Linux CI and Windows Server CI.

| Row                                                                                                                                                | Status      | Evidence                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REQ-BENCH-001: a public synthetic suite and a private suite; inventory both, one mechanics case per suite (P4 part: the mechanics; PS: bench runs) | `passed`    | Public: `bench/test/synthetic-suite.test.ts` ("the suite holds three tasks, each with contract, initial state, reference and oracle", "every hand-listed case is a test of its oracle file"); the mechanics run is claim 14 above. Private: five product trees, one private mechanics case with its inputs named, both scenarios passed at the evidence commit (plan comparison above). |
| REQ-BENCH-004: oracle out of reach, unchanged candidate, oracle run separately (P4 part: the plan-comparison oracle; PS: agent tasks)              | `partial`   | Shown: the oracle is a regular file outside every checkout and the installation, read after every plan and checked unchanged (plan comparison above); the synthetic tasks keep their oracles in their own `oracle/` folders. Missing: no operating-system sandbox (limit 2); no replay of a candidate with a missing test staying red, nor of same-name reference tests.                |
| REQ-BENCH-005: three to five packages in a public synthetic suite on a second stack; public CI uses only it                                        | `passed`    | `bench/test/synthetic-suite.test.ts`: three tasks with contract, reference and oracle, a hand inventory of 47 cases; a copy with a link, an extra or a missing file is refused. `cli/test/synthetic-suite.test.ts` runs only the copied suite. The Linux CI `synthetic-suite` job passed 13 of 13 at the evidence commit.                                                               |
| REQ-BENCH-006: the private suite stays on its host; results only as numbers                                                                        | `passed`    | The plan comparison above discloses results only by position and number. On the Windows 11 host: a scan of every commit up to the evidence commit against the general search list and the host's private part found no hit, and a search of that history for the five trees' labels and the private folders' names found none; the hooks check every commit and push the same way.      |
| REQ-BENCH-007: each oracle calibrated independently; a calibration record per task                                                                 | `passed`    | A calibration record per task for all five private tasks: oracle and comparison calibrated at all five (plan comparison above). The synthetic oracles are written from the contracts alone; `cli/test/synthetic-suite.test.ts`: the reference state passes every hand-listed case and the initial state fails every one (47 of 47 each).                                                |
| REQ-BENCH-011: a slot throughout each evaluation run, the exclusive window for measurements                                                        | `partial`   | Shown: the plan comparison held one load slot over the run and the exclusive window over the measurement. Missing: "throughout": the slot API offers no upgrade from a load slot to the window, so the switch passes without a hold (tens of milliseconds, named in the plan comparison above).                                                                                         |
| REQ-BENCH-015: product trees from earlier merges for plan comparison, counted as differential tests                                                | `passed`    | Plan comparison above: five trees, two variants, ten comparisons per run, counted as differential tests, rerun at the evidence commit.                                                                                                                                                                                                                                                  |
| REQ-CONFIG-005: project test knowledge, path tables, workspaces and checks live in the stack plugin                                                | `passed`    | Claim 14 above. `stack-node/test/checks.test.ts` (per-workspace build, typecheck, format and lint steps) and `cli/test/stack-workspaces.test.ts`.                                                                                                                                                                                                                                       |
| REQ-PROD-011: evidence guarantee                                                                                                                   | `passed`    | Claims 2, 3 and 18 above for the P4 part; claim 3 as a mechanism, enabled for no adapter. The open part of claim 2, team approval, is team mode (REQ-VERIFY-024, TM).                                                                                                                                                                                                                   |
| REQ-PROD-013: checkers, rules and plugins never come from the candidate                                                                            | `passed`    | Claim 11 above for the P4 part; the server's own plan is team mode. `stack-node/test/checks.test.ts` (checkers only from the trusted configuration).                                                                                                                                                                                                                                    |
| REQ-STACK-001: five adapter parts, each tested on `stack-node`                                                                                     | `passed`    | Claim 14 above. `stack-node/test/stack.test.ts`: `describe`, layout classes every path once, tier 1 affects the whole suite, steps as data with qualification and binding, `not_listable` for a runner without a list mode, case evidence; `checks.test.ts`: build and static parts; the capture fingerprint of image steps in `runner-playwright/test/runner.test.ts`.                 |
| REQ-STACK-002: JUnit XML as the minimum result format, per-file results                                                                            | `passed`    | `runner-node/test/evidence.test.ts` ("a passing suite reads as its leaf cases, per file"), `runner-pytest/test/real-pytest.test.ts` (pytest's own report); a report without cases is never green: claim 18 above.                                                                                                                                                                       |
| REQ-STACK-003: three support tiers; tiers 1 and 2 never reuse; tier 3 needs bench evidence                                                         | `partial`   | Shown: without a covering tier-3 grant nothing is reused, a resume included (`verify/test/claim-3.test.ts`); the real tier-1 runs (`node`, `python`) report reuse `tier_unqualified`. Missing: no tier-2 adapter ships to replay; no adapter is tier 3 (no bench acceptance evidence, open gap 2).                                                                                      |
| REQ-STACK-004: JSON only under a versioned contract, no callbacks; build and static steps as command data through the supervisor                   | `passed`    | Claim 8 on adapter responses above. `stack-node/test/checks.test.ts`: build, format and lint steps as data; `verify/test/execution-supervised.test.ts`: a plan runs through the slot API and the supervisor.                                                                                                                                                                            |
| REQ-STACK-005: adapter command, interpreter and dependencies from outside the candidate                                                            | `passed`    | Claim 11 above ("a checker inside the candidate is refused; the installation outside it passes"); `cli/test/stack-arguments.test.ts`; `cli/test/stack-adapter.test.ts` (an adapter the installation does not have gives no answer).                                                                                                                                                     |
| REQ-STACK-006: runner-specific evidence; image evidence only for the image obligation                                                              | `passed`    | Claim 18 above (a spec file with image and functional cases); `runner-playwright/test/runner.test.ts` (a functional step carries no image evidence); `core/test/evidence-seams.test.ts` (qualification per obligation).                                                                                                                                                                 |
| REQ-STACK-007: project tools run with the project's own Node and compiler                                                                          | `partial`   | Shown, compiler: `stack-node/test/checks.test.ts` ("a workspace runs its own compiler where it has one", refusal without the project compiler); `stack.test.ts` (a type-checked project without its own compiler is unavailable). Missing: no test runs a project on a different Node release line; the tests use the host's Node, and `--node` is checked only for invalid input.      |
| REQ-STACK-008: the core on a Node and a Python project                                                                                             | `passed`    | Claim 14 above (a real second-stack run with a readable report and a plan without Playwright); the Node side: Temrax's own suite through `temrax verify` (real workload above).                                                                                                                                                                                                         |
| REQ-STACK-009: adapters in other languages through a stdio protocol (release `Open`; P4 part: the transport decision)                              | `passed`    | Decided by M4.2b ([#63](https://github.com/temrax/temrax/pull/63)): stdio is the first and only transport of protocol version 1 (`docs/design/verify-contracts.md`); claim 8 on a stdio response above. Adapters in other languages wait for a first such user; the row stays `Open`.                                                                                                   |
| REQ-STACK-010: ship `stack-node` with `runner-vitest` and `runner-playwright`, and the Python adapter; tier evidence per plugin                    | `passed`    | All shipped; `doctor` reports the `node` adapter with the runners `node`, `playwright`, `vitest` (real workload above); `stack-python` with `pytest`: claim 14 above. Tier 1 per plugin: `docs/design/stack-node.md`, `docs/design/stack-python.md`; listing and report reading per runner in each runner's tests.                                                                      |
| REQ-VCS-007: marker store with read and compareAndSet, a Git ref by default                                                                        | `passed`    | `verify/test/marker-store.test.ts` ("of concurrent writers on the same marker exactly one writes"); `core/test/evidence-seams.test.ts` (concurrent compareAndSet on a stub store: exactly one writer wins); the ref is `git.markerRef` of configuration version 4.                                                                                                                      |
| REQ-VCS-008: CI adapter with dispatch, results, artifacts and concurrency; template variables                                                      | `passed`    | Against an invented GitHub (`ci-github-actions/test/support/github-stub.ts`): `dispatch.test.ts`, `collect.test.ts` ("concurrent dispatches of one head each collect their own run only"), `artifact-store.test.ts`, `template.test.ts` ("runner, shards, Node and services become the workflow"). Execution in CI from the command is later work (limit 6).                            |
| REQ-VERIFY-001: the base plan is a pure function                                                                                                   | `passed`    | `verify/test/plan.test.ts` ("identical inputs give byte-identical base plans, in any input order"); `claims-2-11-oracle.test.ts` (permuted inputs).                                                                                                                                                                                                                                     |
| REQ-VERIFY-002: run the obligations selected by impact                                                                                             | `passed`    | Claim 4 above, with the seeded defect on a real Vitest graph.                                                                                                                                                                                                                                                                                                                           |
| REQ-VERIFY-003: a selection failure is `UNKNOWN`; `verify.unknown` broad or block                                                                  | `passed`    | Claim 4 above (unmapped path); `claim-2.test.ts` (an unknown mapping keeps every group mandatory under `broad`; under `block` it starts nothing).                                                                                                                                                                                                                                       |
| REQ-VERIFY-004: the plan is bound; a stale or unbound plan starts nothing                                                                          | `passed`    | Claim 2 above; its open team-approval part is REQ-VERIFY-024 (TM).                                                                                                                                                                                                                                                                                                                      |
| REQ-VERIFY-005: fixed obligations, risk classes and unknown mappings stay mandatory                                                                | `passed`    | Claim 2 above (fixed obligation, risk class, unknown mapping under `broad`).                                                                                                                                                                                                                                                                                                            |
| REQ-VERIFY-006: explicit approval per group; approval as a Git object                                                                              | `passed`    | `claim-2.test.ts` (no approval starts nothing; every group needs exactly one decision); `verify/test/approval-store.test.ts` ("an approval survives git gc"); claim 8 at the approval store above.                                                                                                                                                                                      |
| REQ-VERIFY-007: journal at start, receipt on completion; obligation identity                                                                       | `passed`    | `verify/test/execution.test.ts` (each dispatch journalled at start with a receipt on completion; a crash cleanup without an exit code is an interruption without a receipt); `journal.test.ts`; claim 3 above (same-name obligations).                                                                                                                                                  |
| REQ-VERIFY-008: reuse only with identical inputs, ancestry, a complete receipt, no newer failure; other hosts need evidence                        | `passed`    | Claim 3 above (a mechanism, enabled for no adapter); `claim-3-receipts.test.ts` ("results of another host are never taken over", incomplete receipt, newer overlapping failure). The server of the acceptance is team mode; the P4 part is the local rule.                                                                                                                              |
| REQ-VERIFY-009: the recheck decides without execution; base movement without test impact is tolerated                                              | `passed`    | `verify/test/recheck.test.ts` ("the recheck holds without execution: no move, or a move without test impact", zero steps; a move with test impact is stale; never green on a commit on top); through the command: `cli/test/verify-marker.test.ts`. Under the shipped tier-1 adapters every base move has test impact.                                                                  |
| REQ-VERIFY-010: resume and rerun only affected steps; deviations `uncovered`                                                                       | `partial`   | Shown: `verify/test/known-failing.test.ts` ("a resume reruns exactly what has no usable original in the named run", after a failure, with a demonstration grant); an uncovered deviation blocks (claim 2 above). Missing: a resume after a merge of `main`; the compared list derives from the first run's outcomes, not a hand-written list.                                           |
| REQ-VERIFY-011: no green without usable results or cases; a missing qualification blocks and keeps the plan                                        | `passed`    | Claim 18 above.                                                                                                                                                                                                                                                                                                                                                                         |
| REQ-VERIFY-012: known-failing steps run only when protected; the aggregate run refreshes the list                                                  | `partial`   | Shown: `verify/test/known-failing.test.ts` (a step no protection covers is not run; it runs when a consumer, risk class or criterion protects it). Missing: the aggregate run refreshing the known-failing list; no list store exists and `temrax verify` passes no list.                                                                                                               |
| REQ-VERIFY-013: one retry; a risk or criterion failure blocks; red ends the run                                                                    | `passed`    | `verify/test/execution.test.ts` (a failing test runs once more; a failure bound to a risk class or criterion blocks without a retry; a failure twice is red and ends the run at once).                                                                                                                                                                                                  |
| REQ-VERIFY-014: aggregate runs serialized, full breadth since the marker                                                                           | `passed`    | `verify/test/aggregate.test.ts` (the merges since the marker as written by hand; a running marker blocks a second start, of concurrent starts exactly one runs); `aggregate-run.test.ts`; through the command: `cli/test/verify-marker.test.ts`.                                                                                                                                        |
| REQ-VERIFY-015: an aggregate run only on assignment (P4 part: single-user; TM: the CI job)                                                         | `passed`    | `verify/test/aggregate.test.ts` ("the recommendation counts merges and never starts; only an assignment does"; another window than the assigned one is refused); `cli/test/verify-marker.test.ts` (only the assigned window starts).                                                                                                                                                    |
| REQ-VERIFY-016: case growth against the approval, after the run for `not_listable` runners                                                         | `passed`    | `verify/test/growth.test.ts` ("exactly at it is no growth, above it and from zero to positive is"; zero to positive needs an approver; a missing inventory blocks); `growth-after.test.ts` (compared after the run, before any green result).                                                                                                                                           |
| REQ-VERIFY-017: the mixed-change guard                                                                                                             | `passed`    | `verify/test/guard.test.ts` ("a change mixing product code with rules is refused with both path lists"; a pure rule change passes); through the command: claim 11 above.                                                                                                                                                                                                                |
| REQ-VERIFY-018: local evidence storage and CI artifacts                                                                                            | `passed`    | `core/test/evidence-seams.test.ts` ("both evidence destinations store by content"); `verify/test/evidence-store.test.ts` (local); `ci-github-actions/test/artifact-store.test.ts` (CI artifact).                                                                                                                                                                                        |
| REQ-VERIFY-021: evidence events only through the namespace; observation outside evidence bindings                                                  | `partial`   | Claim 7 above: live results equal in every observer state (`cli/test/claim-7.test.ts`); `schema/test/config-v4.test.ts` ("approval ref, marker ref and observation refs never meet"). Missing: evidence shown reusable during namespace writes, the row's acceptance (open gap 3).                                                                                                      |
| REQ-VERIFY-022: an observing plan mode records without blocking                                                                                    | `passed`    | `verify/test/verification.test.ts` ("observing mode records a blocked run too and does not block"; observing and required run to the same verdict); the real runs above are `observing`.                                                                                                                                                                                                |
| REQ-VERIFY-023: measurements only in the exclusive window                                                                                          | `passed`    | `verify/test/verification.test.ts` ("a measurement runs only under the window hold; any other hold blocks it before it starts"); `execution.test.ts` (a step that needs the window runs under it).                                                                                                                                                                                      |
| REQ-DIST-014: normal installation with prebuilt, hash-checked helpers (record 0017)                                                                | `not in P4` | Release `V1` without a phase: record 0017 places it after the package that ships signed prebuilt helpers; until then the helper is compiled at runtime and no release claims normal installation. M4.16 ([#80](https://github.com/temrax/temrax/pull/80)) recorded the goal.                                                                                                            |

**Tally:** 44 rows: 35 `passed`, 8 `partial`, 0 `gap`, 1 `not in P4`.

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
4. **Claim 8 at seven seams** (claim 8 partial): the cases listed under its gaps, each a missing
   case at a seam whose reader is shown elsewhere.
5. **Requirement rows partial** (eight rows): the missing parts named in the requirement-row
   table, among them a tier-2 adapter, a run on another Node release line, a resume after a merge
   of `main`, the known-failing list refreshed by the aggregate run, and a hold over the switch
   from a load slot to the window.
