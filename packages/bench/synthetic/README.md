# The public synthetic suite

Three invented delivery packages on the second stack, Python with pytest (REQ-BENCH-005, claim 14).
Public CI runs only this suite. Design: [docs/design/synthetic-suite.md](../../../docs/design/synthetic-suite.md).

| Package         | Contract (the agent's input)                                     | Oracle cases |
| --------------- | ---------------------------------------------------------------- | -----------: |
| `tea-timer`     | parse and write steeping times such as `3m30s`                   |           20 |
| `pantry-ledger` | a ledger of items on a shelf that never goes below zero          |           14 |
| `trail-slug`    | page names from trail titles, accents folded, cut at whole words |           13 |

Each package is a SHIP task of the suite format, version 1: `agent.json` holds the contract and
names the initial state, `assessment.json` names the reference and the oracle. The folders are
`initial/` (where the agent starts), `reference/` (the reference solution) and `oracle/` (the pytest
tests that decide, written from the contract alone). `inventory.json` lists every oracle case by
hand and maps each document identifier to its folder; `readSyntheticSuite` of
`@temrax/bench/synthetic` reads the suite exactly before any run uses it.

This folder is one Python project: `pyproject.toml` puts the reference folders on pytest's module
path and the oracle folders on its test paths. The reference state passes all 47 cases; with each
`reference/` replaced by its `initial/`, all 47 fail.
