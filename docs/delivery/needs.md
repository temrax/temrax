# What Temrax needs and what it does

Temrax tests code changes on the developer’s computer. It can arrange a review and deliver
a change through a GitHub pull request or directly to another supported Git server. This guide
helps you assess Temrax for company use. It covers single-user mode first, then the modes
that need additional permissions.

## In short

- Temrax is a command line. It starts only when someone calls it, with the rights of that person.
  After delivery on GitHub a short-lived background process can collect the cost figures.
- It installs no service or autostart and needs no administrator rights. Only `temrax ui` can open
  a port. Its [live page](#network) uses `127.0.0.1` until you close the tab or press Ctrl+C.
  Use `--file` for one call or set `TEMRAX_UI=file` for future calls.
- Temrax sends nothing to us. There is no telemetry or update check.
- It runs the project tests. On GitHub it uses `git` and `gh`. On other supported Git hosts,
  a single user can deliver through Git with permission to advance the default branch.
- To count tokens it reads the local session files of Claude Code, Codex and Antigravity. They hold
  whole conversations. Temrax keeps only figures and a few short text fields. The live page
  receives the report on this computer. It receives no conversations.
- A review by an AI model is off until the project releases files for a provider. The model then
  reads a copy of the released files and nothing else. Where a client such as Codex does the
  reading, its own sandbox or permission rules hold it to that copy, and Temrax tests this first.
- Everything beyond that is off until someone switches it on in the configuration of the project:
  see [Modes that may do more](#modes-that-may-do-more).

## What Temrax does not protect

- The tests of a project run with your rights. Temrax is no sandbox. In a repository that you do
  not trust, the commands in [this table](#which-commands-run-code-of-the-project) run its code, as
  `npm test` does.
- Without a protection rule on GitHub, Temrax binds only what lands through Temrax.
- Every program with your rights can write the records under `refs/temrax/*`.
- A review is the verdict of a model about text. The mechanics bind what it judges, not how well.
  More stands in [Guarantees and exclusions](guarantees.md) and [Known gaps](gaps.md).

## Before you approve

- **Who makes it.** Temrax is open source under the Apache-2.0 licence, maintained by one person,
  Bruno Persi, with no company behind it. It costs nothing and has no support contract. Questions
  and faults go to the issues of the repository; [SECURITY.md](../../SECURITY.md) says how to
  report a vulnerability and how we warn about one. Fixes land in the newest release only; older
  versions get a deprecation notice on npm when a vulnerability affects them.
- **Not yet:** a central lock above the configuration of a project, a list of components for each
  release, and a security test by an outside party. Until then your rules for the main branch on
  GitHub decide who can release files to a provider, and every package carries a provenance
  statement.
- **What we advise.** Approve one version and install it from the registry you trust with
  `npm install --global temrax@<version>`: with `npx temrax`, a repository can start its own copy
  instead of the approved one. Leave the non-strict read profile, the routed worker and a resource
  that needs Docker switched off until somebody has approved each of them.
- **Updating.** For a global install, run `npm install --global temrax@<version>` with the
  approved version. This leaves project settings, keys and records in place. The first run
  that needs a new helper installs it in its own version folder under `~/.temrax/helpers/`
  or `TEMRAX_HELPER_STORE`. Check that application control permits the new path. Temrax can
  remove older helper versions after seven days when no job uses them.
- **Old reports.** Temrax never deletes the records of verification runs, which hold test reports
  and the output of failed test commands. Delete the folder `~/.temrax/state/verify` yourself while
  no command runs; the next delivery finds no earlier record and verifies again.
- **Taking it out.** [Remove Temrax from a project](remove.md) names the commands for the
  repository, the refs and `~/.temrax`. Then `npm uninstall --global temrax` or clear the cache of
  `npx`, and on Windows delete `%LOCALAPPDATA%\Temrax`.

## What it needs

- Node.js 24.12 or later (24.x or 26.x) with npm, Git 2.38 or later (2.41 on Windows; also found in
  the Windows account folder under `AppData\Local\Programs\Git` or `scoop\apps\git\current`).
  GitHub delivery also needs GitHub CLI (`gh`) in its standard location with `gh` signed in.
- On Windows, open a normal terminal before cloning the project and running Temrax so that new
  folders belong to your account.
  Keep the project and your home folder on a local disk because Temrax runs Git without your
  personal `safe.directory` exceptions and checks its work folders locally.
- For GitHub, a repository on `github.com` or, for one user, a confirmed `*.ghe.com` or GitHub
  Enterprise Server 3.21+ host via `temrax init --github-host <hostname>`.
- For [direct delivery on other Git hosts](other-hosts.md), one HTTPS or SSH `origin` with
  non-interactive Git authentication. This path needs no `gh` or pull request.
- Windows 11 x64, Linux x64 or arm64, WSL2 with Windows interop disabled, or macOS with a logged-in
  desktop. [Platform evidence](guarantees.md#platform-evidence) says what was shown on each system
  and [Known gaps](gaps.md) what was not.
- On Windows, allow `cscript.exe` to run `check-storage.js` from the installation folder. It reads
  the owner and access list during setup and helper provisioning. It also checks each new private
  folder is empty and renames it into place without replacing an existing file or folder.
  For an active Conda environment, Temrax uses `whoami.exe` and `cscript.exe` with
  `conda-owner.js` to check who owns the environment folder. If either program cannot give
  an answer in time, Temrax tries `powershell.exe` once.
  Allow `python.exe` to run from `.temrax\helpers` in the user's folder, or
  name another folder with `TEMRAX_HELPER_STORE`; once active, a Node worker starts a `python.exe`
  child process running `check-storage.py` for subsequent folder checks in the same command. Under
  application control every program in [the table below](#which-programs-temrax-starts) needs a
  rule, the `sh.exe` of Git included.
  If Windows Script Host is disabled, Temrax cannot complete the initial folder check.
  Under AppLocker, `npx` needs permission to run programs from the npm cache.
  For `TEMRAX_HELPER_STORE`, choose a local folder where your account has full control and
  application policy permits the helper to run.

## What gets installed

- A release is 25 npm packages, `temrax` and 24 named `@temrax/*`, all ours and all of one version.
  Three optional packages (`@temrax/keeper-win32-x64`, `@temrax/keeper-darwin-x64` and
  `@temrax/keeper-darwin-arm64`) are filtered by operating system and processor, so Windows x64
  installs 23 packages and Linux x64 installs 22; a mirror needs the names that the lock file lists.
  The two small static Linux helpers (`keeper-linux-x64`, `keeper-linux-arm64`) and the Windows
  folder-check scripts (`check-storage.js`, `check-storage.py`) ship inside `@temrax/supervisor` on
  every system.
- No package has an install script: `npm install --ignore-scripts` changes nothing. Every package
  carries a provenance statement (a named workflow of the public repository built it from a tag on
  `main`), which `npm audit signatures` checks.
- Four packages contain native programs (`@temrax/supervisor` for Linux, plus the three optional
  `keeper-*` packages for Windows and macOS). Every native helper, every file of the Windows Python
  runtime, `keeper.py` and `check-storage.py` is pinned by its SHA-256 in the installation and
  checked before every start. Windows x64: the embeddable Python runtime 3.15.3 from python.org, 33
  unchanged files with 17.1 MB in all (omitting unused OpenSSL and SQLite modules), whose programs
  and libraries carry the signature of their publisher, and beside it our script `keeper.py`. Linux
  x64 and arm64: one helper of our own for each inside `@temrax/supervisor`, built statically with
  Zig 0.15.2 and musl as [the release page](releasing.md) describes, not signed. macOS: one helper
  of our own for each processor, signed ad hoc and not notarized.

## Which commands run code of the project

<!-- prettier-ignore -->
| Command | Does it run code of the project? |
| --- | --- |
| `verify run`, `deliver` | Yes. They list the tests and run them. |
| `gate` | Yes, when it is called for one user with GitHub and no green record exists yet. It then verifies the whole selection in a temporary work tree. |
| `verify plan`, `verify approve`, `verify confirm` | Yes. Listing the tests already loads code of the project. |
| `slot run`, `route --operation work` | Yes. `slot run` runs the command that you name, and the routed worker runs commands of its own in a work tree. |
| `qa`, `review run` | Temrax does not. The reviewing client gets read tools only: Codex runs with hooks and plugins switched off, Claude Code with one rule that allows the copy. In two trials with Antigravity a start hook that lay in the project did not run. That no client ever acts on a setting inside the released files is not verified; see [Known gaps](gaps.md#qualification). |
| `init`, `agents`, `observe`, `ui`, `doctor`, `host` | No. Temrax starts nothing from the project (client model lookups in `agents models --refresh`, `agents set` and "Look up again" on the live page run inside an empty temporary folder with project hooks disabled and refuse executables inside the checkout). The one exception is `doctor --verify-repository`. |

## Which programs Temrax starts

A test run must leave nothing behind, so Temrax starts each run through a small program, the
keeper, which watches the process tree of the run and ends it. Temrax starts each program below
from its standard location or its system folder. Where it has to look on the search path of your
terminal, for a client and on Linux for `xdg-open`, it skips every folder of the project. Apart from the test tools of the project, no program comes from the project folder or from a `node_modules` folder on `PATH`, under `npx` as well.

<!-- prettier-ignore -->
| Program | When | What for | Environment and sign-in |
| --- | --- | --- | --- |
| `git`, `gh` | `git` in nearly every command; `gh` in `init`, `deliver`, `qa`, `doctor`, and in `observe` with GitHub | Read the state of the repository and write Temrax's own records to `refs/temrax/*`; ask the GitHub API; land the change | The caller's environment. `gh` runs without `GH_HOST`, `GH_REPO`, `GH_DEBUG` and `DEBUG` and uses its own sign-in. The checking calls of `git` run without hooks and without the configuration of the user and the system |
| The test tools of the project | See the table above | The tests, as the configuration on the main branch names them | A short fixed list of variables and the names that the project lists; no tokens |
| `node`, the same program that runs Temrax | Everywhere. After Temrax merges on GitHub, one optional run in the background. During live `temrax ui`, one foreground service | Short helper programs of our own. The live command serves the page and refreshes the figures. The run in the background calls `git fetch`, and Git starts its shell and `gh` for the sign-in. If the owner [shares results](configuration-contract.md#share-the-results-of-landed-changes), it also calls `git push` for `refs/temrax/shared` and no other ref | The run in the background gets a new environment with `GH_TOKEN`, `GITHUB_TOKEN` and the proxy variables, where they are set |
| The keeper in `~/.temrax/helpers`: on Windows `python.exe` with `keeper.py` (and a separate `python.exe` child started by a Node worker running `check-storage.py`), on Linux and macOS a helper of our own | Every supervised run, until the run ends or reaches its time limit (one hour, 30 minutes for a review; both can be set) | Watches the process tree of one run; on Windows `check-storage.py` checks folder ownership and access lists once helper provisioning makes the reader active | No sign-in |
| Windows: `cscript.exe` with `check-storage.js`; `whoami.exe`, `icacls.exe` | During `init`, while provisioning the helper before the `python.exe` storage reader is active, and whenever a folder under `~/.temrax` is created | Check that Temrax's own folders belong to the user alone; make a new folder private | Only on folders of Temrax |
| Windows: `whoami.exe` and `cscript.exe` with `conda-owner.js` | When resolving an active Conda environment, including during `init` | Compare the owner of the Conda folder with the current user | Reading only |
| Windows: `reg.exe query`, `wevtutil.exe qe`; `powershell.exe` | Every verification run and `doctor`. PowerShell also runs once if the Conda owner check gives no usable answer. | Read the state of Smart App Control for the record, name processes left by a test command, check whether a cloned repository belongs to Administrators and provide the fallback Conda owner check | Reading only |
| Windows: `tasklist.exe`, `explorer.exe`; `taskkill.exe`; `cmd.exe /d /s /c` | `temrax ui`; only when the fetch in the background hangs; only when the test command is a `.cmd` file | Open the page in the browser; end exactly this fetch; start this file | None; `cmd.exe` as the tests |
| Linux: `xdg-mime`, `xdg-open`. WSL: `/usr/bin/wslpath`; where Windows interop is on, which the supervised commands refuse, also `tasklist.exe` and `explorer.exe` of Windows | `temrax ui` | Open the page in the browser of the user, or name the file where no browser can be reached | None |
| macOS: `launchctl`, `codesign --verify`, `xattr`, `sw_vers`, `/bin/ps`, `/bin/chmod`, `open` | Supervised runs; `temrax ui` | The keeper runs as a one-time job in the session of the user, with no entry under `LaunchAgents`. `codesign` checks the signature of our helper. `xattr` only reads its attributes: a helper that carries the quarantine mark is refused, and the mark is never removed. `/bin/chmod` keeps a folder of Temrax private, `open` shows the page | None |
| `claude`, `codex`, `agy` | With reviews, with QA, with `doctor --probe-profiles` (which probes Claude Code and Codex; Antigravity is probed in every job), and with zero-token model lookups (`temrax agents models --refresh`, "Look up again" on the live page or once in `temrax agents set` when a needed client list is missing) | The reviewing client, or reading the client's offered model list and effort levels | For reviews and QA: a short fixed list of variables and a private temporary folder (plus the provider's one key under API billing). For model lookups: an empty temporary working folder with project hooks and settings disabled, API keys stripped, a shared 10-second timeout per client, and full process-tree cleanup; only signed-in clients are queried |
| `docker`; `wsl.exe` with `/bin/sh -s` | With a resource that needs Docker; when you ask with `--launcher wsl` for the reviewing client to run inside a WSL distribution | A database for tests; the client inside WSL. No content of the project passes through this shell | See [Modes that may do more](#modes-that-may-do-more) |

On first use in Documents, Desktop or Downloads, macOS may ask whether `keeper`, the Temrax
helper, may open that folder. **Don’t Allow** denies this request. The check may still run,
as it did on Desktop in our trial. Keeping the project outside those three folders avoids
this prompt for the project.

Temrax does not start a compiler, `npm` or `npx` (unless the project names them as its test
command), an installer, or anything with raised rights.

## Network

<!-- prettier-ignore -->
| Address | Who connects | When |
| --- | --- | --- |
| The configured Git server for direct delivery | `git` | `init` when checking the HTTPS origin, `deliver` when reading the remote, pushing and confirming the default branch |
| `api.github.com`, `github.com` | `gh`, `git` and, with a GitHub App, Temrax itself | `init`, `deliver`, `qa`, `review`, `gate`, `doctor`, `observe --fetch`, optional background collection after Temrax merges on GitHub. In team mode `ui` as well |
| `127.0.0.1` on a port chosen by the system | The browser tab opened by `temrax ui` | Only while a person runs the live page from a local interactive terminal |
| `api.openai.com` | Temrax itself, asking the provider not to store the request (`store: false`) | Only with a review or a role job (including an image check) over the OpenAI API, `temrax keys set openai` (unless `--no-check`), an OpenAI key check on the live page of `temrax ui`, `temrax agents models --refresh`, "Look up again" on the live page, or once in `temrax agents set` when no local OpenAI list exists yet |
| `generativelanguage.googleapis.com` | Temrax itself, with the same request not to store | Only with a review over the Google API, `temrax keys set google` (unless `--no-check`), a Google key check on the live page of `temrax ui`, `temrax agents models --refresh`, "Look up again" on the live page, or once in `temrax agents set` when no local Google list exists yet |
| `api.anthropic.com` | The Claude Code client, with the key that Temrax hands it, or Temrax itself for key checks and model lists | Only with a review or QA billed over an Anthropic API key (Temrax refuses the job if the environment names another address), `temrax keys set anthropic` (unless `--no-check`), an Anthropic key check on the live page of `temrax ui`, `temrax agents models --refresh`, "Look up again" on the live page, or once in `temrax agents set` when no local Anthropic list exists yet |
| The addresses of Claude Code, Codex and Antigravity | The client | With a review or QA through this client on its subscription (only on a computer marked with `temrax host mark-personal`), with `doctor --probe-profiles`, or when a signed-in client reads its offered model list during `temrax agents models --refresh`, "Look up again" on the live page or once in `temrax agents set` for a missing client list. Their makers name the addresses |
| The npm registry or your mirror | `npm` | When you install, and with `npx` |

A custom provider gateway is not supported yet.

**Live page.** Only `temrax ui` started by a person in a local interactive terminal can listen on
a network port. The page can contact only its own service on `127.0.0.1`. Other pages cannot read
the report. Closing the tab gives you 15 seconds to reload it. After 90 seconds without contact
the service stops. When the computer wakes, the tab has 90 seconds to reconnect. Ctrl+C closes
the listener and lets a pending write finish. A second Ctrl+C ends the command immediately.
If you close the tab before the first page is ready, the command finishes that collection
and prints the file path. Press Ctrl+C to cancel it.

The browser opens a private start file with a one-time code. Only the file name goes to the
browser as a program argument. A browser installed as a snap opens a private copy of the start
file. Temrax removes the start file and its copy when the code is exchanged, after 30 seconds or
when the command ends. A new start clears files left by stopped commands.

**File mode.** `temrax ui --file` opens a snapshot. `temrax ui --no-open` writes it without opening
it. Set `TEMRAX_UI=file` in your user environment to keep using files. Agents, CI, SSH and
sessions without a terminal or a usable browser get the file and a reason. File mode opens no port.
The file embeds styles, fonts and data and blocks network requests. Delivery titles, when
available, come from commit subjects or matching plan headings.

On macOS the keeper uses a local socket in a folder that only the user can read. For resources
that need Docker, Docker publishes the database on `127.0.0.1`.

To check a key or read a vendor's model list, Temrax sends a `GET` request to the vendor's
models endpoint. It sends authentication and, where needed, the API version and pagination
parameters. These calls send no project content or prompts and use no model tokens.

**GitHub Enterprise (one user).** With `githubHost` configured on the default branch for a
`*.ghe.com` or GitHub Enterprise Server 3.21+ repository, `gh` and `git` connect to that confirmed
host instead of `github.com`, and post-delivery background collection preserves
`GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` alongside `GH_TOKEN` and `GITHUB_TOKEN`.

**Behind a proxy.** `gh` sees the proxy variables of the terminal (and keeps `HOME` and `GIT_*`).
Direct-delivery `git` (`init` and `deliver`) sees the proxy variables of the terminal and
`~/.gitconfig`, while stripping `GIT_*` environment variables (such as `GIT_SSL_CAINFO`) so custom
CA certificates for direct Git belong in `~/.gitconfig`.
For a company CA, run `git config --global http."https://<host>/".sslCAInfo <file>` and, on Windows with Schannel, `git config --global http."https://<host>/".sslBackend openssl`.
A `--global` setting counts for all your projects on that host.
The isolated `git` fetch of published
records in queue and team mode strips proxy variables, `GIT_*` and home configuration and connects
directly. For Temrax's own connections Node.js needs `NODE_USE_ENV_PROXY=1` and, where the proxy
opens connections, its certificate in `NODE_EXTRA_CA_CERTS`; we have not tried this. A reviewing
client that Temrax starts does not get the proxy and certificate variables today.

## What leaves the computer

- **To another supported Git host.** After you push the working branch, `temrax deliver` asks
  Git to fast-forward the default branch from the checked base to the verified commit and
  checks the resulting tip. This path uses the Git remote without a platform API.
- **To GitHub.** With the sign-in of `gh`, `temrax deliver` can advance the default branch to the
  verified commit or put the pull request into a merge queue. For eligible independent edits on
  GitHub.com it can also merge an updated `main` locally and push the verified result to the
  pull request branch. It reads the repository, its main branch, the
  rules and rulesets, the open pull requests of this branch with their title and text (for QA), and
  the runs and jobs of Actions (for times). It creates no pull request, writes no comment, sets no
  status, creates no tag and changes no setting; the agent makes the initial push and opens the pull
  request with `git` and `gh`. The rights this takes, read from the code and not tried one by one:
  read on the repository, on pull requests and on Actions; write on the contents.
- **In queue and team mode** the caller also pushes five stores of records, exactly the tips that
  `gate records` names: verdicts, role results, contract choices, contract heads and plan
  approvals. Temrax itself pushes nothing.
- **To a model provider, only when the project switches on reviews or QA:** the files of the change
  and of its base, in the view that `security.providerData` on the main branch releases for exactly
  this provider; the order text; and the QA plan where there is one. Without a release nothing is
  sent. An excluded path stays behind, and so does every file whose name or content looks like a
  secret; a request whose own text looks like one is not sent. These checks know paths and the
  forms of keys, not meaning: if someone copies text from an excluded file into a released file or
  into the pull request, it is sent.
- **Never:** keys (except as the sign-in at their own provider), session files of the clients, cost
  figures, the test reports and the output of test commands. Review reports with their findings
  stay in the clone.

## What Temrax writes and reads on the computer

<!-- prettier-ignore -->
| Place | Content | Is it deleted? |
| --- | --- | --- |
| `~/.temrax/helpers/` | The keeper, one folder for each version, plus per-run reference files under `refs/` | Older unused versions after seven days, when no run needs them; ended-job reference files under `refs/` on the next pruning pass regardless of age (unreserved launch references immediately) |
| `~/.temrax/state/verify/` | The records of verification runs, among them the test reports of the project and the output of failed test commands. They can hold data of the project | No; see [Before you approve](#before-you-approve) |
| `~/.temrax/state/router/`; with the routed worker also `~/.temrax/codex-native/` and `temrax/work/v1` in the Git folder | The result and the job record of every review; with the routed worker its whole answer and its work state | No |
| `~/.temrax/state/observation/<project>/` | The journal and the reports of the cost figures | No |
| `~/.temrax/state/models/` | One owner-only JSON snapshot per source (`anthropic`, `openai`, `google`, `claude-code`, `codex`, `antigravity`) holding offered model names, confirmed effort levels, fetch time, and the queried program label/abbreviated path. Never holds keys, credentials, or account data | Shows the age after seven days. A failed refresh keeps the old list. Temrax removes the list on confirmed sign-out, uninstall or removal of the active key. See [model lists](../../packages/cli/README.md#temrax-agents-models) for storage errors |
| Everything else under `~/.temrax/state` | The work folders of a run, the copy of the released files for a reviewing client with its temporary folder, the temporary work tree of the gate, remembered probes, which session called which command (as a digest), and the last complete snapshot of `temrax ui`. The saved snapshot contains no access code. The separate start file is temporary. A Linux browser installed as a snap can open a private copy in `~/snap/<browser>/common/temrax/` | The work folders at the end. The rest stays. A failed UI refresh keeps the last complete page |
| `~/.temrax/state/host/personal-host.json`; on Windows `%LOCALAPPDATA%\Temrax\host\personal-host.json` | The mark "this computer is personal" | With `temrax host unmark` |
| In the repository during `temrax init` | `temrax.config.json`, except while the repository holds only documents; a section in `AGENTS.md`; a line in `CLAUDE.md` and, where Gemini CLI is used, in `GEMINI.md`; twelve read restrictions in `.claude/settings.json`; three commands under `.claude/skills/` and `.agents/skills/` (including each skill's `agents/openai.yaml` metadata under `.agents/skills/`); missing `.gitignore` lines for self-hiding tool and local agent files (`**/.claude/settings.local.json`, `.husky/_/`, `.pytest_cache/`, `.hypothesis/`, `.ruff_cache/`, `.mypy_cache/`, `.venv/`, `.kotlin/`, `.quarkus/`, local Meson build folders, and `CLAUDE.local.md`, `.claude/agent-memory-local/`, `.claude/scheduled_tasks.lock`, `.bundle/`, `vendor/bundle/`, and `*.egg-info/` when present); plus stack helper files where used (`.config/nextest.toml` for Rust, `.cmake/temrax-ctest.cmake` for C/C++). `init` creates and extends files and replaces only what it wrote itself, and uses temporary `temrax-init-*` folders in the system temp directory to test `.gitignore` rules before removing them | No. They are files of the project |
| In the Git folder of the clone | Refs under `refs/temrax/*`: verification records, verdicts, decisions and review reports | No. For one user they are never pushed. If the owner [shares results](configuration-contract.md#share-the-results-of-landed-changes), one small record for each landed change goes to `refs/temrax/shared` on your Git server |

The top folders that Temrax creates under `~/.temrax` (`~/.temrax`, `state` and `helpers`) belong
to the user alone: mode `0700` on Linux and macOS (preventing other users from traversing nested
folders beneath them), and a single-user access list on Windows. A folder that exists already keeps
its rights, and the keeper checks it before every start. `init` creates and updates project files.
When you save settings on the live page or with `temrax agents apply`, `temrax agents review`
or `temrax agents set`, Temrax updates only `temrax.config.json` in this checkout. It uses a
temporary lock under `~/.temrax/state/config-locks/`. If Temrax cannot create or protect the
lock folder, the terminal commands can continue without a lock. The live page refuses to save
(`config_unwritable`). If the file changes, read it again before saving. Saving settings never
starts a model lookup on the live page. To refresh the lists, open **Model lists** on **Agents**
and choose **Look up again**.

Before a check runs, a verification run removes from the work tree the report and
output paths that the configuration names for this check, and never a path that holds a checked-in
file. Temrax writes nothing into system folders and nothing into the registry. An exclusion in a
virus scanner is not needed and not recommended. For Python `uv` or Poetry projects that use
`unittest`, `temrax init` also writes `.config/temrax-unittest.py` in the repository.

Client lookups start with a sign-in check. An ambiguous reply, even with exit code zero,
leaves the last list in place. Temrax limits the variables it passes to the client. On early
failure, timeout or interruption it stops the process group before removing its temporary
folder. This includes a terminal hangup on Linux and macOS.

Temrax can read `~/.temrax/keys.env` for API jobs (reviews, QA and role jobs including image
checks), vendor model lists, key management in the terminal or on the live page, and the key
status shown by `temrax ui`. Showing status makes no request to the vendor and puts no key value
in the page. Plain `temrax agents` checks the environment and whether the file exists without
reading its contents. The file is plain text. Keep it private or supply `TEMRAX_<NAME>` from
your secret store.

Outside the repository Temrax also reads the session files of the clients (next section).
On Windows it reads one registry value (`…\CI\Policy`) and the code integrity log. On Linux it
reads `/proc`. The strict read profile probe reads the files of the Codex installation to
compute a digest. It does not read the sign-in files of `gh`, Git, npm or the clients, the keychain
of the system, or the data of a browser.

## Cost figures: what is opened, processed and kept

<!-- prettier-ignore -->
| | |
| --- | --- |
| Opened | Session files of the clients: under `~/.claude/projects/` the folders whose name fits this project; under `~/.codex/sessions` and `archived_sessions` every file, read from its start in pieces of up to 1 MiB; `~/.gemini/antigravity/` and `~/.gemini/antigravity-cli/`. These files hold whole conversations. If `TEMRAX_OBS_*` environment variables are explicitly set in the caller's shell, `temrax observe` also honors those folder overrides |
| Processed | Sessions whose first entry names a folder of this project, and sessions that began elsewhere and called a Temrax command for this project. Every line passes a fixed list of allowed fields |
| Kept | Figures: model, effort, tokens, times. Free fields can hold field names, the first word of a merge subject and parts of paths. The store keeps an entry after the client has deleted its file |
| Sent | The live page receives the report on this computer. The session files stay on this computer |

Direct Git delivery and owner merges start no collector. After a GitHub merge, Temrax can run
`node` in the background to fetch the result (`git fetch`, up to 35 seconds), ask GitHub for
pull request times and read the figures. `"observation": { "collectAfterDelivery": false }`
disables only that run. `temrax observe` and `temrax ui` read session files when called.
While the tab is connected, the live page watches for changes and rechecks its inputs every
minute, including project settings and Git references. Temrax keeps the first report and saves
the last successful update on shutdown. `verify run`, `review run`, `qa` and `deliver` record
which session called them.

## Required workflow check (`temrax init --team`)

When a project enables the [required GitHub workflow check](team.md), `temrax init --team` also
writes `.github/workflows/temrax.yml` and `.github/CODEOWNERS` in the repository, and writes
GitHub ruleset JSON templates under `~/.temrax/state/team-rulesets/`.

## Modes that may do more

<!-- prettier-ignore -->
| Mode | How it is switched on | What more it may do | What holds |
| --- | --- | --- | --- |
| Reviews and QA by a model | Configuration on the main branch, with a data release for each provider | Sends the released files and the order text to this provider; starts its client or calls its API | A release for each provider and each side; the strict read profile with its probe; a verdict counts only in its fixed lines. The QA plan is text for the agent that writes the tests: it names checks and allows no other step |
| Non-strict read profile | Explicitly on the main branch (`router.readConfinement`). `review.acceptNonStrict` decides whether such a verdict counts | The Codex client reads the whole file system | A fixed list of denied sign-in files, as far as it goes; no writing, no network; no probe. Refusing a verdict afterwards does not undo a read |
| Routed worker (`temrax route --operation work`) | A release of its own for work, on the main branch | A writing client in a work tree. Commands in its sandbox can read folders outside the user's profile, and hooks of the project can run | It needs a computer, an account and a client installation that you trust. Git notices changes to protected files at the check points, not between them |
| Merge queue and team | A protection rule and a queue on GitHub; in team mode a contract for each change | The caller pushes the five stores of records to GitHub. With a GitHub App an installation of the App makes the two writing calls, and Temrax then talks to GitHub itself and reads the key file of the App | GitHub checks the merge group; admitting a pull request does not replace that. A real merge through the App has not been shown yet |
| A resource that needs Docker (`slot run`) | A resource `postgres-docker` in the configuration that the caller names | Needs the Docker client and access to the Docker service, which is a far-reaching right. Docker publishes a database on `127.0.0.1`. The command gets the caller's environment and the settings of the resource | The calls run under the keeper |

## What a scanner may report, and why

On 24 December 2026 Microsoft Defender and ClamAV scanned the 25 packages of version 1.0.0 on
demand, on hosted runners, and reported nothing. That result applies only to those packages.

<!-- prettier-ignore -->
| What may be reported | Why | What it means |
| --- | --- | --- |
| `python.exe` in a folder of the user; Python in a software inventory | On Windows the keeper is a script on the unchanged 3.15.3 embeddable runtime from python.org (33 files; OpenSSL and SQLite modules are omitted) | Application control lets it run only with a rule |
| Advisories for Python 3.15.3 standard-library modules from a scanner that reads the Windows runtime | They name parts of the runtime that the keeper never loads | `keeper.py` imports only `ctypes`, `os`, `queue`, `re`, `sys`, `threading`, `time` and `uuid`; `check-storage.py` imports only `ctypes`, `ntpath`, `re`, `sys` and `ctypes.wintypes`. Neither opens a network connection, unpacks an archive or reads a database |
| A `node` process reads `~/.claude`, `~/.codex`, `~/.gemini` | Cost figures after GitHub delivery or during live `temrax ui` | The delivery collector ends by itself and can be switched off. Close the tab or press Ctrl+C to stop the live command. The figures stay on this computer |
