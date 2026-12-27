For contributors and integrators reading `@temrax/runner-pytest` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/runner-pytest

The `pytest` runner plugin (REQ-STACK-006, REQ-STACK-008, REQ-STACK-010): the project's pytest suite
read through pytest's own JUnit report (`--junitxml`), with pytest's list mode
(`--collect-only`) as the case inventory. It depends on `@temrax/schema` and `@temrax/core` only
(dependency table row 3) and runs inside a stack adapter's process; the entry layer composes it
with `@temrax/stack-python`. Design: [docs/design/stack-python.md](../design/stack-python.md).

- **Tests:** the candidates pytest finds by default (`test_*.py`, `*_test.py`, doctest
  `test*.txt`), outside pytest's default `norecursedirs`, virtual environments and `__pycache__`,
  links not followed; more than 4,096, a path the records cannot carry or that holds `[`, or two
  candidates pytest would name alike, is unknown.
- **Command:** `python -B -m pytest --rootdir=. --junitxml=<report>`, the whole suite as the
  project's configuration selects it; tool `python`, which the core resolves to the project's own
  Python.
- **Listing:** `python -B -X utf8 -m pytest --collect-only --verbosity -1 -rN --color=no -W ignore
--rootdir=.` on stdout, saved at `<report without .xml>.list.txt`; read exactly (node IDs of
  members, unique, then `N test(s) collected in …` counting them); a deselection, a collection
  error, no case or other text refuses.
- **Qualification:** only the exact step it builds; an image obligation is `capture_unproven`.
- **Evidence:** one suite with pytest's own counts; the report must account for exactly the
  listed cases, each found by the `classname` and `name` pytest derives from its node ID (members
  pytest would name alike refuse first; a `file` attribute must name the case's own member); a failed call with a failed teardown
  counts once; a module skipped at collection has no case; a collection error, a case not listed,
  a listed case missing, an unknown mark, no case, a missing listing or an exit code other than 1
  with a failure and 0 without one throws `PytestRefusal`, which the adapter answers `tool_failed`.
