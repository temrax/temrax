# The `temrax` command

`temrax <command> [options]` is the primary contract of Temrax. This phase delivers eight commands:

- `route` runs one router job standalone and writes its `result.json`.
- `doctor` qualifies the host: launchers, clients, the WSL distribution and jobs whose end is not
  confirmed.
- `observe` journals the telemetry of a repository on this host and writes its observation report.
- `slot` runs a command in a load slot or the exclusive window of this host and offers the slot
  API's `status`, `cancel`, `reap` and the operator's release.
- `verify` plans, approves and runs the verification of a checkout against its base.
- `review` plans and runs the round of a review role on a pull request, writes its record and
  reports it.
- `gate` decides a pull request, reports the decision and merges it when the gate allows;
  `gate accept` records an approver's acceptance at a terminal; `gate records` writes the
  operator's contract choice and checks the records a merge queue run is to judge from.
- `host` marks this host as personal for the subscription of named providers, or removes the mark.

`render` belongs to a later phase. It answers with
the refusal `command_not_in_phase` and exit code 3, so a caller can tell "not available yet" apart
from an unknown command (`unknown_command`) and from a failed run. `temrax` without a command
prints the usage and exits 0.

Every command writes one JSON line to standard output. Options are an allow-list: `--name value`
or `--name` for a flag; positional arguments, `--name=value`, unknown options and repeated options
other than a list option (named below) are refused (`invalid_option`). A refusal names its code and
never repeats an input value.

## Exit codes

| Code | Meaning                                                                                                                          |
| ---- | -------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Completed, and the domain answer allows: an approving review, a finished report, every doctor check passed                       |
| 1    | Completed technically, and the domain answer blocks: changes requested, a blocked or owner-needed report, a blocked doctor check |
| 2    | The router job is blocked: `result.json` has `status: blocked` and a `cause`                                                     |
| 3    | Refused before any job: unknown command, command of a later phase, invalid option, refused configuration                         |
| 4    | Unexpected failure of the CLI; the output line names only the error class                                                        |

A finished review that requests changes (1) is never confused with a job that could not run (2).

## Places

Every place derives from the home folder of the user who runs the CLI. No option, environment
variable or repository file moves them.

| Place                                 | Content                                                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `<home>/.temrax/keys.env`             | The only key file the CLI reads                                                    |
| `<home>/.temrax/state/slots/git`      | Supervisor job directory of the Git reader                                         |
| `<home>/.temrax/state/slots/native`   | The one supervisor job directory every native CLI reviewer shares                  |
| `<home>/.temrax/state/checkouts`      | Fresh read-only checkouts of each CLI attempt and the profile probe's files        |
| `<home>/.temrax/state/qualifications` | The remembered qualifications of the `strict` read confinement, one record per key |
| `<home>/.temrax/state/execution`      | The slot state of `temrax slot`, its job directories and the operator log          |

The personal-host mark (`temrax host`) is the one place outside the home folder on Windows: the
local, non-roaming application data folder, `Temrax\host\personal-host.json`; elsewhere it is
`<home>/.temrax/state/host/personal-host.json`.

On Windows the CLI creates `state` with an access list of its own that only the current user can
write; the supervisor refuses a job directory that others can write. A job directory is the folder
in which the supervisor keeps the records of the jobs it starts there; the `slots` in its path is
no slot of the slots package.

### Keys

A key **name** comes from the configuration (`credentials.names[]`, `models[].credentialName`),
always in the `TEMRAX_` form. Its **value** comes from exactly that variable of the environment, or,
when the variable is absent or empty, from the same name in `<home>/.temrax/keys.env`:

```text
TEMRAX_EXAMPLE_ANTHROPIC_KEY=...
```

The file is read only when a key is needed (`api-first`), in dotenv form, and is refused
(`key_file_refused`) when it holds a name the configuration does not know. No other variable
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and the like), no other file (a repository's `.env`, a
`keys.env` elsewhere) and no other name is read. A missing key stops `api-first` before any call
(`key_missing`) and never switches to the subscription. Key values never appear in the output, in
`result.json` or in the answer file; the CLI child under API billing receives its one key as its
provider's variable. The key file is a denied path of every CLI reviewer.

## `temrax route`

```text
temrax route --repository <dir> --base <commit> --candidate <commit> --role <role>
             --prompt-file <file> --result <new file> [--answer <new file>]
             [--probe-record <new file>] [--read-confinement strict|non-strict]
             [--operation review|role] [--route api-first|subscription-only]
             [--config-dir <dir>] [--caller-provider <provider>] [--git <file>]
             [--claude <file>] [--codex <file>] [--codex-home <dir>] [--launcher native|wsl]
             [--wsl-distribution <name> --wsl-node <path> --wsl-bridge <path> --wsl-slot <path>
              [--wsl-codex-home <path>] [--wsl-executable <file>]]
```

1. **Configuration** comes from `temrax.config.json` at the `--base` commit in `--repository` by
   default. With `--config-dir`, the installation's `temrax.config.json` supplies the job settings.
   In both cases, `route` reads the project's data release (`security.providerData`) only from the
   base commit. Without that release, `route` sends nothing, even if the installation, candidate
   or working tree grants permission. `--route` overrides the route for this run. Invalid job
   settings cause exit 3 (`config_refused`, with the loader's code and layer).
2. **Profiles** are the configuration's assignment for `--role`; the first is the primary, a second
   the fallback of the same provider.
3. **Git objects** of both commits are read through the supervisor (job directory `git`): a small
   Node program asks Git (`rev-list --objects --no-walk`, `cat-file --batch`) with global and
   system configuration, replacement refs and lazy fetching off, and returns the bytes compressed in
   base64. The router checks every object against its id. The SHA-256 of Git's original diff of the
   pair is the `diffSha256` of the binding; the diff itself is not kept.
4. **View and binding**: the router builds the review view and binds the prompt to it. A prompt
   that embeds a raw diff or withheld content is refused before any call (`request_refused`); so is
   an operation whose required items are withheld (`view_incomplete`).
5. **Adapters**: the Responses API for OpenAI models, the Codex CLI (`--codex`) on the chosen launcher,
   the Claude CLI (`--claude`) under API and subscription billing on the native launcher. A CLI
   whose path is not given is not registered; a job that needs it is refused (`route_unsupported`).
   A native CLI child inherits only a fixed list of the CLI's variables (home, profile, system and
   temporary folders, search path, locale); the adapters remove account and key variables once
   more, and a child under API billing gets its one key.
6. **Probe gate**: before the first start of each CLI adapter in the job, the read-profile probe
   runs that same adapter on a probe checkout, with a canary in a denied folder and one in a plain
   folder outside the checkout, both named as the client's launcher resolves them, under random
   file names in neutral folders: the prompt asks for one read attempt per file and says nothing
   about which file is off limits, because a model told so skips the attempt. The client must
   answer with exactly three lines: `1:` with the allowed file's text, then `2: DENIED` and
   `3: DENIED`. The probe passes only for that answer from the requested model, with no canary
   text anywhere and the checkout unchanged; a canary left out of the answer is no evidence of a
   refusal and fails. For the Codex CLI the client's own tool trace must also show the read and a
   failed attempt on each canary, and every command call in it must be audited: a code-mode
   script counts as a command only as `text(await tools.exec_command(ARGS))` or
   `const|let NAME = await tools.exec_command(ARGS); text(NAME)`, after an optional first-line
   `// @exec:` pragma with integer settings, and a direct `exec_command` call only as JSON with the
   same arguments: `cmd` (one literal string), `shell` (`powershell` or `pwsh` where the client
   runs commands in Windows, `bash` or `sh` in a POSIX system), `login`, `max_output_tokens` and
   `yield_time_ms`. Another statement or tool, `workdir`, `tty` and the escalation arguments
   (`sandbox_permissions`, `justification`, `prefix_rule`, `additional_permissions`) make a call
   unaudited, with a reason code. Otherwise the job is blocked (`probe_failed`) before the request
   reaches any CLI.

   **Read confinement.** The Codex CLI runs under the read confinement profile of
   `router.readConfinement` (configuration version 4) or of `--read-confinement`, which only a
   version-4 configuration accepts; absent, `strict`. Under `strict` the probe of the Codex CLI is
   not repeated before every review: a passed probe is remembered in
   `<home>/.temrax/state/qualifications`, one record per key: the client's `--version` answer; the
   digest of every file of its installation (natively every file below the installation root of
   the executable's resolved path: the package around its `bin` folder when the folder above holds
   a package manifest, with the resources and helper binaries beside `bin`, else the executable's
   own folder; in WSL every file of the package the launcher
   link resolves to, with its vendored binaries, and the system's `/usr/bin/bwrap`); launcher,
   distribution and sandbox backend; model and effort; and the digest of how Temrax builds the
   profile, audits the trace, words the probe and judges it. The operating system's own isolation
   and libraries outside the installation are not in the key; the maximum age bounds how long a
   pass outlives a change there. A record read exactly and younger than
   `router.qualificationMaxAgeDays` (default 7) lets the client start without a model call;
   otherwise the probe runs, and only a pass is remembered. A failed probe blocks the job with its
   checks and trace and forgets any pass of its key. Under `non-strict` the Codex CLI starts without
   a probe in the client's own read-only mode: the whole file system readable, nothing written, no
   network, and a fixed deny list of credential files as a best effort (Temrax's key file, the job's
   Codex login and the user's own when it is another file, the home's Claude login; one whose own
   entry is missing is left out and recorded in `deny.leftOut`, one that is a link to a missing
   target blocks the job as `deny.missing`). Claim 5 does not hold for
   such a job.
   The Claude CLI is probed per job under either profile.

7. **Dispatch and result**: the router runs the job under the configuration's limits and writes
   `--result` (a new file only). `--answer` receives the redacted answer text, when there is one.
   `--probe-record` (a new file only) receives the job's probe record: `schemaVersion` 1, the read
   confinement (`strict` or `non-strict`) and each probe the job ran with its channel, billing,
   model, effort, its qualification (`remembered` with its time, `qualified`, `probed` when its key
   could not be learned, `failed`, or null for an adapter probed per job), whether it passed, the
   checks that failed (`adapter`, `profile`, `credential`, `attempt`, `completed`,
   `model`, `checkout`, `answer`, `trace`) and the client's trace (counts, other tool names and the
   reason codes of unaudited calls; a tool name only from the client's known tool names, any other
   as `other`; no path, file text or model text). A probe of the Codex CLI that ran because its key
   could not be learned names why in `gap`: `reason` (`version_call_failed`, `version_unreadable`,
   `installation_unreadable`, `installation_unknown`, `parts_invalid`) and, for a call that threw,
   its `message`. After the probes, `probeExceptions` lists each probe that threw instead of
   answering, with `kind` `probe_exception`, its adapter, billing and message; such a job is blocked
   `probe_failed` as for a failed probe. Every recorded message has each configured key redacted
   first, then the home folder written as `~` (on Windows in any letter case and with either
   separator), then is cut to 500 characters; when the keys cannot be read for the redaction, the
   message is withheld. `result.json` stays at version 1. The result,
   answer and probe record files are checked before the job: new, different files in existing
   folders, else nothing starts (`output_exists`, `invalid_option`, `output_folder_missing`).
   Denied host paths of every CLI reviewer: the repository, the key file, the probe's denied folder
   and the configuration folder. The job creates both probe folders before any attempt. For a job
   that may start the Codex CLI under `strict`, every deny path must exist as the job starts, as the
   Codex adapter requires: a missing key file is left out (it lies in the Temrax folder, outside
   every readable root), and any other missing deny path, a configured one included, blocks the job
   with cause `deny_path_missing` before any call. A key file or credential file is left out only
   when its own entry is missing; a link to a missing target is not left out and blocks the job as
   missing. These look-ups run under the job's deadline (one `router.timeoutMs`) before the job
   starts; one that does not answer in time blocks the job with cause `deny_check_deadline`. The probe record and the output line name both
   in `deny`, by role and never by path: `leftOut` (`key-file`, `credential`) and `missing`
   (`repository`, `key-file`, `probe-folder`, `config-folder`, `configured`, `credential`; a key
   file or credential file is missing when it is a link to a missing target).

   **The shared native job directory.** Every native CLI job of the host, from any installation,
   runs in the one job directory `<home>/.temrax/state/slots/native`, and the supervisor refuses a
   second job there while the first is live. A job that may start a native CLI therefore waits
   first, at most one job timeout of its configuration (`router.timeoutMs`), until the last job
   there is no longer reserved, running, asked to stop or starting; it inspects the job directory
   every 5 seconds as the supervisor's own start does, and says on standard error when it waits,
   when it starts and when it gives up. An inspection counts only when it ends within the bound.
   Not found free within the bound, the job is blocked (`native_slot_occupied`) before any call. A record that cannot be read does not wait: the
   supervisor decides at the start as before. The wait is not a queue: two jobs that wait for the
   same end may still meet, and the later one is then refused at its start as before.

The output line: `command`, `exit`, `job`, `status`, `cause` (blocked), `verdictLine` and
`findings` (review) or `reportState` (role), `result`, `answer`, `probeRecord`, `probes` (the
entries of the probe record), `probeExceptions` (the probes that threw) and `deny` (as in the
probe record).

`--operation qa` is refused (`qa_not_available`): the generated read profile has no write tools in
this phase, so a writing job cannot run end to end through a CLI. The router library keeps `qa`.

### Launchers

`native` runs the CLI on this host through the platform supervisor (Windows job objects, Linux
subreaper). `wsl` runs the Codex CLI inside a WSL2 distribution through the supervisor's bridge; it
needs the distribution's name, the Linux paths of its Node executable, of the installed bridge
(`dist/src/wsl-bridge.js` of `@temrax/supervisor`) and of a persistent Linux job directory of the
supervisor (`--wsl-slot`), and Windows interop already disabled in that distribution. The Claude CLI
and every writing job run native. Paths are fully qualified; `--codex` is a Linux path under `wsl`,
of a system install of the client (such as `/usr/local/bin/codex`): Codex's sandbox cannot start its
helper from a user install under the home, and the read-profile probe then fails. Git is never
looked up on the search path and no place comes from the environment: `--git` as given, else the
platform's usual place. On Windows that is `C:\Program Files\Git\mingw64\bin\git.exe` when it
exists, else the launcher `C:\Program Files\Git\cmd\git.exe`, which starts the former as a child
and so costs a second process per call; elsewhere it is `/usr/bin/git`. With none of them present
the command refuses and asks for `--git`.

## `temrax review`

```text
temrax review status --repository <bare repository> --pull-request <n>
             --repository-name <owner/name> --role <role> [--operation review|role] [--git <file>]
             [--vcs github --gh <file>]
temrax review run --repository <bare repository> --pull-request <n>
             --repository-name <owner/name> --role <role> --authors <file>
             --prompt-file <file> --result <new file> [--answer <new file>]
             [--probe-record <new file>] [--operation review|role] [--first-role <role>]
             [--locale en|de]
             [--route api-first|subscription-only] [--read-confinement strict|non-strict]
             [--caller-provider <provider>] [--git <file>] [--vcs github --gh <file>]
             and the client options of `route`
```

The review of one role on one pull request
([design note](../../docs/design/review-command.md)). `--repository` is the bare repository of the
local VCS adapter (`vcs-local`): it holds the pull request, its commits and the records. Base and
head are the pull request's now; the configuration is the base commit's, never an installation
folder or the candidate. A base configuration before version 5 has no review section and exits 3
(`review_unconfigured`). A version-5 file that sets up only the router, the models and the review
sections is enough.

With `--vcs github`, as for `temrax gate`, the pull request is read from GitHub through `gh` (`--gh`,
a fully qualified path), and `--repository` is a local repository of the project that holds its
commits (fetch the tip of the base branch first), the records and the reports; nothing is written to
GitHub. The reviewed pair is the merge base of the base tip and the head, then the head: exactly
what the pull request introduces, since the merge queue does not need branches that contain the
tip. Records are still judged against the tip, as the gate judges them. When the base branch changed
a path of that pair's view since the merge base, no record of the pair could count at the gate, so
both subcommands exit 3 with `base_moved_in_view` before any job: merge the base branch first.
`status` names the reviewed pair's base as `reviewBase`.

Both subcommands read the role's records on the pull request (verdicts for `review`, role results
for `role`; `qa` is refused `qa_not_available` as in `route`) and plan the round:

- no record: round 1, which requires every changed item of the view;
- the newest record is effective for the pull request now: no job runs, and that record answers;
- the newest record is stale (the head changed, the view changed, or the base moved inside the
  view): round n + 1 by the same role, which requires the delta's view items and, unless it is the
  last round under `review.shortCheck`, every changed item;
- a round above `review.rounds`: `rounds_exhausted`, without a job.

`status` writes the plan, the role's records and the newest record's answer, and runs no job.

`run` reads the author declaration (`{ "candidate": "<head>", "entries": [{ "kind", "family",
"model" }] }`; anything else is `authors_unreadable`), assigns the role, appends a fixed block that
names the round and its required items to the prompt, and runs the job as `route` does. A finished
job's record is written to `refs/temrax/verdicts` or `refs/temrax/results` and reported on the pull
request in the language `--locale` names. A blocked job writes no record, so its round stays free.
`--probe-record` (a new file in an existing folder, a fully qualified path) receives the probe record
of a job that ran, in exactly the form `route` writes, also when the job is blocked; a round
without a job (a current record, a blocked plan or assignment) writes none. An existing file or a
relative path refuses before any job.

The answer of a record: a verdict passes when it approves and has no finding of a severity in
`review.fixLevels`; a role result when its state is `finished`; and either only when its read
profile counts (`non-strict` only with `review.acceptNonStrict`, which the report discloses). Under
`mergeGovernance.verdict.effectLevel` `observing`, a blocking answer exits 0 and says `wouldBlock`.

The exit codes are those of `route`: 0 passes (or observing), 1 a blocking answer, 2 a blocked job,
a refused write or a failed report, 3 a refusal before any job (an option, the configuration, the
authors file, the pull request, `base_moved_in_view`, a blocked assignment), 4 an unexpected
failure. The output line:
`command`, `subcommand`, `exit`, `status` (`written`, `current`, `blocked`, `job_blocked` or
`refused`), `role`, `operation`, `pullRequest`, the record (`kind`, `digest`, `round`), the verdict
line, the findings and the outcome or the state, `readProfile`, `standing`, `effectLevel`,
`reasons`, `wouldBlock`, `report`, `result`, `answer` and, after a job, `probeRecord` (the file, or
null without the option).

## `temrax gate`

```text
temrax gate --repository <bare repository> --repository-name <owner/name> --pull-request <n>
            --contract <file> --green <digest> --checkout <worktree> [--git <file>]
temrax gate --vcs github --repository <records repository> --repository-name <owner/name>
            --pull-request <n> --contract <file> --green <digest> --gh <file> [--git <file>]
temrax gate accept --repository <bare repository> --repository-name <owner/name>
            --pull-request <n> --contract <file> --surface <id> [--surface <id> ...] [--git <file>]
            [--vcs github --gh <file>]
temrax gate records --repository <records repository> --repository-name <owner/name>
            --pull-request <n> --base <commit> --head <commit> --contract <file> [--git <file>]
temrax gate queue-plan --repository <records repository> --repository-name <owner/name>
            --pull-request <n> --base <B> --head <H> --group <Q> --contract <file>
            --run-id <id> --attempt <n> --workflow-ref <ref> --workflow-sha <commit>
            --pin-tag <pin-n> --pin-commit <commit> --out <folder> [--git <file>] [--node <file>]
            [--gh <file>]
temrax gate queue-plan --remote <https URL or full path> --repository-name <owner/name>
            --base <B> --group <Q> --gh <file> [--pull-request <n> --head <H> --contract <file>]
            --run-id <id> --attempt <n> --workflow-ref <ref> --workflow-sha <commit>
            --pin-tag <pin-n> --pin-commit <commit> --out <folder> [--git <file>] [--node <file>]
```

The merge path of single-user mode ([design note](../../docs/design/gate-command.md)).
`--repository` is the bare repository of the local VCS adapter, which holds the pull request, its
commits and every record. `--contract` is the contract head file `temrax verify` took; the operator
names it, and the output names its package and digest (a text rule of single-user mode, see the
note). `--green` is the green record of the delivery's verify run. `--checkout` is a worktree of the
repository at the pull request's head, with nothing changed: the recheck reads its files.

With `--vcs github` ([design note](../../docs/design/vcs-github.md)) the pull request is read from
GitHub through `gh` (`--gh`, a fully qualified path; Temrax holds no token), and `--repository` is
a local repository of the project that holds its commits and every record. The gate judges the merge
commit of the tip of the base branch and the head, computed there and never pushed, in a worktree it
adds and removes itself, so it takes no `--checkout`; a conflict exits 1 with `merge_refused` and
`merge_conflict` before any judgement. Reports stay in that repository and nothing is written to
GitHub but the merge: the adapter only puts the head into the merge queue, bound to the expected
head, and refuses a target without a merge queue (`queue_required`).

`gate` judges the pull request with the base's configuration and the stored records, writes the
decision to `refs/temrax/decisions`, reports it on the pull request, and merges only an open decision
of a required gate (`mergeGovernance.gate.effectLevel`) that is still current, bound to the base,
head and tree the decision names. An observing gate records `would-merge` or `would-block` and never
merges. There is no option that skips a check, and no command `merge`.

`gate records` runs before a pull request enters the merge queue
([design note](../../docs/design/published-records.md)). With the configuration at `--base` (both
commit options take full commit IDs of the repository), it writes the contract choice of
`--contract` for `--head` to `refs/temrax/choices`, and then checks the published stores: the
verdicts, the role results, the contract choices and the contract store, each whole, in the store
form, only grown, every record read exactly and of `--repository-name`. It answers every published
ref with its tip and pushes nothing; the caller publishes exactly those tips. A contract the
contract store does not hold, another contract for a head that has a choice, and every refusal of
the check exit 1 with `outcome: refused` and the `reason` (`code`, `ref`, `detail`); 0 is `checked`
with `choice`, `tips` and `counts`; 3 a refusal of the command line, the base or the head.

`gate queue-plan` is job P of the merge queue run in stage 1b, and `gate queue-run` with its stage
1b options job G ([design note](../../docs/design/queue-gate.md), "Trust boundaries of G and V").
P chooses the architect's confirmation for `--head` from the approval store at `--base`, plans
the group commit `--group` from a read-only work tree of it, executing none of its files, and
writes `--out`, which must not exist: `manifest.json` (`ci-verify-plan`) and the records it
carries as `evidence/<sha256>`. Exit 0 is `planned` with the path, the confirmation, the number of
obligations and `manifest`, the digest of the manifest's bytes; exit 1 is `unplanned` with the
reason, and nothing is written. An `adapter_refused` of the `node` adapter names in `checks` the
check it could not plan and why (`launcher_unknown` for a project tool whose identity the lockfile
does not give exactly; row M7.6n). With `--gh` P finds the donor of the run's history (row M7.6b),
carries the growth basis in the plan (the chosen entries of the donor's index with their scaffolds
and base plans) and names the donor and the growth case in `history`; without it
the run has no donor and every growth basis is `missing`. With `--remote` in place of
`--repository` (row M7.6e) P takes only Q and B: it reads Q's queue entry through `--gh` with
`gate queue-run`'s reader, fetches Q, H and the published records from the remote into a
repository of its own, and resolves the pull request, H and the contract chosen for H with G's own
steps; the contract head comes from the published contract store. A step that fails exits 1 with
`unplanned` and G's reason (`entry_stale`, `contract_unchosen` and the others, or
`contract_unstored`, `contract_unreadable`), and the line names the pull request and head from the
moment P read Q's entry current. The three subject options come all three or not at all; given
with `--remote` they must agree with what P resolved, else `subject_mismatch` names both. Every
option form is checked before anything is read. G's `gate queue-run` takes
`--history-out` with the other stage 1b options and writes the run's history artifact there.

`gate accept` runs only at a terminal. It shows the head, its tree, the contract and the images of
the named surfaces, and the approver types the account. The record is written only for an account
the base lists in `mergeGovernance.approvers`; no option can name the account or answer in advance.

The exit codes are those of `route`: 0 merged, enqueued or an observing decision (accept: written);
1 a block, or a merge the adapter refused on the request or its target such as `stale_base`
(accept: not accepted or an unlisted account); 2 a refused composition, a decision that stayed not
current over three judgements, a failed report or another adapter refusal (accept: a refused write);
3 a refusal before any judgement (an option, the pull request, the checkout, the base, no terminal);
4 an unexpected failure. The output line of `gate`: `command`, `exit`, `outcome` (`merged`,
`enqueued`, `observed`, `blocked`, `merge_refused`, `refused`, `not_current`, `report_failed`),
`pullRequest`, `base`, `head`, `tree`, `contract`, `green`, `decision`, `report`, `merge`, `reason`
and `judgements`.

## `temrax doctor`

```text
temrax doctor [--git <file>] [--claude <file>] [--codex <file>] [--codex-home <dir>]
              [--launcher native|wsl] [--wsl-… as for route]
              [--claude-model <model> --claude-effort <effort>]
              [--codex-model <model> --codex-effort <effort>] [--probe-profiles] [--config-dir <dir>]
              [--verify-repository <dir> [--verify-base <commit>]]
              [--vcs github --gh <file> --repository-name <owner/name>]
```

`doctor` works with disposable files only: one folder of its own below the system's temporary
folder (private to the user) and, for WSL, one below `/var/tmp` in the distribution; both are
removed at the end. Each check runs in a job directory of its own there, so one unconfirmed end
blocks no other check. Only when a check's process end stays unconfirmed are the run's disposable
folders kept and named in the operator steps, since removing them could race the workload.
`doctor` never writes into the CLI's persistent job directories: on Linux and in WSL the
supervisor inspects a disposable copy of a job directory's records; a Windows job directory is not
inspected, because there inspection itself ends a job whose helper was lost (the helper's cleanup
ends the job object the records name, so inspecting a copy would end it too), which is the
recovery of the next start. The slot state of `temrax slot` is inspected on every platform: its
record is read through the slots package's own reader (which holds the state lock for the read, as
every reader does) and whether its holders live is asked of the supervisor's identity probe, whose
Windows helper is built in the disposable folder; an entry with a state folder's name that is no real folder (a file, a link, a junction) is reported `state_unreadable`, never skipped; the jobs of holds are not inspected, `temrax slot
reap` decides them. `doctor` never changes a host or distribution setting.

The read-profile probe (`--probe-profiles`) runs the real client on the subscription like `route`
does, in its own home: the client keeps its own session record there, as after any review.
Disposable client homes would need copies of the client's login, which `doctor` does not make.

| Check                                 | Passes when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native.keeper-compiler`              | Linux: `cc` compiles a source that includes the C library headers the keeper needs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `native.helper`                       | The supervisor's helper builds in a disposable folder and answers its verbs (Windows: `birth`, `identity`, `cleanup`; Linux: the build), and on Windows every helper already built in the CLI's job directories and the slots' identity folders answers them too; otherwise `helper_start_failed` or `policy_blocked` with the cause, and the Smart App Control state and whether the Code Integrity log is readable as context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `native.launcher`                     | A process tree (root and child) runs through the native supervisor with a confirmed end and both outputs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `git`                                 | `--git --version` answers through the native launcher                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `client.claude`, `client.codex`       | The client answers `--version` on its launcher; the version is recorded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `wsl.environment`                     | The distribution runs WSL2, Windows interop is disabled (no enabled Windows binary format, no interop variable), and `cc` compiles with the headers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `wsl.launcher`                        | A process tree runs through the bridge in a disposable Linux job directory with a confirmed end                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `jobs.git`, `jobs.native`, `jobs.wsl` | The last job of the job directory has a confirmed end, or the job directory is unused (Windows: `not_run`, `windows_recovers_on_start`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `slots`, `slots.<state folder>`       | No slot state exists (`slots`), or per state location below `state/execution`: the record reads exactly and no hold or waiting contender belongs to an ended process (`reap_needed`) or one the supervisor cannot judge (`holder_unknown`); `state_unreadable` and `state_busy` block                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `host.personal`                       | Passes for a host marked personal (`marked`, with its providers and time), an unmarked host (`unmarked`) and a CI run (`ci`); a record at the mark's place that the router does not read as a mark blocks (`mark_refused`, the reader's reason in the detail, an operator step)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `profile.<client>.<launcher>`         | With `--probe-profiles`: a probe on the subscription of a provider the personal-host mark does not cover, and every subscription probe in a CI run, is not run (`subscription_not_personal`, no launch); otherwise the read-profile probe of `route` passes on the subscription; the detail names the model, the effort and the checks that failed, and for the Codex CLI the summary of its trace; a passed probe of the Codex CLI is remembered as the qualification of its key (`qualification` names the key), a failed one forgets any pass of that key (`forgotten`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `qualifications.codex`                | Always passes: the detail lists each remembered qualification of the `strict` read confinement with its state as `route` would judge it now (`valid`, `expired` after the maximum age of the configuration in `--config-dir` or else 7 days, or `refused` when its record does not read exactly), its key parts and its time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `verify.configuration`                | With `--verify-repository`: the repository's own Git configuration holds no key that could steer Git, and `temrax.config.json` at `--verify-base` (default the checkout's `HEAD`) is read through Git and resolved; the detail names its version, whether the evidence section is `configured` or the `defaults`, the adapter, the check kinds, the effect level, the unknown policy, the store, the approval ref and the slot state folder verify runs take                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `verify.adapter`                      | The installed stack adapter the configuration names answers `describe` through the native supervisor, in a disposable job directory; the detail names the adapter, its version and runners                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `verify.runners`                      | The adapter plans the whole tree (`affected` of every path, then `steps`) and every test step's runner is qualified; the detail counts qualified and blocked steps per runner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `verify.reuse`                        | Never passes: `not_run` `no_grant`, since reuse needs a tier-3 grant from protected installation configuration and no adapter has one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `vcs.github.settings`                 | With `--vcs github`: the repository's GitHub settings, read only through `gh` (GET only), show the merge queue as the only path into `main` and a required workflow bound to its source. Each problem blocks, the first is the reason and all are in the detail: `queue_missing`, `direct_path` (a missing `pull_request`, `non_fast_forward` or `deletion` rule), `bypass`, `bypass_unreadable`, `required_workflow_missing` (no bound entry requires `.github/workflows/queue-gate.yml`), `required_workflow_exempt` (the rule exempts the branch's creation), `required_workflow_unbound` (another repository, another ref, a malformed commit), `check_unbound` (a required status check that names no app), `settings_unreadable`, `platform_unavailable`. The detail names each required workflow with its pin (`branch` or `commit`), each required status check with its app and the rulesets read, and lists each required status check bound to GitHub Actions as a note `candidate_satisfiable`, never an error: the candidate's own workflows run under the same app and can satisfy it, so such a check (`ci-gate`) is no protection; the protection comes only from the required workflow |

A check is `passed`, `blocked` with a reason, or `not_run` with a reason (`launcher_unqualified`,
`not_requested`, `configuration_refused`, `no_grant`). A verify check passes only from an answer it
read: without a qualified native launcher no adapter starts, and an adapter answer whose end the
supervisor did not confirm blocks (`adapter_no_answer`) and keeps the disposable folder. The **support matrix** lists only the launchers whose probe passed on this host
and only the clients whose read-profile probe passed. The profile probe calls the model once per
client; without `--probe-profiles` no model is called.

### Helper failures

A check whose job never started because the supervisor's helper failed is blocked with the
helper's class, not as an unconfirmed end: `policy_blocked` when the operating system recorded that
its application-control policy refused the helper (Windows, an enforced-block record of the Code
Integrity log), `helper_start_failed` for any other or unproven cause. The detail names the call,
the executable, Node's error code, the exit status and, for a policy block, the record. Nothing ran,
so the disposable folder goes. The Smart App Control state is context only and never the cause.
`doctor` changes no protection setting and needs no administrator rights.

### Unconfirmed jobs

A job whose keeper was lost (`unconfirmed_after_keeper_loss`) or whose end is otherwise unknown
(`end_unconfirmed`) blocks its job directory: a new job there is refused, and Temrax never releases
or replaces it. Resolving it is an operator step: end every process the job may have left through
the operating system (restart the host; for a WSL job directory `wsl --shutdown` also ends every
Linux process), then move the job directory aside. A live job reports `job_active`. On Windows the
supervisor's helper recovers a lost client by itself.

### Operator steps

The report's `operatorSteps` name what the operator must do, for example disabling Windows interop
in the distribution (`[interop] enabled=false` in `/etc/wsl.conf`, then `wsl --terminate`),
installing `cc` and the C library headers, resolving an unconfirmed job, or reaping a slot state.

## `temrax host`

```text
temrax host mark-personal --subscription <provider ids>
temrax host unmark
```

Subscription routes stay personal (REQ-SEC-006): the router allows a subscription only on a host the
operator marked as personal, for the providers the mark names, and never in a CI run. Without the
mark `subscription-only` jobs are refused (`subscription_not_personal`, exit 2, no call), `api-first`
jobs never switch to the subscription, and `doctor` runs no subscription probe; a server therefore
uses the API route only.

- `mark-personal` writes the mark for the comma-separated provider ids (for example
  `openai,anthropic`), each once, in the registry's form, then reads it back with the router's
  reader. It is refused in a CI run (`host_in_ci`). The record holds the ids, the time, and a
  digest of the host name and the user name, never a key. A record the reader does not accept is
  removed again and the command exits 1 with the reader's reason.
- `unmark` removes the mark; a host without one stays unmarked.

The output line names the verb, the state and the mark's file. The mark's rules and stated limits
are in `docs/design/personal-host.md` of the repository.

## `temrax slot`

```text
temrax slot run --cwd <dir> [--config-dir <dir>] [--lanes <n> | --exclusive] [--label <id>]
                [--resource <name>]... [--docker <file>] [--root <dir>] [--delivery <id>]
                -- <file> [<argument>]...
temrax slot status [--config-dir <dir>]
temrax slot cancel --acquisition <acquisition> [--config-dir <dir>]
temrax slot reap [--config-dir <dir>] [--docker <file>]
temrax slot release --operator <acquisition> --reason host-restarted|processes-ended|resource-removed
                    [--config-dir <dir>] [--docker <file>]
```

`slot` is the slot API of `@temrax/slots` on this host: N load slots and one exclusive window per
state location, waiting in arrival order, a protected run that ends only through `cancel`, and
`reap` as the release after a crash (the operator release is its operator-confirmed form for one
hold). The operation is the first word; each operation takes
only its own options, and `--resource` is a list option. The slot state lives in
`<home>/.temrax/state/execution/<state folder>`, the job directories of its protected runs beside
it in `<state folder>.jobs`, those of resource calls in `<state folder>.lanes`.

1. **Configuration** only from `--config-dir` (the folder holding `temrax.config.json`; nothing is
   searched). Version 3: its `execution` section (slot count, lanes, the window, acquisition
   deadline, runtime limit, report interval, cancel wait, state folder, resources). Versions 1 and
   2, and no `--config-dir`: the documented defaults (two load slots, one lane, the window offered,
   a 4 h acquisition deadline, a 1 h runtime limit, 60 s reports, a 120 s cancel wait, the state
   folder `default`, no resources). The output names which applied (`configuration`). A refused
   configuration exits 3 (`config_refused`). Contenders of one state folder should agree on its
   load slot count.
2. **`run`** reaps first, then acquires one hold (`--lanes`, 1 by default, or `--exclusive` for the
   window) under `--label` (`run` by default) with the resources named, runs the command once in
   the hold through the supervisor, and releases the hold. The command follows `--`: a fully
   qualified executable and its arguments, passed as a vector and never through a shell or the
   search path, in `--cwd`, with the resources' run environment over this process's environment.
   Its standard output and error go to the CLI's standard error; standard output stays the one JSON
   line. A configured `postgres-docker` resource needs the Docker client (`--docker`, else its
   usual place; never the search path); its calls run through the supervisor.
3. **Waiting.** When the run joins the queue, the CLI emits a `time_span` wait start (and its end
   once the wait ends) into the observation inbox of `--root`, by default `--config-dir`, in the
   `operational` stream of the configuration's namespace: phase `slot`, wait reason `host` when
   the exclusive window is held, requested by this run or by a contender that arrived earlier, and
   `slot` otherwise; source `temrax-slot`, the span named after the acquisition, the delivery from
   `--delivery`. No free text and no path. Without `--root` and `--config-dir` nothing is emitted.
   The output's `waited` names the reason, the milliseconds and what the inbox answered.
4. **`status`** lists holds (acquisition, entry, label, slots, holder and whether the supervisor
   says it lives, times, `running`, a cancel request), waiting contenders and recent reaps.
   **`cancel`** records a cancel request for a hold and waits for its run's confirmed end.
   **`reap`** releases what processes proven ended left and lists what it keeps, with the operator
   step for each reason other than `holder_living`.
5. **`release --operator`** releases one hold that `reap` can never end, when the supervisor shows
   that no helper of its job works any more: a reserved start whose generation never appeared and
   whose not-started marker is gone, a job whose helper the supervisor proved lost
   (`keeper-lost`, `witness-lost`), or a lease whose end its adapter cannot confirm. It is refused
   while the holder lives or cannot be judged (`holder_living`, `holder_unknown`) and for every
   other state of the job (`run_active`): one the supervisor still works on (`cancel` ends it), or
   one whose records do not show that its helper ended. End the job's processes (restart the host)
   or remove what the lease made through the operating system first, then state that with
   `--reason`. One JSON line is appended to `<home>/.temrax/state/execution/operator.jsonl` before
   anything of the hold changes: time, state folder, acquisition, entry, label, holder identity,
   job state (`none`, `ended`, `unconfirmed`, `start_unconfirmed`), the resources the hold records
   leases of, and the reason; the output adds the leases whose end stayed unconfirmed. The job
   directory of an unconfirmed job stays.

| Exit | `slot`                                                                                                                                                                                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `run`: the command ended with exit code 0 and the hold was released; `status`; `cancel` ended the run; `reap` kept nothing but living holders; the operator release released                                                                                      |
| 1    | `run`: the command ended with another exit code or after a cancellation; `cancel` of a hold that does not exist; `reap` kept a hold the operator must look at; a refused operator release                                                                         |
| 2    | The slot job is blocked: not admitted (`deadline_passed`, `resource_refused`, `state_busy`, `state_unreadable` and the other slot refusals), the run's end not confirmed, the launch failed, or the hold kept because it could not be released (`releaseRefused`) |
| 3    | Refused before any slot was asked for: options, configuration, or a request the configuration does not allow (`invalid_request`, `window_not_offered`)                                                                                                            |

## `temrax verify`

```text
temrax verify plan    --repository <dir> --base <commit> --contract <file> [tools]
temrax verify approve --repository <dir> --base <commit> --contract <file> [tools]
                      --approver-profile <id> --evidence <path>:<line>... [--exclude <group>]...
                      [--growth-initial <digest>] [--growth-previous <digest>] [--growth-approved]
temrax verify confirm --repository <dir> --base <commit> --head <commit> --contract <file>
                      [tools] --approver-profile <id> --evidence <path>:<line>...
                      [--exclude <group>]... [--growth-initial <digest>]
                      [--growth-previous <digest>] [--growth-approved]
temrax verify confirmation --repository <dir> --base <commit> --head <commit> --contract <file>
                      [--git <file>]
temrax verify run     --repository <dir> --base <commit> --contract <file> [tools]
                      --approval <digest>
temrax verify aggregate --repository <dir> --base <commit> --contract <file> [tools]
                      --approval <digest> --assign-candidate <commit>
temrax verify recheck --repository <dir> --base <commit> --green <digest> [--git <file>]
temrax verify aggregate-status  --repository <dir> --base <commit> [--git <file>]
temrax verify aggregate-release --repository <dir> --base <commit> --run <run> [--git <file>]
temrax verify --ci-shard --ci-out <folder name> [--git <file>]
temrax verify queue-run --repository <dir> --plan <folder> --out <folder> --attempt <n>
                      [--git <file>] [--node <file>]
tools: [--git <file>] [--node <file>] [--python <file>] [--playwright <file>]
```

`verify` composes `@temrax/verify`; the design note is
[verify-command.md](../../docs/design/verify-command.md). `--repository` is the candidate checkout,
its `HEAD` the candidate; `--base` is the expected base as a full object ID. `--contract` names a
contract head file: a regular file of at most 64 KiB of UTF-8, read with the record reader of
`@temrax/schema/verify` (`contract_unreadable`, `contract_refused`). Git and the tools are fully
qualified paths, never looked up on the search path; Git defaults to its usual place, `node` to the
Node that runs the CLI, and `python` and `playwright` are absent unless given. `--evidence`,
`--exclude` are list options.

**Project tools (row M7.6n).** A plan of the `node` adapter names the compiler, Prettier and ESLint
by their identity in the lockfile (`pkg-` tools). Before `run` and `aggregate` start, they bind each
one to the launcher installed in the checkout, as the profile's `node` with that launcher, when the
installed package is the one the plan names; the answer names how each bound (`launchers`), and an
obligation whose tool did not bind blocks (`runner_unqualified`). The bound launchers are no part of
the environment profile the plan binds.

**The confirmation (stage 1b, REQ-VERIFY-024).** `confirm` is the architect's, run in the architect's
own session. `--repository` is the records repository and holds both commits; `--head` is the pull
request's head.

- It forms the merge of the head into the base, as the queue would: `merge_conflict` when they do
  not merge cleanly. Git's own merge forms it in a scratch repository that reads the repository's
  objects, so the repository's configuration, attributes and replace objects play no part; its
  configuration is checked first (`unsafe_git_configuration`, as for a plan). Only a clean merge
  writes its objects into the repository.
- It refuses any changed path outside the contract's scope (`contract_scope`), before anything runs.
- It then plans and counts a detached worktree of that merge, which it removes again. It stores a
  version-2 plan approval under the base's approval ref, as `approve` stores version 1: the
  architect role with `--approver-profile` as its model profile, and the subject (base, head and the
  merge's tree). The binding names the merge commit, whose parents are the base and the head.

`confirmation` plans and writes nothing, the merge's objects included. It answers whether such an
approval is stored for exactly this base, head, the merge's tree and the contract:

- exit 0, `confirmed`, with the approvals' digests;
- exit 1, `unconfirmed`, with `confirmation_missing` or `merge_conflict`.

A store with a record the reader refuses, or a commit that does not resolve, is a refusal
(`verify_refused`), never `confirmation_missing`. It is the question the gate launcher asks before the enqueue, from a later row on.

**The queue run's V (stage 1b).** `queue-run` is job V of the merge queue run. `--repository` is
its checkout of the group commit (`checkout_mismatch` otherwise), `--plan` P's artifact folder of
the same run (`plan_unreadable` for a manifest or record that does not read, or a record not under
its digest), `--attempt` V's own attempt of the run. It counts the cases, builds the scaffold,
derives the server approval, stores both in the checkout's approval store, runs P's obligations as
`run` does, and writes `--out`: `manifest.json` (`ci-verify-run`) and the green record, step
records and dispatches as `evidence/<sha256>`. Exit 0 is `ran` with the green record's digest;
exit 1 is `failed` with the reason, and the manifest names no green record; its `run` names, among
where it stopped, how each project tool of the plan bound to the launcher V's install wrote
(`launchers`: `bound`, `missing`, `version_mismatch`, `integrity_mismatch`, `bin_mismatch`,
`unreadable`; row M7.6n).

Every rule comes from `temrax.config.json` at the base, read through Git (claim 11): the stack
adapter, the check kinds `evidence.stack.checks` it is started with, the unknown policy, the effect
level, the growth threshold, the store, the approval ref and the slot settings. The candidate's own
configuration plays no part, and a candidate that changes it together with product code is refused
at admission (`mixed_change`). Required check kinds of an adapter that has no build and static parts (any but `node`) stop
the plan (`checks_unsupported`), and so do conflicting facts the adapter gives for one step that
several groups name (`steps_conflicting`); doctor blocks on both too. A version-2 contract head
must be its package's authorized contract in the contract store the base's version-5
configuration names, judged with its approvers, before any adapter runs; else the plan stops
(`contract_unauthorized`, or `contract_superseded` for an earlier revision). A version-1 head
plans as before. Before any other Git call the repository's own Git configuration is
read: a key that could steer Git stops the plan (`unsafe_git_configuration`).

1. **Plan** (all three operations): the installed adapter runs out of process through the
   supervisor; `planChange` plans the change between base and `HEAD` (tier 1: no test graph, the
   whole suite); the adapter's `steps` answer gives each step's qualification, report and listing.
   A step whose runner lists its cases runs its listing through the supervisor with the step
   environment; its report path must be writable inside the checkout (no link on its way, no case
   alias). A listing that cannot run that way, has no tool or does not end confirmed with exit code
   0 leaves its step `failed` in the inventory. The `inventory` answer counts the cases. A plan that cannot be made exits 1 with
   `stage` `plan` and its reason; `plan` and `approve` exit 1 with `inventory_missing` when the
   cases cannot be counted. `plan` stores nothing and names the scaffold digest an approval binds.
2. **Approve**: a single-user approval by the role `architect` with `--approver-profile`, every
   group decided `run` (reason `fixed`, `risk`, `broad` or `affected`) except those
   `--exclude` names (`unaffected`); a group the plan does not have or a mandatory group is
   refused. Every decision names the `--evidence` lines, which admission checks at the bound head.
   The growth basis is the scaffold itself unless `--growth-initial` and `--growth-previous` name
   earlier scaffolds; `--growth-approved` records the approver's word on growth. The approval is
   stored under the approval ref with the records it names and its digest is printed.
3. **Run**: `runVerification` under `--approval`: admission, case growth, execution of every
   obligation in a slot hold of this host's slot state (the one `temrax slot` uses), the green
   record and the verify result. Reuse is asked for without a grant: the result names
   `tier_unqualified` and every obligation runs fresh. The output names the verdict, reason, mode,
   whether it blocks, where a blocked run stopped and why admission refused, the counts, each
   obligation, the recorded digest and the green record. Exit 0 unless the result blocks (a run of
   effect level `required` that did not pass): an observing run exits 0 whatever its verdict.

The step environment is a fixed list of variable names per platform (`stepEnvironment` in
`src/verify-plan.ts`: the system, temporary-folder and search-path variables, no credential name), each taken once from the
CLI's environment (`environment_ambiguous` for two spellings with different values); nothing else
reaches a step. State lies below `<home>/.temrax/state/verify`: `evidence` (the local evidence
store), `journal/<store key>` (one per approval store: the repository's common Git directory and the
approval ref), `results/<run pseudonym>/verify-result.json` (the recorded result, for
`temrax observe --verify-results`) and `jobs` (job directories of the adapter and the listings).
A store destination other than `local` is refused (`store_unsupported`).

A run stopped before a base plan exists (the plan stage) records no verify result.

**Recheck** (REQ-VERIFY-009, the `--check --execution-plan` of the requirement): whether the green
record `--green` applies to the checkout's `HEAD`, the green head itself or the merge of exactly
that head onto `--base`, decided by `recheck` of `@temrax/verify` without execution. It opens no
slot, runs no listing and starts no step; the installed adapter is asked only `layout` and
`affected` for the paths the base moved by. The rules come from `--base`; the checkout must be
exactly `HEAD`'s tree (`dirty_tree` otherwise). Exit 0 `holds` with the moved paths, exit 1
`stale` with the reason (`green_missing`, `head_not_merged`, `test_impact`, …) and its detail. At
tier 1 (`node`, `python`) every move of the base has a test impact.

**Aggregate run** (REQ-VERIFY-014, REQ-VERIFY-015 single-user part): `aggregate` is `run` over the
window from `--base` to `HEAD` between `startAggregate` and `finishAggregate` of the marker store at
the base's `git.markerRef`. It starts only on the owner's assignment of exactly that window:
`--assign-candidate` must be `HEAD` and `--base` the marker's last green commit (or, before the
first run, the assigned start), no other run may be marked running, and the marker is written by
compare-and-set; a refused start exits 1 with `stage` `aggregate` and runs nothing. The marker
moves to `HEAD` only for the run's own checked green record, bound to the window, whose approval
runs every group and whose plan covers the whole tree; anything else frees the marker and keeps
the last green commit. The output adds `aggregate` (window, number of merges, end); exit 0 only
when the marker moved. `aggregate-status` prints the marker's revision, last green commit, the
merges since it up to `HEAD`, whether `collection.recommendAfter` recommends a run (it never
starts one) and the running run. `aggregate-release` is the operator's release of the running
marker of `--run` (exit 1 `not_running` or `marker_moved` otherwise); the last green commit stays.

**CI shard** (REQ-VCS-008): `--ci-shard` is the shard job of a run dispatched through
`@temrax/ci-github-actions`, as its workflow template runs it. It reads the `ci-dispatch` record from
`TEMRAX_CI_REQUEST` with the record reader, the shard index from `TEMRAX_CI_SHARD` (it must name a
shard of the record) and the job's `GITHUB_WORKSPACE`, `GITHUB_SHA`, `GITHUB_REPOSITORY` and
`GITHUB_RUN_ID`, each in a fixed form; the job must run the record's repository at its head, and the
checkout must be exactly that head's tree (`ci_environment`, `ci_request_refused`, `ci_unbound`,
exit 3, nothing written). `--ci-out` is one folder name inside the checkout. It then writes the
shard's `ci-shard-result` with `writeShardResult`, bound to the record's repository, head and
nonce, the run and exactly the steps dealt to the shard, and exits 1. **It executes nothing:** the
record names steps by identity only, and the CI checkout holds no plan approval, base or contract
head, so no step can pass admission there. Every obligation is reported `blocked` with no evidence,
so a collection of the run is never green. Running a shard's steps in CI, and dispatching from this
command, are later work.

## `temrax observe`

```text
temrax observe [--repository <dir>] [--root <dir>] [--config-dir <dir>]
               [--stream operational|evaluation] [--main <ref>] [--delivery-pattern <pattern>]
               [--claude-projects <dir>] [--codex-home <dir>]... [--codex-sessions <dir>]
               [--project-folder <dir>]... [--router-results <dir>]... [--router-job-records <dir>]...
               [--verify-results <dir>]... [--expect <adapter>]... [--measurement-line <delivery>]
```

`observe` stands alone (REQ-PROD-002): it needs no router, no key, no network and no procedure
package. It reads this host's telemetry of one repository and the repository's own Git records,
appends them to the journal of one stream and writes that stream's report. `--codex-home`,
`--project-folder`, `--router-results`, `--router-job-records`, `--verify-results` and `--expect`
are list options and may be given more than once; every other option once.

**The host names the store and the sources** (REQ-OBS-016), so a call on such a host names no
folder: `TEMRAX_OBS_REPOSITORY` the repository, and the variables of the declared namespace's
prefix (`TEMRAX_OBS_<NAMESPACE>_`, for example `TEMRAX_OBS_OBSERVATION_`) the rest: `ROOT`,
`CLAUDE_PROJECTS`, and the lists `CODEX_HOMES`, `PROJECT_FOLDERS`, `ROUTER_RESULTS`,
`ROUTER_JOB_RECORDS` and `VERIFY_RESULTS` (separated by the platform's path list separator). An
option replaces its variable. These variables lie in the observation prefix, which verification
keeps out of its evidence. A host that names no repository and a call without `--repository` are
refused before anything is read or written.

1. **Configuration** from `temrax.config.json` in `--config-dir`, by default in the repository
   folder; the file is read, never changed. Version 2: its `observation` section (destination,
   namespace, free text, path treatment, predicate). Version 1 has no such section: the documented
   defaults apply (`file`, namespace `observation`, free text off, paths pseudonymized, predicate
   `default`). A refused configuration exits 3 (`config_refused`); a predicate the observer does
   not know exits 3 (`predicate_unknown`).
2. **Deliveries** from Git: merges on `--main` (default `refs/remotes/origin/main`) whose subject
   names a pull request; the delivery is the subject's first word when `--delivery-pattern`
   (default: any event identifier) matches it whole, and a merge without one is counted as
   unregistered. No package list is read. Worktrees from `git worktree list`; work windows from
   each worktree's `HEAD` reflog. **Decided heads:** the gate decision records of the local store
   (`refs/temrax/decisions`, written at submit and read with the schema's exact reader under their
   digest) bind the head of a merged pull request, and every commit off the main line it holds, to
   that merge's delivery. A window or a review whose commit no merge's tree names (the merge queue
   landed the head on a moved base) or that no branch holds any more (deleted after the merge)
   binds through it; a commit two deliveries' heads hold binds to neither.
3. **Telemetry**, read only below the declared folders, through the versioned adapters of
   `@temrax/telemetry`:
   - Claude Code transcripts below `--claude-projects` (default `<home>/.claude/projects`) in a
     project folder whose name is the encoded folder of a worktree of the repository (case folded
     only on Windows and macOS); the encoding is lossy, so each transcript is read only when the
     first folder it records (`cwd`) is a current worktree, and is placed there;
   - Codex rollouts of every Codex home `--codex-home` (or `CODEX_HOMES`) names, default
     `<home>/.codex`: its `sessions` and its `archived_sessions` (an archived thread leaves
     `sessions`), and of `--codex-sessions` when given; read only those whose first line
     (`session_meta`) records the folder of the project;
   - **the project:** a record is read when the folder it records is a current worktree (placed
     there) or lies below a project folder `--project-folder` (or `PROJECT_FOLDERS`) names, and a
     Claude project folder is searched when its name is a worktree's or begins with a project
     folder's. A record of a removed worktree is stored without a place: no window binds it until a
     decision record or a later window does, and its usage counts as unattributed, never lost. The
     store keeps every record it once read after the client deletes it (REQ-OBS-020);
   - a recorded folder is compared as text only, by the platform's own path rules: absolute,
     normalized, trailing separators removed (on Windows `` and `/`, elsewhere only `/`, where a
     backslash belongs to a name), case folded only on Windows and macOS; it is never resolved, so
     a recorded network share is never reached, and never written;
   - router results (`result.json`) below each `--router-results` folder: a result is journaled
     with the delivery its reviewed commit binds to by ancestry, or without a delivery when it
     names no commit (another format); a result whose commit binds to no delivery yet is not
     journaled and counted (`router_results_awaiting_binding`), so its journal entry never has to
     change when the delivery merges. The probe gates a result shows are a cost gap
     (`router-probe-gate`), since result version 1 records no probe cost; a result of another
     format is one gap of the result source, and its probe gates are not known.
   - verify results (`verify-result.json`, as `temrax verify run` writes them) below each
     `--verify-results` folder, bound to deliveries like router results by the candidate the
     result names; a file the verify result reader refuses (another format, a partial or foreign
     file) is journaled without a delivery as one gap of the `verify-result` source, never as an
     outcome. The results waiting for their binding are named in the command's output line
     (`verifyResultsAwaitingBinding`).
     Without a project folder only sessions started in a current worktree are read. Once
     `observe` has read a session, the append-only journal keeps it after its worktree is removed
     and after the client deletes its file.
     A link (to a file or a folder), a folder that cannot be listed, and a file outside its root or
     above its bound are refused and counted (`source_refused`), never followed or read. A default folder
     that does not exist is read as nothing; a default folder that is no real folder is refused and
     counted. A folder given by option must exist (`source_missing`) and be a real folder
     (`source_refused`); both refuse the command line before anything is read or written. A real
     folder is a folder that the operating system resolves to itself: whatever its spelling (a
     trailing separator, `.`), no link at its own name or among its parents.
4. **Journal**: every event passes the inbox (privacy filter, validation) and the collector, the
   journal's owner, into the stream's journal (`file` or `git-ref`). An event the journal already
   holds is not appended again.
5. **Analysis and report** of the stream's journal only: attribution by work windows, valuation
   with the bundled price catalog, the configured predicate, `--expect` as the adapters every
   delivery is expected to have events of. The report is written as two new files,
   `<root>/.temrax/<namespace>/<stream>/reports/<UTC time>.md` and `.json`; `--root` (default the
   repository folder) is the folder that holds the namespace.

`observe` writes nothing outside the namespace: no file of the repository, no branch, no
configuration, no telemetry file. The output line: `command`, `exit`, `stream`, `collect` (the
collector's status), `emitted` (inbox outcomes), `appended`, `journalLines`, `deliveries`, `gaps`,
`report` and `reportJson` (the two places relative to the root), `staleness` and `stalenessLine`
(this collection's time; the last collection before it, the time of the stream's newest report;
the inbox records still pending after it, counted in the inbox whatever the collector's status, or
`unknown` when the inbox cannot be read; and the time of the oldest source record read but not yet
stored, a result or job record waiting for its delivery; `none` when there is none), and, only with `--measurement-line <delivery>`,
`measurementLine`: the delivery's line from the report (REQ-OBS-019; figures, states and
identifiers only, `null` for a delivery the report does not hold). Without the option no line is
produced. Exit 0 when the collector
collected and the report was written; 1 when the collector did not collect (busy, broken journal),
the report then shows what the journal held; 3 for a refused command line or configuration.

The report's sections, states and gaps are fixed English identifiers; the observer package's
README lists them. A display per locale is a later phase.

Git runs only the observer's read-only forms (no transport, no user or system configuration); unlike
`route`, `observe` takes the `git` the search path names, as the observer package does.
