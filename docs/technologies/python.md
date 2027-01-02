# Python (uv, Poetry, Hatch, Conda, pytest, unittest)

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus Python with `pytest` installed in your `uv`, Poetry, Hatch, Conda, in-project `.venv/`, or external virtual environment (`uv`, `poetry`, and `hatch` must be on `PATH` outside the checkout). Temrax enforces no specific Python or pytest minor version beyond pytest supporting `--junitxml` and `-o cache_dir`.

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

Temrax supports Python repositories managed with **uv**, **Poetry**, **Hatch**, **Conda**, or
**pip / venv** running **pytest**, including `unittest.TestCase` suites executed through pytest. In
a uv or Poetry environment without pytest it runs the project's own `python -m unittest` call.

## How `temrax init` configures Python projects

| Project layout                                                                                     | Adapter                         | Test command                                                                                                         |
| -------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **uv** (`uv.lock` or `[tool.uv]` in `pyproject.toml`)                                              | `command` (`schemaVersion: 10`) | `uv run --offline --no-sync python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml` |
| **Poetry** (`poetry.lock`)                                                                         | `command` (`schemaVersion: 10`) | `poetry run python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml`                 |
| **Hatch** (`[tool.hatch.envs.default]` with `pytest`)                                              | `command` (`schemaVersion: 10`) | `hatch run python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml`                  |
| **Conda** (a direct Python dependency in `environment.yml` or `environment.yaml`)                  | `command` (`schemaVersion: 10`) | `python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml` (inside `CONDA_PREFIX`)    |
| **Plain pip / venv** (`pyproject.toml`, `pytest.ini`, `setup.cfg`, `requirements.txt`, `setup.py`) | `python` (`schemaVersion: 7`)   | Existing `stack-python` adapter (`python -B -m pytest --rootdir=. --junitxml=<report>`)                              |
| **Mixed-language or `tox.ini`/nested-ignore Python repository**                                    | `command` (`schemaVersion: 10`) | The selected manager or `python -B -m pytest` (with `-o cache_dir={reports}/pytest-cache`) alongside other commands  |

For a new pip or venv setup, Temrax uses the pytest command with a JUnit report when `addopts`
enables coverage (`--cov`), collects doctests or filters individual tests with a selector such
as `-k`. A single negative marker such as `-m "not slow"` can still use the Python adapter when
there is only one pytest configuration file.

For a package beside the tests, start them with `python -m pytest` so Python looks in this folder first.

On repeat setup, an existing Python adapter keeps running pytest at the repository root.
Check the setup notes for commands left out of that configuration, including other languages
such as Ruby. The `notCovered` list identifies their project folders.

The uv, Poetry, Hatch and Conda presets and other command-mode Python projects run through the
[project test command adapter](../design/test-commands.md) with pytest's native JUnit XML output
(`--junitxml={reports}/pytest.xml`). No extra reporter package is required.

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
  `--ignore-glob`, `--deselect`), separate installable Python packages under `example/` or
  `examples/` beside root tests (ignored with `--ignore=<folder>`), and Python parts whose only
  tests lie under `examples/` — are reported under `notRun` while the rest is configured. For
  example, `temrax init` can stop when nothing at all would run, or when duplicate collected test
  module names without `__init__.py` would fail collection under default prepend import mode
  (printing a copyable `--import-mode=importlib` setup line). Helper modules that only import
  `pytest` or `unittest` without defining tests do not count as uncollected test files.
- `uv` workspaces (`[tool.uv.workspace]`) are recognized once at the workspace root and run all
  member test suites in one root `pytest` invocation.
- Bare `pytest` is configured only when nothing shows that the project keeps test suites apart.
  `temrax init` inspects folder layout (`integration*`, `e2e*`, `playwright`, and similar suites
  beside `unit*` or inside collected tests) together with `Makefile` (`test`/`tests`/`unit_tests`),
  `tox.ini`, `noxfile.py`, `justfile`, and `.github/workflows/*.yml` as text only:
  - When the project's own build or workflow file declares a single plain narrow command (for
    example a unit directory, `--ignore=...`, or `-m "..."`, or `./tests/` beside `--doctest-glob`),
    `temrax init` emits that narrow command and lists the exclusions it recognizes under `notRun`.
  - When suites are kept apart without a single plain narrow command — or CI runs a custom wrapper
    script such as `scripts/run_tests.sh` instead of bare `pytest` — `temrax init` refuses (or
    lists the Python part under `notRun` beside a larger covered technology) and prints the
    project's own command line so you can configure `--test-command` and `--test-reports` explicitly.
  - When a `Makefile` `test` target, `tox.ini` default environment, `noxfile.py`, or CI workflow
    runs bare `pytest`, bare `pytest` stays unchanged. So it does when a workflow runs the unit
    and the integration tests of the project in one call.
  - For a project in a folder, `temrax init` also reads the `Makefile` and the workflows in the
    root of the repository. A call counts when it runs in that folder or names nothing but paths in
    it.

When an editable installation points to a missing folder or to a copy with different tracked files, Temrax adds this checkout's source folder after any project entries on `PYTHONPATH`.
Temrax never adds the project root. In a flat project, running `pytest` directly can still load the installed copy.
Python ignores that path with `-I` or `-E`. A project's `conftest.py` can put another folder first, as can compiled editable builds with meson-python or scikit-build-core.
Without a matching path in a `.pth` file, Temrax adds `src` only when that installation's `top_level.txt` names a package or module under `src` in either checkout. Installations without either clue, such as Hatchling with `dev-mode-exact`, get no additional path.
A strict setuptools installation with sources under `src/python` can still use the other copy, as can imports of removed top-level packages or parts of namespace packages.

Configured commands pass an absolute source path to child processes. With the built-in pytest adapter, a test that starts Python in another folder can still load the installed copy there.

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
- **In-project `.venv/`:** `temrax init` adds `.venv/` (and declared tool caches such as
  `.pytest_cache/`, `.hypothesis/`, `.ruff_cache/`, and `.mypy_cache/`) to the repository's root
  `.gitignore` automatically when missing. Even though `uv` creates `.venv/.gitignore` with `*`
  (which hides `.venv/` from `git status`), Temrax inspects the project's committed ignore rules
  and stops with `dirty_tree` if `.venv/` is not ignored by a committed `.gitignore`.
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
- If `virtualenvs.in-project = true` is used (for example via `poetry.toml`), keep `.venv/`
  ignored in the repository's committed `.gitignore`.
- The preset forwards `POETRY_VIRTUALENVS_PATH`, `POETRY_VIRTUALENVS_IN_PROJECT`, `VIRTUAL_ENV`,
  and `APPDATA` (for `%APPDATA%\pypoetry\config.toml` on Windows).

### Hatch and Conda

Hatch is selected when `[tool.hatch.envs.default]` declares `pytest` (directly, through enabled
features, or in default scripts). In each new checkout run
`hatch run python -B -m pytest --version` before verification. The preset forwards
`HATCH_DATA_DIR`, `HATCH_CACHE_DIR`, `HATCH_ENV_TYPE_VIRTUAL_PATH`, `XDG_DATA_HOME`,
`XDG_CACHE_HOME`, and `APPDATA`. A build backend of `hatchling` or non-default Hatch environments
without `pytest` in `default` leave the plain Python setup in place.

For Conda, activate an environment you own outside the checkout before starting Temrax.
For example, run `conda create -y -n trial python=3.13 pytest` and `conda activate trial`.
Plain pytest projects can use the built-in Python adapter without an `environment.yml`.
Without a project virtual environment, both adapters look for Python under `CONDA_PREFIX`
(in `bin/` on macOS and Linux, directly in the environment on Windows).
Install pytest in that environment with `conda install pytest`,
including when you use `base`. Temrax checks for pytest in the environment's own
`site-packages` without starting Python during setup or diagnosis.

To select the Conda command preset, declare Python directly under `dependencies` in
`environment.yml` or `environment.yaml`. Entries nested under an installer such as
`pip` do not select the preset. Conda and command-mode `pip` setups forward `VIRTUAL_ENV`,
`CONDA_PREFIX`, `CONDA_DEFAULT_ENV`, and `APPDATA`.

### Plain pip / venv and in-project virtual environments

Plain projects that need no extra arguments or custom file patterns keep the `python` stack adapter
(`schemaVersion: 7`). Add `__pycache__/` to `.gitignore`; built-in `runner-pytest` sets
`PYTHONDONTWRITEBYTECODE=1` and redirects pytest's cache outside the checkout (`-o cache_dir=...`)
so `.pytest_cache/` does not dirty the working tree.

Verification (`verify run` and `deliver`) resolves Python in order — `--python` / `TEMRAX_PYTHON`,
then `VIRTUAL_ENV` (external or validated in-project), then a sole validated in-project virtual
environment (such as `.venv/` or `venv/`), then external `CONDA_PREFIX` for both adapters,
and for command-mode `python` in a main checkout (never a linked worktree) `python` on `PATH`
outside the checkout:

- **External virtual environment:** create a regular PEP 405 environment outside the checkout
  (`python3 -m venv`, on Windows `py -3 -m venv` or `python -m venv`, `uv`, or Poetry — no `--copies` needed)
  and activate it (`VIRTUAL_ENV`), or point `--python` / `TEMRAX_PYTHON` to its interpreter.
  `VIRTUAL_ENV` and a project environment both take precedence over an activated Conda `base`.
- **In-project virtual environment (`.venv/`, `venv/`):** accepted under six terms (for both
  `adapter: "python"` and `adapter: "command"` plain `python`/`python3` commands):
  1. Regular non-symlink directories with nothing tracked in Git HEAD or the index
     (`python_env_tracked`).
  2. Ignored by a **committed** project `.gitignore` — not an uncommitted `.gitignore`, not
     personal excludes, not `.git/info/exclude`, and not `.venv/.gitignore` alone
     (`python_env_unignored`, advising you to add the folder to `.gitignore` and commit it).
  3. Regular non-symlink `pyvenv.cfg` whose `home` resolves strictly outside the checkout
     (`python_env_unsafe_home` / `python_env_invalid`).
  4. Valid interpreter inside `bin/` or `Scripts/` without a second `pyvenv.cfg` beside it and whose
     symlinks resolve outside the checkout (`python_env_invalid` / `python_env_unsafe_home`).
  5. Activated via `VIRTUAL_ENV`, or the sole `pyvenv.cfg` folder found from the checkout root
     through the command's working directory (`python_env_ambiguous` when more than one exists).
  6. Named visibly under `pythonEnvironment` in `verify run` and `deliver` JSON output (including
     reused runs and `inventory_missing` refusals) and bound into the verification environment
     profile digest. A linked Git worktree needs a virtual environment of its own or an external
     one selected as above. Without either it refuses with `missing_python` instead of reaching back
     into another checkout's `.venv/`.

## Caches and working-tree hygiene

All paths pass `python -B` to avoid writing `__pycache__/` bytecode files (and `adapter: "python"`
also sets `PYTHONDONTWRITEBYTECODE=1`). Both `adapter: "python"` (`runner-pytest`) and the `uv`,
Poetry, Hatch, Conda, and command-mode `python` commands pass `-o cache_dir={reports}/pytest-cache`
(or the runner's private report folder), redirecting `.pytest_cache/` and the JUnit XML report into
the fresh per-run directory outside the checkout. That keeps pytest's `cache` fixture working while
leaving no untracked files and no empty directories in the working tree. Built-in `runner-pytest`
also normalizes ephemeral memory addresses inside complete Python object, function, cell, bound
method, and generator representations during case matching (preserving literal comparisons and
incomplete representations and naming the first unmatched test in `hint` on `foreign_case`) and
handles pytest 9 `unittest.TestCase.subTest(...)` suites cleanly.

## `unittest`

Python's standard-library `unittest` (`python -m unittest discover`) writes only human-readable
text to `stderr` and produces no machine-readable report file by itself.

**uv and Poetry projects that declare no pytest** keep their own call. `temrax init` looks for
`python -m unittest` in the workflows first, then in the `Makefile`, `justfile` and `tox.ini`, then
in the commands of the README. It adds `.config/temrax-unittest.py` to the project, to be committed
with the configuration, and sets up
`uv run --offline --no-sync python -B .config/temrax-unittest.py {reports}/unittest.xml` or
`poetry run python -B .config/temrax-unittest.py {reports}/unittest.xml` with the arguments of that
call. Unittest discovery can include names such as `tests.py` and `testMath.py` outside pytest's
default patterns. The script needs nothing but Python. It lets `unittest` find and run the tests
and writes one case for each of them:

- A failing `subTest` fails its test. A class or a module that does not start is a failed case of
  its own.
- Skipped tests and expected failures count as skipped, an unexpected success as failed.
- It uses no network and writes only the report, into the folder that Temrax makes for each run.
- Setup never overwrites a file of that name: a foreign one stops it with `init_conflict`, and one
  that you changed stays. When the script is gone, `temrax init` puts it back.
- Tests that the call does not load are named under `notRun`, and so is a `-k` filter.
- Without such a call, with several different ones, or with one that Temrax cannot read, setup is
  refused and prints the line of the project.

In every other project two options work cleanly:

1. **Recommended — run existing `unittest.TestCase` tests with pytest:** `pytest` discovers and
   executes `unittest.TestCase` classes, `setUp`/`tearDown`, `self.assert*`, and `@unittest.skip`
   without changing test code, and writes JUnit XML natively. Add `pytest` to the project's
   environment (or dev dependencies). When `temrax init` sees `unittest` test files without a
   declared `pytest` dependency, it keeps the configuration unchanged and prints a note that pytest
   must be installed.
2. **Manual reporter command:** install a JUnit reporter package such as `unittest-xml-reporting`
   (`xmlrunner`) and configure `temrax init --test-command ... --test-reports ...` explicitly.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test:

- **pytest:** add `record_property` as a test parameter (`def test_...(record_property):`) and call
  `record_property("balance-after", str(x))` once per name. If warnings under `xunit2` fail the
  test, set `junit_family` to `xunit1` in your existing pytest configuration.
- **Python `unittest` (without pytest):**
  `if p := os.environ.get("TEMRAX_PROOF"): f = open(p, "a", encoding="utf-8", newline="\n"); f.write(f"balance-after={x}\n"); f.close()`

See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).

## What the base decides vs what a pull request can change (`addopts`)

In `uv`, Poetry, Hatch, Conda, and command-mode Python projects running through
`adapter: "command"`, Temrax reads `temrax.config.json` from the **base commit** only:

- **Decided by the base:** the test tool (`uv`, `poetry`, `hatch`, or `python`), `--offline --no-sync`
  (for `uv`), `python -B`, `-o cache_dir={reports}/pytest-cache`, the JUnit report destination
  `{reports}/pytest.xml`, and the forwarded environment variable names. Because
  `{reports}/pytest-cache` is created fresh and empty outside the checkout on every run,
  cache-based deselection flags such as `--lf` or `--ff` in `addopts` find no prior failure cache
  and still run the full suite without dirtying the tree.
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
