# The `verify` command, doctor for verify state and the live verify-result source

Design note of M4.11a (REQ-CORE-005 verify part, REQ-CORE-010, REQ-VERIFY-021, claims 7, 8 and 11).
It composes what `@temrax/verify` already decides; it adds no rule of its own.

## Command

`temrax verify <operation> [options]`, one JSON line on standard output, exit codes as every
command (`0` the domain answer allows, `1` it blocks, `3` refused before any work, `4` failure).
Every option comes from a fixed allow-list per operation (`parseOptions`): no positional argument,
no `--name=value`, no unknown or repeated option; nothing of the command line reaches another
program unparsed.

| Operation      | Does                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------ |
| `plan`         | plans the change between `--base` and the checkout's `HEAD` and counts its cases; stores nothing |
| `approve`      | plans the same way, then stores a plan approval of that scaffold under `git.approvalRef`         |
| `confirm`      | In team mode, plan the merge of `--head` into `--base` and store an account-bound approval       |
| `confirmation` | In team mode, look up the approval for the given base, head, merge tree and contract             |
| `run`          | plans and counts again, then runs the full selection or the approved plan                        |

Use `--repository` for the checkout and `--base` for the full base commit ID. In single-user
mode `plan`, `approve` and `run` use repository scope when `--contract` is absent. Team
operations use a contract head file. The reader accepts a regular UTF-8 file up to 64 KiB.
Supply fully qualified tool paths. Node defaults to the CLI runtime. `approve` adds
`--approver-profile` and at least one `--evidence <path>:<line>`. Only a team may add
`--exclude <group>` entries, and a mandatory group always runs. Team runs, aggregates and
runs with a known-failing list require `--approval`. A single-user run without it uses the
same full selection as the queue. It stores the counted scaffold and its inputs. The scaffold
digest binds each dispatch. The gate checks the base mode and every receipt.

`confirm`, `run`, `aggregate` and `queue-run` accept the same repeated `--enforcing <prefix>` as
the gate. The caller supplies its full list. With no option the packaged CLI has no additional
paths and the source CLI uses the [installed queue wrapper's list](queue-gate.md#the-enforcing-paths-behind-ci-gate).

**Rules from the base, never from the candidate (claim 11).** The stack adapter, the required check
kinds (`evidence.stack.checks`), the unknown policy, the effect level, the
store destination, the approval ref and the slot settings all come from `temrax.config.json` at
the base commit (`baseConfiguration`). The installed adapter runs out of process through the
supervisor with the fixed argument vector of `supervisedStackTransport`, which carries the base's
check kinds; required kinds of an adapter without build and static parts (any but `node`) are refused
(`checks_unsupported`), never dropped. The adapter `command` runs the project's own
[test commands](test-commands.md), also from the base. One step that several groups name is one obligation: its
facts from the adapter must agree, else the plan stops (`steps_conflicting`). A destination other than `local` is refused (`store_unsupported`): the CI-artifact
store belongs to the CI adapter's shard command, which this package does not add.

**Profile.** The explicit environment is a fixed list of variable names per platform, each read once
from the CLI's own environment (two spellings with different values refuse `environment_ambiguous`);
the tools are `node`, `python` and `playwright` as given. A project with
[test commands](test-commands.md) adds one tool per command and the variables its base names. Nothing else of the CLI's environment
reaches a step.

**Listings.** For a test step whose runner lists its cases, the CLI runs the adapter's listing
command through the supervisor with the profile's environment, saves its standard output at the
report path when the listing says so, and passes the reports to `inventory`. The report path is
checked first and again before the write: every existing entry on its way is a real folder inside
the checkout and the report itself a regular file, each at the spelling its name gives (no link, no
case or short-name alias). A step whose listing cannot run safely, has no tool in the profile, ends
without a confirmed end or with an exit code other than 0 is `failed` in the inventory, whatever the
adapter answers for a missing report, so the plan cannot be counted (`inventory_missing`); it is
never zero and never `not_listable`. The same holds for every listed step when an ignore file that no
commit holds, in the root or beside tracked files, was added, changed or taken away between the start of
the first and the end of the last listing: a runner loads the test files to list them, and such a file
could hide what one of them wrote. What `git status` shows is `dirty_tree` as before. Two listings of
which the second undoes the first are not noticed, nor is one that takes the ignore file out of a folder
of its own. The checkout then holds the commit, at most with an empty folder and with what an ignore file
that was there before the run hides, also when that came later, and the tests run on it.

**State.** Below the CLI's state folder: `verify/evidence` (the local evidence store),
`verify/journal/<store key>` (one journal folder per approval store: the repository's common Git
directory, the approval ref and the store's first commit. A green run of another repository is never read
as a basis, and neither is one of an earlier clone at the same place, whose plans the new clone does not
have. A clone that also fetches the approval ref of the old one has them and goes on with its runs and
their failures; all worktrees of a clone share theirs), `verify/results/<run pseudonym>/verify-result.json` (the result's canonical text,
the same bytes the store holds, for `temrax observe`), `verify/jobs` (the job directories of
the adapter and the listings, a folder for each verification). Steps run under the base's execution settings, in the slot state
folder `evidence.verify.stateDir` of the base's configuration version 4 when it names one, so verify
runs and the other holders of `execution.slots.stateDir` (the pinned-review starter, `temrax slot`)
never wait for each other; absent, verify shares `execution.slots.stateDir` and its load slots. No
option and no candidate file names the folder.

**One verification per checkout.** Any number of checkouts verify at the same time. In one checkout
only one verification works at a time, from before its first job until after its last
(`src/checkout-owner.ts`). This covers `plan`, `approve`, `confirm`, `run`, `recheck`, the aggregate
run and the queue run, and the gate for the checkout it judges in.

- **Its owner.** `verify/jobs/owners` holds one record for all checkouts, guarded like the slot state.
  A second verification of the same checkout is refused at once with `checkout_busy` and exit 3. An
  owner leaves the record itself or once the supervisor proves that its process ended, never by time.
- **The same checkout** is the same real path or the same folder on the disk, taken at the top of the
  work tree. So a link, another spelling, a folder below it, a moved checkout and a new one at the
  old place all count.
- **Its jobs.** The adapter and the listing run in `verify/jobs/<checkout>-<run>/adapter` and
  `listing`. A job without a confirmed end blocks every later verification of its checkout with
  `end_unconfirmed`, which names the folder (claim 9). It does not block another checkout. A job that
  still works after its verification ended blocks with `checkout_busy` until it has ended, unless
  its starter is proven gone (below).
- **Its steps.** A step runs in a load slot and its job lies there. Before it starts, the verification
  notes it as an empty folder `step-<acquisition>-<state folder>` beside its own jobs. So a test that
  outlives its Temrax holds the checkout, and nobody has to tidy up. The note goes
  when the slot has let the step go. Moving it away lets the checkout go. The slot keeps its own
  rules: a step without a confirmed end keeps its load slot, for every checkout.
- **A stopped command.** A command that is ended from outside (the time limit of an agent's client,
  a closed terminal) leaves its job running, and nobody can take its result any more. Each
  verification notes the process that started it, by number and birth time, in the file `starter`
  of its folder. The next verification of the same checkout ends such a job when the operating
  system proves that process ended: a step through its slot's cancellation, any other job through
  the supervisor's. It waits for the confirmed end, says one line on standard error and goes on.
  Without a confirmed end it refuses with `end_unconfirmed`. A job whose starter lives, cannot be
  judged or left no note is never ended: the refusal `checkout_busy` then names, for a step, since
  when its tests run, until when at the latest, and the `temrax slot cancel` line that ends them.
  A verification of another checkout ends nothing.
- **What stays.** A verification removes its folder when its last jobs have a confirmed end. It also
  removes the folders of ended verifications, whatever became of their checkouts. So only a folder
  that still blocks its checkout stays. The private report folder `verify/reports-<run>` of a
  verification that was ended hard goes in the same way. `temrax doctor` names it as `jobs.verify`. On Windows it only
  counts the folders, since looking into one there would end its job. The refusal names the folder on
  every system.
- **Before the folders were divided** all checkouts shared `verify/jobs/adapter` and
  `verify/jobs/listing`. A job there may belong to any checkout, so it blocks all of them: a running
  one with `checkout_busy`, one without a confirmed end with `end_unconfirmed`.
- **Not seen:** a verification by another user or with another home folder, such as one in Windows and
  one in WSL, and one by an older Temrax while it runs its steps, since that knows no owner.

**What a stopped run says.** The answer of `run` names the cause and the next step. `temrax deliver`
passes the same fields on, with the `stage` at which verification stopped:

- `reason` and, for a stop before the run, `detail`. When the adapter finds no tests to plan,
  `detail.runners` names each runner that cannot read the project and why. When admission refuses the
  start, `deliver` gives its reason, which `run` has under `admission.reason`.
- `failures`: for each red step of a Node or Python project the names of the first failed tests, at
  most 20, under `reasons` the start of each message, cleaned and limited like that of a test command,
  and in `details` the path of a copy of the report with the whole messages. A message or
  a name that holds a control character, a colour code too, is not shown; the report has it. A Playwright report is
  named without the names of its tests. A step without a test report, such as the type check, is named
  alone, and `hint` says to run its tool. A project with [test commands](test-commands.md) has the same
  in `commands`.
- `retried`: each step that failed on its first attempt and passed on the second (REQ-VERIFY-013), with
  the first failed tests by name, and in `details` the report of the first attempt. A test command has
  no `details`. The run is green, and one sentence on standard error says the same. A delivery that
  takes over an earlier green run starts no test and does not repeat what that run said.
- `hint`: one sentence with the cure, for the stops a new project meets first. These are a checkout
  without a change against the base (`no_change`), a test script Temrax cannot read, no test found, a
  tool that is not installed or that no lockfile names, tests that cannot be listed, no usable report, no result, a red
  test and a run whose time was up (`interrupted`). A stop before the run has it as `detail.hint`.
  For `dirty_tree`, and for `stale_plan` when a command left files behind, it names the first five
  entries that are neither committed nor ignored by a `.gitignore` in the project. An ignore list of
  the user's own and `.git/info/exclude` do not count, because they are not part of the commit. When
  all entries are files that an operating system writes by itself, such as `.DS_Store`, it gives the
  line for `.gitignore`. It also gives the line for a folder that hides itself with a `.gitignore` of
  its own, such as `.husky/_/`, and for `.claude/settings.local.json`, which Claude Code ignores for
  one person only. A folder without a file, such as one that a build tool left, is no entry down to
  23 levels; if a deeper empty folder is listed, the hint says that it can go. For a worktree of the
  repository inside the checkout the hint names no line: with one, a test tool could count the tests
  of that worktree as those of the commit.
  A file or folder in the checkout that cannot be read is named as well. A step beside it cannot pass,
  and a red one stays red.
  A call of Git that failed is `git_failed`, and the kept result says `interrupted`, since its format has
  no such reason. With a Git before 2.41 the hint names its version. Such a Git verifies every project
  whose checkout has the bytes of its commit. One with other line ends in the checkout needs `git
--attr-source`, which came with 2.41.
  All sentences are in `src/cures.ts` and `src/git-version.ts`.

When `dirty_tree` comes from tracked or staged changes (including staged additions and renames),
the hint keeps the `git status` guidance rather than listing untracked entries alone.

`temrax init` gives the same sentence for what it can see without starting anything. A hint decides
nothing. No verdict, reason or exit code depends on it. The paths lead into the private state of this
computer. A stored report can contain private data.

**Reuse (claim 3).** `run` asks for reuse with no grant: the installation has no protected grant
configuration, so every obligation runs fresh and the result names `tier_unqualified`. The mechanism
is shown with a demonstration grant only in the P4 evidence; no adapter has a real grant.

**Recheck and aggregate run (M4.21).** `recheck` puts `recheck` of `@temrax/verify` behind the
command without execution (no slot, no listing, no step; the adapter answers `layout` and `affected`
only); `aggregate` is `run` between `startAggregate` and `finishAggregate` of the base's marker
store, on the owner's assignment of exactly the window (`--assign-candidate` = `HEAD`, `--base` =
the marker's last green commit); `aggregate-status` and `aggregate-release` read the marker and
free a running one by its run. Options and outputs are in the CLI documentation.

**CI shard (M4.21).** `--ci-shard` is the shard job the CI adapter's workflow runs. It reads the
dispatch record, the shard index and the CI variables exactly and binds its `ci-shard-result` to
the record's repository, head, nonce, the run and the shard's steps; it executes nothing, because
no step can pass admission in a CI checkout without the approval, base and contract head, so every
obligation is reported `blocked` and a collection is never green. Running the steps in CI and the
dispatch from the command are later work.

## Doctor

`temrax doctor --verify-repository <path>` adds verify checks for that checkout's `HEAD` (or
`--verify-base <object ID>`): `verify.configuration` (version, whether the evidence section is
configured or the defaults, adapter, check kinds, effect level, store, the slot state folder verify
runs take), `verify.adapter` (the
installed adapter's `describe` answer through the supervisor: adapter, version, runners),
`verify.runners` (the adapter's `steps` qualification of every step of the whole suite, by runner;
blocked `steps_incomplete` when the test steps leave a member or an affected test uncovered),
`verify.reuse` (`not_run` `no_grant`: no grant exists). A check that could not run is `not_run`
with its cause (`launcher_unqualified`, `configuration_refused`); `passed` only from an answer read. The
adapter works in the checkout, so doctor owns it like a verification does. Beside a running one the two
adapter checks are `not_run` with `checkout_busy`. When an earlier job has no confirmed end,
`verify.adapter` is `blocked` with `end_unconfirmed`, and the operator steps name its folder.

## Telemetry

Adapter `verify-result` version 2 reads the verify result format version 1 (`schemaVersion` 1,
`kind` `verify-result`) with `parseVerifyResult`, the format's own exact reader, and keeps reading
`recorded-1`. A version 1 result gives one `verification_outcome`: the run pseudonym, the verdict
as status, `complete` = `plan.bound`, `gateValid` and the candidate, at the time the run ended, so
a predicate can place it before the merge. `temrax observe
--verify-results <folder>` reads every `verify-result.json` below each folder within its bound and
binds it to the delivery of its candidate, as router results are bound. The live reader takes only format
version 1: a file that is not exactly a result, a recorded-format file included, is a gap of the
source, never a verdict.
