# What Temrax needs and what it does

This page is for the person who approves Temrax in a company. It describes version 1.1.0: first the
ordinary single-user mode, then, apart from it, the modes that may do more. It is written by hand.
A [test](../../test/needs.test.mjs) reports every new source file that starts a program or opens a
connection, so that this page is read again when that happens. What a started program does itself
(Git, GitHub CLI, a client, the tests of the project) is described by its maker.

## In one paragraph

Temrax is a command line. It runs only when someone calls it, with the rights of that person. It
installs no service and no autostart, asks for no administrator rights, opens no network port and
sends nothing to us: there is no Temrax server, no telemetry and no update check. In the ordinary
single-user mode it talks to GitHub through `git` and `gh` and runs the tests of the project.
Everything beyond that is switched on by the project in its configuration on the main branch;
[Modes that may do more](#modes-that-may-do-more) lists it.

## Advice for a company

- Approve one version and install it as a program from the registry you trust:
  `npm install --global temrax@<version>`.
- Keep reviews in the strict read profile. It is the default, and Temrax probes it on the client
  before it relies on it.
- A review over an API goes to `api.openai.com` or `generativelanguage.googleapis.com` and nowhere
  else, and it asks the provider not to store the request (`store: false`). A gateway of your own
  is not supported yet.
- Temrax uses a developer's personal subscription only on a computer that somebody marked with
  `temrax host mark-personal`.
- Leave the non-strict read profile, the routed worker and a resource that needs Docker switched
  off until somebody has approved each of them.

## What it needs

- Node.js 24.12 or later (24.x or 26.x) with npm.
- Git and GitHub CLI (`gh`) in their standard locations, and `gh` signed in.
- A repository on github.com. GitHub Enterprise Server is not supported yet.
- Windows 11 x64, Linux x64 or arm64, WSL2 with Windows interop disabled, or macOS with a logged-in
  desktop. [Platform evidence](guarantees.md#platform-evidence) says what was shown on each system
  and [Known gaps](gaps.md) what was not.
- On Windows, Windows Script Host (`cscript.exe`) must be allowed to run a script from the
  installation folder, and `python.exe` must be allowed to run from `.temrax\helpers` in the user's
  folder. Under application control every program in
  [the table below](#which-programs-temrax-starts) runs only where a rule allows it, the `sh.exe`
  of Git included.
- No administrator rights and no compiler.

## What gets installed

- A release is 25 npm packages: `temrax` and 24 packages named `@temrax/*`. All have the same
  version, and each names the exact version of the others. One computer gets fewer of them, because
  a platform package is installed only on its system. No package comes from a third party.
- No package has an install script. `npm install --ignore-scripts` changes nothing.
- Every package carries a provenance statement: a named workflow of the public repository built it
  from a tag on `main`. `npm audit signatures` checks it.
- Three parts are native programs. Each of their files is pinned by its SHA-256 in the
  installation and checked before every start:
  - Windows x64: the embeddable Python runtime 3.15.2 from python.org, 39 unchanged files with
    26.5 MB in all, and beside it our script `keeper.py`. The programs and libraries carry the
    signature of their publisher. The OpenSSL and SQLite libraries of that runtime are among the files;
    Temrax never loads them.
  - Linux x64 and arm64: one helper of our own for each, built statically with Zig 0.15.2 and musl.
    The build can be repeated. The helpers are not signed.
  - macOS: one helper of our own for each processor, signed ad hoc and not notarized.
- **Which copy runs.** `npx temrax` first takes a dependency of the project that has this name,
  even when you give a version and it is the same one. Otherwise npm loads the package into its
  cache from the registry, and a `.npmrc` in the project can name that registry. In a company, and
  in every repository that you do not trust, install with `npm install --global temrax@<version>`
  from the approved registry and call the program `temrax`. A mirror needs the package names that
  the lock file lists for your systems.

## Which commands run code of the project

<!-- prettier-ignore -->
| Command | Does it run code of the project? |
| --- | --- |
| `verify run`, `deliver` | Yes. They list the tests and run them. |
| `gate` | Yes, when it is called in single-user mode with GitHub and no green record exists yet. It then verifies the whole selection in a temporary work tree. |
| `verify plan`, `verify approve`, `verify confirm` | Yes. Listing the tests already loads code of the project. |
| `slot run`, `route --operation work` | Yes. `slot run` runs the command that you name, and the routed worker runs commands of its own in a work tree. |
| `init`, `qa`, `review run`, `observe`, `ui`, `doctor`, `host` | No. Temrax starts nothing from the project. The one exception is `doctor --verify-repository`. A reviewing client reads the released view of the change; whether a client acts on settings that lie in this view has not been shown for every client. |

## Which programs Temrax starts

A test run must leave nothing behind. Temrax therefore starts each run through a small program, the
keeper, which watches the process tree of the run and ends it.

Apart from the test tools of the project, Temrax starts the programs below from their standard
location or from the search path of your terminal. It takes none of them from the project folder
or from a `node_modules` folder, under `npx` as well.

<!-- prettier-ignore -->
| Program | When | What for | Environment and sign-in |
| --- | --- | --- | --- |
| `git`, `gh` | `git` in nearly every command; `gh` in `init`, `deliver`, `qa`, `doctor`, and in `observe` with GitHub | Read the state of the repository and write Temrax's own records to `refs/temrax/*`; ask the GitHub API; land the change | The caller's environment. `gh` runs without `GH_HOST`, `GH_REPO`, `GH_DEBUG` and `DEBUG` and uses its own sign-in. The checking calls of `git` run without hooks and without the configuration of the user and the system |
| The test tools of the project | See the table above | The tests, as the configuration on the main branch names them | A short fixed list of variables and the names that the project lists; no tokens |
| `node`, the same program that runs Temrax | Everywhere; after `deliver`, one run in the background | Short helper programs of our own. The run in the background calls `git fetch`, and Git starts its shell and `gh` for the sign-in | The run in the background gets a new environment with `GH_TOKEN`, `GITHUB_TOKEN` and the proxy variables, where they are set |
| The keeper in `~/.temrax/helpers`: on Windows `python.exe` with `keeper.py`, on Linux and macOS a helper of our own | Every supervised run | Watches the process tree of one run | No sign-in |
| Windows: `cscript.exe`; `whoami.exe`, `icacls.exe` | Every supervised run; when a folder is created | Check that Temrax's own folders belong to the user alone; make a new folder private | Only on folders of Temrax |
| Windows: `reg.exe query`, `wevtutil.exe qe`; `powershell.exe` | Every verification run and `doctor`; only when a test command leaves processes behind | Read the state of Smart App Control, which goes into the record; name the processes that were left | Reading only |
| Windows: `tasklist.exe`, `explorer.exe`; `taskkill.exe`; `cmd.exe /d /s /c` | `temrax ui`; only when the fetch in the background hangs; only when the test command is a `.cmd` file | Open the page in the browser; end exactly this fetch; start this file | None; `cmd.exe` as the tests |
| Linux: `xdg-mime`, `xdg-open`. macOS: `launchctl`, `codesign --verify`, `xattr`, `sw_vers`, `/bin/ps`, `/bin/chmod`, `open`. WSL: `/usr/bin/wslpath`, and `tasklist.exe` and `explorer.exe` of Windows | `ui`; supervised runs | Open the page and keep its folder private. On macOS the keeper runs as a one-time job in the session of the user, with no entry under `LaunchAgents` | None |
| `claude`, `codex`, `agy` | Only with reviews, with QA, or with `doctor --probe-profiles`, which probes Claude Code and Codex; Antigravity is probed in every job | The reviewing client | A short fixed list of variables, and an empty folder of its own for temporary files in each attempt in place of the user's. Under API billing the client also gets the one key of its provider |
| `docker`; `wsl.exe` with `/bin/sh -s` | Only in the modes below | A database for tests; a review inside a WSL distribution | See there |

Temrax does not start a compiler, `npm` or `npx` (unless the project names them as its test
command), an installer, or anything with raised rights.

## What keeps running after a command

- After `temrax deliver`, one `node` process in the background. It fetches the landed state
  (`git fetch`, 35 seconds at most), asks GitHub for the times of this one pull request and reads
  the usage figures from the session files of the clients. It ends by itself. Switch it off with
  `"observation": { "collectAfterDelivery": false }`.
- The keeper of a run, until the run ends or reaches its time limit: one hour, or 30 minutes for a
  review. Both can be set.
- The browser that `temrax ui` opens.

## Network

<!-- prettier-ignore -->
| Address | Who connects | When |
| --- | --- | --- |
| `api.github.com`, `github.com` | `gh` and `git`; with a GitHub App, Temrax itself | `init`, `deliver`, `qa`, `review`, `gate`, `doctor`, `observe --fetch`, the run after `deliver`; in team mode `ui` as well |
| `api.openai.com` | Temrax itself | Only with a review or a role job over the OpenAI API |
| `generativelanguage.googleapis.com` | Temrax itself | Only with a review over the Google API |
| The addresses of Claude Code, Codex and Antigravity | The client | Only with a review or QA through this client |
| The npm registry or your mirror | `npm` | When you install, and with `npx` |

Nothing else. `temrax ui` writes one file that the browser opens; the content policy of the page
forbids every request. Temrax opens no network port. On macOS the keeper uses a local socket in a
folder that only the user can read.

**Behind a proxy.** `gh` and `git` see the proxy variables of the terminal. For Temrax's own
connections Node.js needs `NODE_USE_ENV_PROXY=1` and, where the proxy opens connections, its
certificate in `NODE_EXTRA_CA_CERTS`; we have not tried this. A reviewing client that Temrax starts
does not get the proxy and certificate variables today.

## What leaves the computer

- **To GitHub:** the name of the repository, the numbers and states of pull requests, and the
  landing itself. In queue and team mode also the records that the caller pushes.
- **To a model provider, only when the project switches on reviews or QA:** the files of the change
  and of its base, in the view that `security.providerData` on the main branch releases for exactly
  this provider; the order text; and the QA plan where there is one. Without a release nothing is
  sent. Excluded paths stay behind, and so do files whose name or content looks like a secret.
  Exclusions hold for paths: the same content under a released path, or in the text of a pull
  request, goes along.
- **Never:** keys (except as the sign-in at their own provider), session files of the clients, cost
  figures, test reports.

## GitHub: who acts, and what is written

<!-- prettier-ignore -->
| Mode | Who acts | What Temrax writes |
| --- | --- | --- |
| Ordinary delivery: one user, a main branch without a protection rule | The sign-in of `gh` | Moves the main branch forward to the verified commit, never by force |
| Merge queue and team | The sign-in of the caller's `gh` | Puts the pull request into the queue. The caller pushes exactly the record tips that `gate records` names |
| With a GitHub App | An installation of the App on github.com. Temrax then talks to GitHub itself and reads the key file of the App | The same two calls in the name of the installation. A real merge through the App has not been shown yet |

Temrax reads the repository, its main branch, the rules and rulesets, the open pull requests of
this branch with their title and text (for QA), and the runs and jobs of Actions (for times). It
creates no pull request, writes no comment, sets no status, creates no tag and changes no setting.
Pushing the branch and opening the pull request is done by the agent with `git` and `gh`.

**The rights this takes,** read from the code and not tried one by one: read on the repository, on
pull requests and on Actions; write on the contents, for the landing or the queue.

## What Temrax writes on the computer

<!-- prettier-ignore -->
| Place | Content | Is it deleted? |
| --- | --- | --- |
| `~/.temrax/helpers/` | The keeper, one folder for each version | Older versions after seven days, when no run needs them |
| `~/.temrax/state/tmp`, `checkouts`, `gate/checkouts`, `slots`, `execution`, `job-records` | The work folders of a run; the released view for a reviewing client and its temporary folder; the temporary work tree of the gate | The work folders at the end. The job records stay |
| `~/.temrax/state/verify/` | The records of a verification run, among them the test reports of the project and the output of failed test commands. They can hold data of the project | No |
| `~/.temrax/state/router/results/`, `work/`; with the routed worker also `~/.temrax/codex-native/` and `temrax/work/v1` in the Git folder | The result and the job record of every review; with the routed worker its whole answer and its work state | No |
| `~/.temrax/state/observation/<project>/` | The journal and the reports of the cost figures | No |
| `~/.temrax/state/session-marks/`, `qualifications/`, `ui/` | Which session called which command, as a digest; remembered probes; the page of `temrax ui` | No. The page is replaced |
| Linux with a browser that is installed as a snap: `~/snap/<browser>/common/temrax/` | A copy of the page of `temrax ui`, because such a browser cannot read `~/.temrax` | No. The copy is replaced |
| `~/.temrax/state/host/personal-host.json`; on Windows `%LOCALAPPDATA%\Temrax\host\personal-host.json` | The mark "this computer is personal" | With `temrax host unmark` |
| In the repository, only by `temrax init` | `temrax.config.json`; a section in `AGENTS.md`; a line in `CLAUDE.md` and, where Gemini CLI is used, in `GEMINI.md`; twelve read restrictions in `.claude/settings.json`; three commands under `.claude/skills/` and `.agents/skills/`. `init` creates and extends files and replaces only what it wrote itself | No. They are files of the project |
| In the Git folder of the clone | Refs under `refs/temrax/*`: verification records, verdicts, decisions and reports in their wording | No. In single-user mode they are never pushed |

Folders that Temrax creates under `~/.temrax` belong to the user alone: mode `0700` on Linux and
macOS, an access list of their own on Windows. A folder that exists already keeps its rights, and
the keeper checks it before every start. In the work tree Temrax itself writes only during `init`.
Before a verification run it deletes old test reports there that are not checked in, and the
outputs that the checks are about to produce again. It writes nothing into system folders and
nothing into the registry.

**Beside a virus scanner.** Temrax writes new files under `~/.temrax` and renames them. When
another program holds one of them open for a moment, Temrax waits a few seconds at the first start.
An exclusion in the scanner is not needed and not recommended.

## Cost figures: what is opened, processed and kept

<!-- prettier-ignore -->
| | |
| --- | --- |
| Opened | Session files of the clients: under `~/.claude/projects/` the folders whose name fits this project; under `~/.codex/sessions` and `archived_sessions` every file, read from its start in pieces of up to 1 MiB; `~/.gemini/antigravity/` and `~/.gemini/antigravity-cli/`. These files hold whole conversations |
| Processed | Sessions whose first entry names a folder of this project, and sessions that began elsewhere and called a Temrax command for this project. Every line passes a fixed list of allowed fields |
| Kept | Figures: model, effort, tokens, times. Free fields can hold field names, the first word of a merge subject and parts of paths. The store keeps an entry after the client has deleted its file |
| Sent | Nothing |

The switch `collectAfterDelivery` turns off only the run after `deliver`. `temrax observe` and
`temrax ui` still collect when somebody calls them, and `verify run`, `review run`, `qa` and
`deliver` still note which session called them.

## Modes that may do more

<!-- prettier-ignore -->
| Mode | How it is switched on | What more it may do | What holds |
| --- | --- | --- | --- |
| Reviews and QA by a model | Configuration on the main branch, with a data release for each provider | Sends the released files and the order text to this provider; starts its client or calls its API | A release for each provider and each side; the strict read profile with its probe; a verdict counts only in its fixed lines. The QA plan is text for the agent that writes the tests: it names checks and allows no other step |
| Non-strict read profile | Explicitly on the main branch (`router.readConfinement`). `review.acceptNonStrict` decides whether such a verdict counts | The Codex client reads the whole file system | A fixed list of denied sign-in files, as far as it goes; no writing, no network; no probe. Refusing a verdict afterwards does not undo a read |
| Routed worker (`temrax route --operation work`) | A release of its own for work, on the main branch | A writing client in a work tree. Commands in its sandbox can read folders outside the user's profile, and hooks of the project can run | It needs a computer, an account and a client installation that you trust. Git notices changes to protected files at the check points, not between them |
| Merge queue and team | A protection rule and a queue on GitHub; in team mode a contract for each change | Pushes records; with a GitHub App an installation acts | GitHub checks the merge group. Admitting a pull request does not replace that |
| A resource with Docker (`slot run`) | A resource `postgres-docker` in the configuration | Needs the Docker client and access to the Docker service, which is a far-reaching right. A database listens on `127.0.0.1`. The command gets the caller's environment and the settings of the resource | The calls run under the keeper |
| Review in WSL | The options `--wsl-…` | Starts `wsl.exe` with a shell and a script of Temrax | No content of the project passes through this shell |

## What Temrax reads outside the repository

- The session files of the clients, as described above.
- **The key file** `~/.temrax/keys.env`, only when a review runs over an API. It is plain text.
  Give it to yourself alone when you create it. Equal to it: the key as a variable `TEMRAX_…` from
  the secret store of your company.
- On Windows one value of the registry (`…\CI\Policy`) and the log of code integrity. On Linux
  `/proc`. Reading only.
- For the probe of the strict read profile, every file of the Codex installation, to form its
  digest. With a GitHub App, the key file of the App.

Temrax does not read the sign-in files of `gh`, Git, npm or the clients, the keychain of the
system, or the data of a browser.

## Environment variables

- `HOME` or `USERPROFILE`: `~/.temrax` follows from it.
- `TEMRAX_HELPER_STORE`: another place for the keeper. `TEMRAX_OBS_…`: places and sources of the
  cost figures.
- `TEMRAX_<NAME>`: an API key whose name the configuration lists.
- `TEMRAX_PYTHON`, `VIRTUAL_ENV`: the Python of the project for its tests.
- `CI`, `GITHUB_ACTIONS` and their relatives: in a CI run the ways over a subscription are closed.
- `PATH`: where `git`, `gh` and a client are looked for when they are not in their standard
  location. `SystemRoot` or `windir`: the folder of the Windows programs named above.
- `DISPLAY`, `WAYLAND_DISPLAY`, `SSH_CONNECTION`, `SSH_TTY`, `WSL_DISTRO_NAME`, `WSL_INTEROP`:
  whether `temrax ui` has a browser of the user to open.

## What a scanner may report, and why

On 24 December 2026 Microsoft Defender and ClamAV scanned the 25 packages of version 1.0.0 on
demand, on hosted runners, and reported nothing.

<!-- prettier-ignore -->
| What may be reported | Why | What it means |
| --- | --- | --- |
| Notes on the npm packages: "starts programs", "opens connections", "contains native code" | Temrax starts Git, GitHub CLI, the tests and a keeper; for reviews it talks to a model provider | This is how a command line of this kind works. There is no install script, and every file can be read |
| `python.exe` in a folder of the user; Python, OpenSSL and SQLite in an inventory | On Windows the keeper is a script on the unchanged runtime from python.org | Application control lets them run only with a rule. Temrax never loads OpenSSL or SQLite |
| Advisories for Python 3.15.2 and SQLite 3.53.4 from a scanner that reads the Windows libraries | They name parts of the runtime: archives, HTTP, mail, name lookup, TLS and SQL | `keeper.py` imports `ctypes`, `os`, `queue`, `re`, `sys`, `threading`, `time` and `uuid`, and nothing else. It opens no network connection, unpacks no archive and reads no database |
| `cscript.exe` with a script from the installation folder; `reg.exe`, `wevtutil.exe`, `whoami.exe`, `icacls.exe` | Check the own folders and make them private; read the state of Smart App Control | Reading only, or only on folders of Temrax |
| A `node` process keeps running after the command and reads `~/.claude`, `~/.codex`, `~/.gemini` | The cost figures | It ends by itself and can be switched off. None of it leaves the computer |
| macOS: a job at `launchctl`. Everywhere: a change to `AGENTS.md`, `CLAUDE.md` or `GEMINI.md` | The keeper as a one-time job; the instructions for the agent | No entry under `LaunchAgents`. `temrax init` writes the instructions once, when you call it; they hold for every agent in the repository |

## What Temrax does not protect

- The tests of a project run with your rights. Temrax is no sandbox. In a repository that you do
  not trust, the commands of [the table above](#which-commands-run-code-of-the-project) run its
  code, as `npm test` does, and `npx` can start another copy there than the installed one.
- Without a protection rule on GitHub, Temrax binds only what lands through Temrax.
- Every program with your rights can write the records under `refs/temrax/*`.
- A review is the verdict of a model about text. The mechanics bind what it judges, not how well.
- More: [Guarantees and exclusions](guarantees.md), [Known gaps](gaps.md).

## Removing it

[Remove Temrax from a project](remove.md) names the commands for the repository, the refs and the
folder `~/.temrax`. Beyond that: `npm uninstall --global temrax` or clear the cache of `npx`, and
on Windows delete `%LOCALAPPDATA%\Temrax`.
