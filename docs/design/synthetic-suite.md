# Design note: the public synthetic suite

Scope: REQ-BENCH-005 (three to five delivery packages in a public synthetic suite on a second stack,
each with contract, reference and oracle; public CI uses only this suite), claim 14 with
[`stack-python`](stack-python.md) (a real run on the second stack with a readable report, and a
plan without Playwright), REQ-STACK-008; record
[0010](../architecture/adr/0010-distribution-and-packaging.md) decision 10 and record
[0015](../architecture/adr/0015-test-bench.md). Written new; every package is invented.

**Place and shape.** `packages/bench/synthetic/` is one Python project: `pyproject.toml` names the
three reference folders on pytest's module path and the three oracle folders as its test paths.
Each delivery package is a folder with:

- `agent.json` and `assessment.json`: a SHIP task of the suite format, version 1
  (`@temrax/suite-format`). The agent document's `input` is the **contract** (the order the agent
  gets); its `initialState` (`<task>-initial`) names the `initial/` folder; the assessment's
  `reference` (`<task>-reference`) the `reference/` folder and its `quality` oracle's `check`
  (`<task>-oracle`) the `oracle/` folder, with the basis of the oracle. The identifiers resolve
  through the explicit asset table of `inventory.json`.
- `initial/`: the state the agent starts from (the module with its signatures, every function
  raising `NotImplementedError`).
- `reference/`: the reference solution.
- `oracle/`: the pytest tests that decide the delivery, written from the contract alone.

| Package         | Contract                                                         | Oracle cases |
| --------------- | ---------------------------------------------------------------- | -----------: |
| `tea-timer`     | parse and write steeping times such as `3m30s`                   |           20 |
| `pantry-ledger` | a ledger of items on a shelf that never goes below zero          |           14 |
| `trail-slug`    | page names from trail titles, accents folded, cut at whole words |           13 |

**Case inventory (claim 14's oracle).** `inventory.json` names every oracle case by hand, per
package and oracle file, as pytest node IDs: 47 cases. Parameterized cases carry explicit IDs in the
oracle source, so the inventory follows from reading the tests, never from a run. It also holds the
asset table: each document identifier and the folder it names.

**Reading the suite.** `readSyntheticSuite(folder)` (`@temrax/bench/synthetic`) reads the suite
exactly before anything uses it: the folder in its resolved form (no trailing separator, so a link
at the root is seen as a link), every entry a folder or a regular file (a link refuses
`not_regular`); the inventory of exactly its keys, task identifiers of lowercase words joined by
`-` (no path can be formed from one), oracle paths of their task, cases of the node-name form, no
case twice (`invalid_inventory`); task documents the suite format accepts, each this task's SHIP
task with a `quality` oracle (`invalid_task`); each identifier resolved by the asset table to this
task's own folder of its part, every asset used once (`unresolved_asset`); exactly the files the
suite consists of (`unexpected_files`). `copySyntheticSuite(suite, folder, state)` writes
only the listed regular files of an accepted suite into a new folder, with the reference or, for
`initial`, each task's initial state at its reference folder; nothing is followed or overwritten.
Every copy of the suite, in the run and in the tests, is made this way. The tests compare the
suite, the documents and pytest's own listing with the inventory, and refuse changed copies.

**The real run.** The suite, once read, is copied by `copySyntheticSuite` into a folder of its own and run as the checkout of the
`python` stack adapter: the installed adapter program answers through the supervisor, the core's
steps follow (pytest's listing, the inventory, the test step with the project's own Python, the
evidence), every process supervised. The reference state gives 47 cases, all passed; the initial
state (each resolved `reference/` replaced by its resolved `initial/`) gives 47 cases, all failed: the oracle tells the
reference from the start. The base plan of `@temrax/verify` for the suite has one group `pytest`
with one step of runner `pytest` and no capture: a plan without Playwright. The run needs a Python
with pytest (`TEMRAX_PYTHON`); without one the run is skipped and named, never passed.

**Public CI.** The run reads only the suite's copy: nothing outside `packages/bench/synthetic/`
reaches the checkout the adapter answers for. The CI job that installs Python and a pinned pytest
and runs it comes in its own tool pull request (a rule path).

**Threat model.** External boundary, read exactly: the suite's files and documents, pytest's
listing and report (read by `runner-pytest`). In scope: a suite file outside the inventory or an
inventory case outside the suite; a link in the suite; a task document that the suite format
refuses or whose identifiers name other folders; a task identifier that forms a path outside the
suite; a run that reads or changes files outside the suite's copy; a plan of the suite that holds a Playwright or capture step; a run with no
cases or a missing count counted as the suite's result. Out of scope: the test quality of the
invented packages beyond their discrimination between initial and reference; performance.
