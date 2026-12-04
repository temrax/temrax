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
  gets); its `initialState` names the `initial/` folder; the assessment names the `reference/`
  folder and a `quality` oracle whose `check` is the `oracle/` folder, with the basis of the oracle.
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
oracle source, so the inventory follows from reading the tests, never from a run. The tests compare
the suite's files, the suite-format documents and pytest's own listing with this inventory.

**The real run.** The suite is copied into a folder of its own and run as the checkout of the
`python` stack adapter: the installed adapter program answers through the supervisor, the core's
steps follow (pytest's listing, the inventory, the test step with the project's own Python, the
evidence), every process supervised. The reference state gives 47 cases, all passed; the initial
state (each `reference/` replaced by its `initial/`) gives 47 cases, all failed: the oracle tells the
reference from the start. The base plan of `@temrax/verify` for the suite has one group `pytest`
with one step of runner `pytest` and no capture: a plan without Playwright. The run needs a Python
with pytest (`TEMRAX_PYTHON`); without one the run is skipped and named, never passed.

**Public CI.** The run reads only the suite's copy: nothing outside `packages/bench/synthetic/`
reaches the checkout the adapter answers for. The CI job that installs Python and a pinned pytest
and runs it comes in its own tool pull request (a rule path).

**Threat model.** External boundary, read exactly: the suite's files and documents, pytest's
listing and report (read by `runner-pytest`). In scope: a suite file outside the inventory or an
inventory case outside the suite; a task document that the suite format refuses; a run that reads
files outside the suite; a plan of the suite that holds a Playwright or capture step; a run with no
cases or a missing count counted as the suite's result. Out of scope: the test quality of the
invented packages beyond their discrimination between initial and reference; performance.
