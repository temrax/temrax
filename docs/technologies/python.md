# Python (uv, Poetry, pytest, unittest)

Temrax supports Python repositories managed with **uv**, **Poetry**, **Hatch**, **Conda** or **pip / venv** running
**pytest**, including `unittest.TestCase` suites executed through pytest. In a uv or Poetry environment
without pytest it runs the project's own `python -m unittest` call.

## How `temrax init` configures Python projects

| Project layout                                                                        | Adapter                         | Test command                                                                                                         |
| ------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **uv** (`uv.lock` or `[tool.uv]` in `pyproject.toml`)                                 | `command` (`schemaVersion: 10`) | `uv run --offline --no-sync python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml` |
| **Poetry** (`poetry.lock`)                                                            | `command` (`schemaVersion: 10`) | `poetry run python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml`                 |
| **Hatch** (`[tool.hatch.envs...]`)                                                    | `command` (`schemaVersion: 10`) | `hatch run python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml`                  |
| **Conda** (a direct Python dependency in `environment.yml` or `environment.yaml`)     | `command` (`schemaVersion: 10`) | `python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml`                            |
| **Plain pip / venv** (`pyproject.toml`, `pytest.ini`, `requirements.txt`, `setup.py`) | `python` (`schemaVersion: 7`)   | Existing `stack-python` adapter (`python -m pytest --rootdir=. --junitxml=<report>`)                                 |
| **Mixed-language repository** (e.g. Node + Python)                                    | `command` (`schemaVersion: 10`) | The selected manager or `python -B -m pytest` alongside the other commands                                           |

On repeat setup, an existing Python adapter keeps running pytest at the repository root.
Check the setup notes for commands left out of that configuration, including other languages
such as Ruby. The `notCovered` list identifies their project folders.

Both `uv` and `Poetry` run through the project test command adapter (`docs/design/test-commands.md`)
with pytest's native JUnit XML output (`--junitxml={reports}/pytest.xml`). No extra reporter
package is required.

- `temrax init` refuses repositories that track competing package managers (`uv.lock` together with
  `poetry.lock`, or conflicting `[tool.uv]` and `[tool.poetry]` configuration) or bare unsupported
  managers without standard Python manifests (`Pipfile`, `pdm.lock`, `pixi.lock`). Poetry is
  selected only when `poetry.lock` is tracked — never solely from a `poetry-core` build backend. A
  `uv` project that keeps `poetry-core` as its PEP 517 build backend is configured as `uv`, and
  projects with standard Python manifests (`pyproject.toml`, `pytest.ini`, `requirements.txt`,
  `setup.py`) stay set up even if `pdm.lock` or `Pipfile` is also tracked.
- `temrax init` refuses instead of emitting a broken `pytest` command when `manage.py` is tracked
  without `pytest` declared (or when a locked `uv` or Poetry project does not declare `pytest`),
  and reads Django `--ds` and `--ignore` flags from `tox.ini` `[testenv]` commands when the pytest
  section itself sets no `DJANGO_SETTINGS_MODULE` (refusing with a runnable `--test-command` line
  when `tox.ini` defines multiple settings variants).
- Tests that pytest would not collect — non-matching test-defining files (outside `test_*.py`,
  `*_test.py`, and configured `python_files`), Django `tests.py`, nested lockfiles or nested pytest
  configurations **with Python test files** (empty nested lockfile/pytest folders without tests are
  ignored; when a nested lockfile folder has tests beside root tests, the root command passes
  `--ignore=<folder>` and names it under `notRun`; when only nested lockfile folders have tests,
  each runs directly in its own folder), Behave `.feature` files, Robot Framework `.robot` files,
  test folders left out of `testpaths`, tests deselected through `addopts` (`-m`, `-k`, `--ignore`,
  `--ignore-glob`, `--deselect`), and Python parts whose only tests lie under `examples/` — are
  reported under `notRun` while the rest is configured; `temrax init` stops only when nothing at
  all would run. Helper modules that only import `pytest` or `unittest` without defining tests
  never trigger false warnings or refusals.
- `uv` workspaces (`[tool.uv.workspace]`) are recognized once at the workspace root and run all
  member test suites in one root `pytest` invocation.
- Bare `pytest` is configured only when nothing shows that the project keeps test suites apart.
  `temrax init` inspects folder layout (`integration*`, `e2e*`, `playwright`, and similar suites
  beside `unit*` or inside collected tests) together with `Makefile` (`test`/`tests`/`unit_tests`),
  `tox.ini`, `noxfile.py`, `justfile`, and `.github/workflows/*.yml` as text only:
  - When the project's own build or workflow file declares a single plain narrow command (for
    example a unit directory, `--ignore=...`, or `-m "..."`, or `./tests/` beside `--doctest-glob`),
    `temrax init` emits that narrow command and lists every excluded suite, filter, or doctest set
    under `notRun`.
  - When suites are kept apart without a single plain narrow command — or CI runs a custom wrapper
    script such as `scripts/run_tests.sh` instead of bare `pytest` — `temrax init` refuses (or
    lists the Python part under `notRun` beside a larger covered technology) and prints the
    project's own command line so you can configure `--test-command` and `--test-reports` explicitly.
  - When a `Makefile` `test` target, `tox.ini` default environment, `noxfile.py`, or CI workflow
    runs bare `pytest`, bare `pytest` stays unchanged. So it does when a workflow runs the unit
    and the integration tests of the project in one call.
  - For a project in a folder, `temrax init` also reads the `Makefile` and the workflows in the root of the
    repository. A call counts when it runs in that folder or names nothing but paths in it.

## Discovery limits

- Temrax runs what `pytest` alone runs in the project; test folders outside `testpaths` and tests
  that `addopts` deselects are reported under `notRun`, and projects that have a second command for
  them (for example `tests/integration`) configure both commands explicitly with `--test-command`
  and `--test-reports`.
- Folders holding environments, dependencies, examples, or test data (`.venv/`, `venv/`, `vendor/`,
  `_vendored/`, `third_party/`, `fixtures/`, `examples/`, `samples/`, `docs/`, `testdata/`) are
  skipped when looking for Python tests or nested lockfiles (except that a Python part whose only
  tests lie under `examples/` is reported under `notRun`).

## Environment and synchronization

### uv

- Synchronize the environment before running `temrax deliver`:

  ```sh
  uv sync --frozen
  ```

- Verification runs `uv run --offline --no-sync`: tests run against the environment **as it is
  currently installed**, with no network access and no lockfile changes. Whenever `pyproject.toml`
  or `uv.lock` changes, run `uv sync --frozen` before `temrax deliver`.
- **In-project `.venv/`:** add `.venv/` to the repository's root `.gitignore`. Even though `uv`
  creates `.venv/.gitignore` with `*` (which hides `.venv/` from `git status`), Temrax inspects the
  root ignore rules and stops with `dirty_tree` if `.venv/` is not ignored by the repository itself.
- **External environment:** set `UV_PROJECT_ENVIRONMENT` to a directory outside the checkout and
  run `uv sync --frozen`. The preset forwards `UV_PROJECT_ENVIRONMENT`, `UV_PYTHON_INSTALL_DIR`,
  and `APPDATA` (for uv's managed Python installations on Windows).
- If `uv run --offline --no-sync` runs before `uv sync`, `uv` creates an empty `.venv/` and exits
  nonzero. Always synchronize first.

### Poetry

- Install dependencies before running `temrax deliver`:

  ```sh
  poetry install
  ```

- Verification runs `poetry run`: tests run against the environment **as it is currently
  installed** (Poetry's default external virtualenv cache, or `.venv/` if `virtualenvs.in-project`
  is enabled). Whenever `pyproject.toml` or `poetry.lock` changes, run `poetry install` before
  `temrax deliver`.
- If `virtualenvs.in-project = true` is used (for example via `poetry.toml`), add `.venv/` to the
  repository's root `.gitignore`.
- The preset forwards `POETRY_VIRTUALENVS_PATH`, `POETRY_VIRTUALENVS_IN_PROJECT`, `VIRTUAL_ENV`,
  and `APPDATA` (for `%APPDATA%\pypoetry\config.toml` on Windows).

### Hatch and Conda

For Hatch, include pytest in the default environment. In each new checkout run
`hatch run python -B -m pytest --version` before verification. A build backend of
`hatchling` alone leaves the plain Python setup in place.

For Conda, activate the environment outside the checkout before starting Temrax.
The environment file must declare Python directly under `dependencies`. Entries
nested under an installer such as `pip` do not select Conda.

### Plain pip / venv

- Plain projects that need no extra arguments or custom file patterns keep the `python` stack adapter (`schemaVersion: 7`). Activate a trusted external virtual environment (for example plain `python3 -m venv`,
  `uv`, or `Poetry`, or set `TEMRAX_PYTHON` to its interpreter outside the checkout) and add
  `__pycache__/` and `.pytest_cache/` to `.gitignore`.

## Caches and working-tree hygiene

The pytest commands on the command adapter use `python -B` to prevent bytecode files and
pass `-o cache_dir={reports}/pytest-cache`, redirecting
`.pytest_cache/` and the JUnit XML report into the fresh per-run `{reports}` directory outside the
checkout. That keeps pytest's `cache` fixture working while leaving no untracked files and no empty
directories in the working tree.

## `unittest`

Python's standard-library `unittest` (`python -m unittest discover`) writes only human-readable
text to `stderr` and produces no machine-readable report file by itself.

**uv and Poetry projects that declare no pytest** keep their own call. `temrax init` looks for
`python -m unittest` in the workflows first, then in the `Makefile`, `justfile` and `tox.ini`, then in the
commands of the README. It adds `.config/temrax-unittest.py` to the project, to be committed with the configuration, and sets up
`uv run --offline --no-sync python -B .config/temrax-unittest.py {reports}/unittest.xml` or
`poetry run python -B .config/temrax-unittest.py {reports}/unittest.xml` with the arguments of that
call. Unittest discovery can include names such as `tests.py` and `testMath.py` outside pytest's
default patterns. The script needs nothing but Python. It lets `unittest` find and run the tests and writes one case for
each of them:

- A failing `subTest` fails its test. A class or a module that does not start is a failed case of its own.
- Skipped tests and expected failures count as skipped, an unexpected success as failed.
- It uses no network and writes only the report, into the folder that Temrax makes for each run.
- Setup never overwrites a file of that name: a foreign one stops it with `init_conflict`, and one that you changed
  stays. When the script is gone, `temrax init` puts it back.
- Tests that the call does not load are named under `notRun`, and so is a `-k` filter.
- Without such a call, with several different ones, or with one that Temrax cannot read, setup is refused
  and prints the line of the project.

In every other project two options work cleanly:

1. **Recommended — run existing `unittest.TestCase` tests with pytest:** `pytest` discovers and
   executes `unittest.TestCase` classes, `setUp`/`tearDown`, `self.assert*`, and `@unittest.skip`
   without changing test code, and writes JUnit XML natively. Add `pytest` to the project's
   environment (or dev dependencies). When `temrax init` sees `unittest` test files without a
   declared `pytest` dependency, it keeps the configuration unchanged and prints a note that pytest
   must be installed.
2. **Manual reporter command:** install a JUnit reporter package such as `unittest-xml-reporting`
   (`xmlrunner`) and configure `temrax init --test-command ... --test-reports ...` explicitly.

## What the base decides vs what a pull request can change (`addopts`)

In `uv` and `Poetry` projects running through `adapter: "command"`, Temrax reads `temrax.config.json`
from the **base commit** only:

- **Decided by the base:** the test tool (`uv` or `poetry`), `--offline --no-sync`, `python -B`,
  `-o cache_dir={reports}/pytest-cache`, the JUnit report destination `{reports}/pytest.xml`, and
  the forwarded environment variable names. Because `{reports}/pytest-cache` is created fresh and
  empty outside the checkout on every run, cache-based deselection flags such as `--lf` or `--ff`
  in `addopts` find no prior failure cache and still run the full suite without dirtying the tree.
- **Configurable in the working tree (pull request):** pytest reads `pyproject.toml`, `pytest.ini`,
  `setup.cfg`, `tox.ini`, and `conftest.py` from the checked-out revision, including
  `[tool.pytest.ini_options] addopts`, `testpaths`, and `norecursedirs`.
  - If `addopts` deselects **all** tests (`-k` matching nothing), pytest exits `5` (`0` tests) and
    Temrax marks the run **red** (`red_evidence`). If all collected tests are skipped, pytest exits
    `0` with `0` passed cases and Temrax **blocks** the run (`no_results`).
  - If a pull request narrows `addopts` (for example `-k <subset>` or `--ignore=<dir>`) so that
    some tests are skipped from collection while at least one test still passes, pytest exits `0`
    and writes only the selected cases to JUnit XML. Review changes to `pyproject.toml`,
    `pytest.ini`, and `conftest.py` in pull requests, or lock `addopts` from the base by passing
    `-o addopts=...` in `temrax.config.json`.
