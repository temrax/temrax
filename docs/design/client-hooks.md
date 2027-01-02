# Client hook observations

A hook marks an instant on the host. The writer captures that instant before reading standard
input. The collector can run later, including after a merge establishes which delivery used a
worktree. These two operations share a local directory and have independent lifetimes.

## Writing a marker

`temrax observe hook --client claude-code` uses the operational stream of the default namespace.
The host must name an existing absolute directory in `TEMRAX_OBS_OBSERVATION_ROOT`. The writer
rejects links, including linked parents, before opening stdin. It does no project discovery.
Missing configuration, an unsupported client (including the reserved `codex` and `antigravity`),
bad input and storage errors all give a silent exit 0. The writer takes one UTF-8 object up to
1 MiB. Its input deadline includes loading the hook modules and leaves time for validation
and publication by rename in `hooks/` within the two-second budget. The command never
acquires the collection lock.

The repository's [Claude Code settings](../../.claude/settings.json) register the writer for
the six events below so the observer can time sessions, turns and subagents. All six hooks
run in the background to keep the client responsive. The bootstrap hook remains first on
`SessionStart`. The writer has a one-second timeout on `SessionEnd` because all hooks for
that event share about 1.5 seconds.

The projection reads the hook name, session and, when available, turn, child agent, working
folder and client version. The rest of the input is discarded in memory. Only SessionStart,
SessionEnd, UserPromptSubmit, Stop, SubagentStart and SubagentStop mark edges. Child edges
need an agent. No string from message content, tool arguments, tool results or paths goes to
disk. Session hashes agree with transcript hashes. The other identifiers have separate SHA-256
domains. The writer resolves the live working folder and the collector resolves only roots
listed by Git. Both apply platform case and separator rules to the real path before hashing,
so a Windows short name and its long spelling agree. An unavailable folder gives a null
worktree. Windows shares, device paths and names without an absolute drive are left unresolved.
The collector never looks up a folder from a stored marker or transcript.

## Marks of the commands

A hook marks a client's time. A session mark says for which commit a session worked, and needs no
hook of a client. `temrax verify run`, `review run`, `qa` and `deliver` leave one before they start, and
the Git hook `post-commit` of this repository leaves one for each commit. The client names its session
in the environment of its commands: `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID` or
`ANTIGRAVITY_CONVERSATION_ID`. A client started by another one inherits that name, so two names leave
no mark. An empty or malformed name leaves none either.

A mark is one file in `<home>/.temrax/state/session-marks`. The one of a commit has exactly
`schemaVersion` 1, `kind` (`session-mark`), `client`, `session`, `worktree`, `head` and `at`. The session
and the worktree are the digests a hook record holds. No path, name or text is kept. All projects of a
host share the folder, because a session can serve several. A command waits until Git has named the
commit and the project, twenty seconds at most, and runs the same without a mark.

The collector reads the marks of each session in time:

- The work before a mark went into the change of its commit. That is the change whose landing holds
  the commit or was decided for it, or has its tree while nothing names the branch that landed. A commit below such a head, and one that the same
  worktree replaced by it, count as well. Which heads are known without a decision stands in
  [a landing without a decision](observing-work.md#a-landing-without-a-decision).
- A commit below several landed heads counts for the landing that brought it first. A branch can also
  stand on another one that somebody merged by hand, so that nobody here knows its head. When such a
  landing came in between, shares a file with the commit and leaves none of its files to the upper landing alone,
  the commit stays without a change. The upper
  change then counts as partly measured, with the gap `attribution/missing_source`, until a record names the
  lower head.
- The work before a session's first mark counts from the state of main that the branch of its commit was
  built on, because the branch cannot be older. After a rebase it counts from the last landing before the
  first commit of the branch was written. What the session did before belongs to no change. The report
  keeps it under `unattributed`, and the page of `temrax ui` names the amount.
- A session counts from its beginning when nothing else is known of it: it stayed in the folder of its
  first mark, and no commit was made there before the branch began. So does one that names a pull request,
  because planning comes before the branch.
- After the last mark before a landing, the change keeps the session until it has landed.
- A mark for a change that has not landed divides, too. The work before it waits for that landing.
- Many a session says its role before its first commit. A mark divides only at work of the session itself.
  A commit of main is such work when the folder of the mark made it while the session was at work. The work before that mark
  belongs to no change. The number in the words of the commit is no proof, since it can be that of an issue. On any other commit of
  main the session only began, and what it read before goes on to its next change. So does what it read on the
  branch below its own, when it then commits on top of that one in the same folder. When main had taken the lower
  branch by then, the lower change keeps that part and says that it is not certain. A second mark on the same commit of
  its own divides nothing again.
- **A borrowed start.** A session can mark a commit off the first parents of main that its folder did not make, such as a
  fetched head, the branch of a colleague or the branch below its own, or one whose change had landed by then. Nobody can say for which
  change it reads there. So that change and every one the session reaches afterwards, in any folder, says that its record is not
  complete, whatever lands later. A fresh worktree at the tip of main is the ordinary start and gives no such sign.
  This is no fault. Whoever begins each branch on main and ends the work in its folder with the landing does not see the sign for
  this reason. With stacked branches, or when a session takes over the branch of somebody else, it is common.
- When main moved while the session was reading, the rule for the first mark holds, and the change says that a part of its work may be
  missing. The change says so, too, when the commit that the session began on carries the name of the same person and was
  made since the session began: it can be its own work from another folder.
- A session that names a pull request after its landing did not work for the next one. That work belongs to
  no change either.
- A session can name a pull request by mistake. Its number says nothing when three things hold: the first
  commit of that change was written later, the session then names another number on the same commit, and the
  change of that number holds the commit. A branch can be written anew. An early number on its own still
  counts, but the cost page marks the attribution as uncertain unless the change holds the marked commit.

**The role.** A command cannot know what a session is at work as, so the session says it:
`temrax observe session --role architect`. Any role name of the project counts, whether or not the
configuration knows it. The name holds until the session gives another one. Work without a named role
counts as the author's (`author`), so `implementer` is always the session's own word. `temrax-spec` and
`temrax-define` name the architect, `temrax-ship` the implementer.

**The project.** A repository and its fork can hold the same commit on one computer. So the mark of a
command has `schemaVersion` 2 with three more members: `project`, the digests that `project.json` keeps
beside a result ([observing work](observing-work.md)), `role` and `pullRequest`. `schemaVersion` 3 adds `made`: whether
the reflog of the folder shows that the commit was made there. An agent removes its worktree after the landing, so the
mark notes it at once. For an older mark the collector asks the folder, while it is there. Each of these members can be
null. A mark of another project counts nothing here and only ends what the session did before it, also for a
session that began here and left no other mark. A mark without a project, such as the one of a commit, counts where its commit or its worktree is known.

**A session that steers several changes** commits little, so it names the pull request instead:
`--pull-request 21`. The work before that mark counts for this change, and nothing after it does until
the next mark. This is an estimate, because such a session often works on several changes at once.
`temrax-spec` and `temrax-define` name theirs before they stop, because planning may start none of the
commands that leave a mark by themselves.

**A worker that `temrax route` starts** leaves no such mark, because the result of its job counts the session
already. The variable `ROUTED_BY_TEMRAX` tells its commands so. The result does not hold the configured
role, so `temrax route` leaves a mark of the job: `kind` `job-mark`, `job` as its events name it, and `role`.

**The collection.** `temrax deliver` starts one after each decision, also after red tests or a decision
that blocks, and none after a refusal. The configuration of the base decides whether it does.

It runs no program that the project names. Temrax reads the project's `temrax.config.json` from the main line.
`temrax deliver` refuses a checkout whose `.git/config` can name a program, and a refusal starts no collection.
The tests of the project run after that check and could write the file. So the run reads it again before it
fetches. With such a setting it fetches nothing, and neither when the remote-tracking branch is a symbolic ref
that stands for another one. The tests have the user's rights, so this is no wall against what a test does
itself.

The environment of the run is made and not inherited, so a setting meant for another program does not reach
it. That is no wall against the user's own shell, since `temrax deliver` itself takes its environment from
there. Home, temporary folder, search path, keyring and the folder of the GitHub CLI come from the user's
account and the operating system, on Windows from `C:\Windows`. Only two kinds of variables are taken over: the
tokens of the GitHub CLI and the proxies. The Git and the GitHub CLI of the delivery serve the run. Both come
from their usual installation places. The run does not start when the home of the delivery is not the one of
the account, or when Windows stands elsewhere.

So a moved folder of the GitHub CLI, certificates that a variable names and the folders that the host names for
the observer do not count here. Nothing is lost by that: after a `git fetch` the next `temrax observe` or
`temrax ui` catches up, since it runs with the whole environment of the user.

Its fetch reads GitHub over HTTPS, also when the origin has an SSH address. It asks under a name of its own,
so no section for a remote in `.git/config` leads it elsewhere, and the GitHub CLI answers with
the sign-in it holds. It starts no hook, no SSH and no configured credential helper, leaves the user's global
Git configuration aside and moves only `refs/remotes/origin/<main>`. It gets 35 seconds and is ended with
every program it started. All questions to GitHub together get 15 seconds. The collection then goes on with
what is there.

These windows replace every other placement of the session from the first mark on. The journal says from when
(a work window without a delivery), so no later reading takes the session for the architect of another
change either. The landings that the session served before keep theirs. Git needs neither the worktree nor
its reflog, except for a commit that was amended. A session is read by its mark also when its file lies with another project.
The threads that a Codex session starts have names and files of their own and are placed as before.

## Times from the client's own files

Without a hook the same two times come from the session files. A Claude Code turn runs from its
prompt to the first answer that ends one (`stop_reason` `end_turn` or `stop_sequence`). A further
prompt sent into a running turn belongs to it. The wait for the user lasts from there to the next
prompt that somebody typed. A turn that the client started itself, for a finished task or another
session, was not awaited. A turn that was broken off has no end and no length. The text of a prompt
is never looked at, and a prompt line with an unknown member is a counted gap (`time/invalid_record`).
Codex records the start and the end of each turn. There the wait lasts to the next start.

A hook sees more, so from the first turn it marked in a session only hooks count. The file times what
lies before. Nothing is counted twice. Antigravity names neither, so its working time stays unknown.

A change starts with the first answer or prompt recorded for it. What the user did before is no wait
for that change. Tests that start after the landing do not count for it.

## Two boundaries

The [event schema](../../packages/schema/observer-event-v3.schema.json) also defines the
intermediate hook record in `$defs/hookRecordV2`. Its nine required members are
`schemaVersion`, `client`, `event`, `at`, `session`, `turn`, `agent`, `worktree` and
`clientVersion`. Missing optional facts are explicit nulls. A record fits in 4 KiB. The old
five-member format keeps its reader, span names and event identities. A malformed stored
record or a foreign format produces a source gap.

Event version 3 is confined to hook time edges. It requires the nullable worktree digest in
the closed context. It keeps the source attributes, clock checks, privacy rules and journal
chain of [version 2](observation-contracts.md#observer-event-version-2). Earlier writers keep
their formats. The envelope and the event inside it must agree on their version. A reader
through version 2 leaves version 3 pending. Replaying a marker without a client version or
with a different one gives the same ID. The collector compares only shared facts across
versions and retains the first reading. Two version 3 readings must also agree on worktree.

## Assigning time and usage

The collector uses both durable and newly accepted markers. It compares each worktree digest
with the digests of roots Git enumerated for the project. A unique exact match is required.
Repeated observations of the same root continue a visit. A switch ends it and a return opens
a new visit with a distinct start. An unknown or conflicting place breaks continuity. Session
end closes the visit. A file's starting folder alone cannot override later hook evidence.

The writer timestamps a marker before reading its input, so publication can occur out of
order. Within one visit the first published position fixes the opening. A batch retains
both time edges. If a new marker predates a journaled marker for the same session and
worktree, the collector records a single `late-marker` gap (`time/missing_time`) keyed by
its event digest. This preserves both the preceding file window and the hook window.

Intersect each visit with the intervals during which the Git history proves a single
delivery. Use half-open intervals so usage at a switch belongs only to the arriving side.
Keep usage without evidence in the totals. An open interval supplies no invented duration.
The delivery binding and the measurements remain readable after removal of the source file.

Count closed turns as work. Between a stop and the next prompt, leave any overlap with
unfinished review, CI or slot activity unknown. Assign the remaining time to closed review,
CI and slot spans in that order, counting each instant once. The uncovered part is waiting
for input (`owner`). Only evidence for the same delivery applies.
Keep the full job durations by phase even when they overlap a wait.
