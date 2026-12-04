# Design note: `stack-python` and the `pytest` runner

Scope: the second stack (REQ-STACK-008, claim 14 with the synthetic suite of the next package) and
REQ-STACK-001 to -004, -006 and the Python part of -010; REQ-CONFIG-005; claim 8 at the runner's
input boundary and claim 18 at the runner boundary; records
[0004](../architecture/adr/0004-stack-and-runner-adapters.md) decisions 1, 2, 6 to 11. It uses the
stack-adapter protocol and the evidence interfaces of [verify contracts](verify-contracts.md) and
follows the composition of [`stack-node`](stack-node.md). Written new.

**Packages.** `@temrax/stack-python` (the five adapter parts) and `@temrax/runner-pytest` (the
runner plugin) are dependency table row 3 (`schema` and `core` only). The entry layer composes
them: `temrax`'s `stacks.ts` installs the adapter `python` with the runner `pytest`, and the program
`stack-adapter.ts` answers one request with `<program> python`, run through the supervisor like the
`node` adapter. The adapter is Temrax code on Temrax's Node; it starts no process and never runs
Python. `stack-python` asks a runner for its `PythonRunner` contract (test kind, test files,
command, listing, the readers of the listing and the report); `runner-pytest` implements it
structurally.

**Tier 1, whole suite (REQ-STACK-003).** Every change affects the whole suite: `affected` answers
one group per runner holding all of its test files and names the changed paths no layout rule maps
as `unknown`. The test step runs pytest's whole suite as the project's own configuration selects it
and names no member on its command line; a group must be the runner's whole file set. Its listing,
pytest's own collection, decides which files run. A runner that cannot read the project or an empty
suite is `unavailable`, never an empty selection.

**Test files.** The candidates are found as pytest finds them by default: below the checkout, files
named `test_*.py` or `*_test.py` and doctest files `test*.txt`, names matched without regard to
case; directories that pytest's default `norecursedirs` names (`*.egg`, `.*`, `_darcs`, `build`,
`CVS`, `dist`, `node_modules`, `venv`, `{arch}`), virtual environments (a `pyvenv.cfg` or
`conda-meta/history` file) and `__pycache__` are skipped; links are not followed. The project's
configuration and `conftest.py` are code and settings the adapter does not evaluate: a candidate
pytest does not collect has no cases, and a file pytest collects that is not a candidate fails the
listing, so the start blocks. More than 4,096 files, a path the records cannot carry or that holds
`[`, or two candidates pytest would name alike (one's dotted path equal to the other's or followed
by a `.` in it, as `tests/test_a.py` and `tests/test_a/test_b.py`) make the suite unknown.

**Layout.** `test` for a candidate; `configuration` for `pyproject.toml`, `setup.cfg`, `setup.py`,
`tox.ini`, `pytest.ini`, `.pytest.ini`, `conftest.py`, `noxfile.py`, `requirements*.txt`, Pipenv,
Poetry, PDM and uv lock files, `.python-version` and `MANIFEST.in`; `source` for `.py` and `.pyi`;
`documentation` for Markdown and reStructuredText; anything else unmapped. No fixed steps: a Python
project has no compiler of the stack's own, and its static tools are configuration this package does
not read.

**Command.** `python -m pytest --rootdir=. --junitxml=<report>` in the checkout; `python` is a tool
name the core resolves to the project's own Python from trusted settings, never one Temrax picks
(as REQ-STACK-007 for Node). `--rootdir=.` keeps node IDs relative to the checkout. As every
`python -m` run, it puts the working folder first on the module path, as the project runs pytest
itself; the project's code and configuration run with the run's permissions (record 0004 decision
10: no sandbox). pytest creates the report's folder itself.

**Listing (pytest's list mode).** `python -X utf8 -m pytest --collect-only --verbosity -1 -rN
--color=no -W ignore --rootdir=.`, stdout saved by the core at `.temrax/reports/<step>.list.txt`:
one node ID per collected case, an empty line and the summary. UTF-8 mode makes the output UTF-8 on
every platform; `--verbosity -1` and `-rN` override a configured verbosity and summary; `-W ignore`
keeps warning text out. The reader takes exactly that text (one line ending throughout): each line a
node ID `<candidate>::<name>`, unique, then `N test(s) collected in <duration>` with N the number of
lines and at least one. A deselection (for example `-k`, `-m` or `--lf` from the configuration), a
collection error, no case, any other line or text that is not UTF-8 fails the listing: the start
blocks. The inventory is the number of listed cases per candidate.

**Evidence (REQ-STACK-002, claim 18).** The step's JUnit report, read with `@temrax/schema/junit`,
must account for exactly the listed cases: pytest writes each case as `classname` and `name` derived
from its node ID (the path with `/` as `.` and `.py` dropped, the class names, the last name with
its parameters), so each listed node ID has one expected pair; members pytest would name alike, or
two listed IDs with one pair, refuse before any case is attributed. One suite only, with pytest's
own counts exactly: `tests` the written entries, `failures`, `errors` and `skipped` the entries
with each mark. Where pytest writes a case's `file` (family `xunit1`), it must be the case's own
member (with the platform's separator, a file entry's with `/`). A case is passed without a mark, failed with a failure or an error, skipped with a
`pytest.skip` or `pytest.xfail` skip; any other mark refuses. A test whose call failed and whose
teardown failed is written twice (failure, then error) and counts once as failed; any other repeat
refuses. pytest's entry for a whole file (an empty `classname` and the file's dotted path) is no
case: a module skipped at collection gives its file no cases, and none of its cases may be listed;
a collection error refuses. A listed
case missing from the report, a case not listed, no case at all, a missing listing or report, or an
exit code other than 1 with a failure and 0 without one gives no result (`tool_failed`). Edge cases
that also refuse rather than count: a test whose setup and teardown both fail (pytest's counts then
contradict its cases), and node IDs pytest may form differently in another version.

**What the core does with it (later packages).** Resolve `python` to the project's own Python from
trusted settings; run each step's listing through the supervisor before dispatch and pass its saved
report; remove stale outputs and listings before dispatch; treat `failed` inventories, `tool_failed`,
`unavailable` and blocked qualifications as blocking. pytest writes its cache folder
`.pytest_cache` in the checkout; options in the project's configuration that read it to deselect
cases show as a deselection in the listing. A plugin that retries failing tests (for example a rerun
plugin) leaves only the last attempt in JUnit; such plugins are the project's configuration and a
residual of tier 1.

**Threat model.** External boundary, read exactly: request text (the protocol reader), the JUnit
report bytes, the listing text, the checkout's file names. In scope: a run with no cases or an
unreadable report counted green; the runner started outside the supervisor or with an interpreter
Temrax chose; an argument passed through to a tool or a shell; an adapter that calls back into the
core; evidence of one runner used for another obligation. Internal boundary, trusted: values between
Temrax modules; hostile objects from own callers are out of scope. Out of scope: test quality of the
project, performance.
