# Plan a larger request

For a small, clear change, the order is the GitHub pull request or, on another Git server, the
commit. Neither `temrax verify run` nor `temrax deliver` requires a plan.

## The chain at a glance

```text
raw request
  -> temrax-spec          counts all numbered points, goals included, and gives each a place
  -> one owner yes        you confirm milestones and owner decisions
  -> temrax-define M1     maps promises and shared rules to checks, existing behavior or the remainder
  -> temrax-define M1.1   records observable acceptance in a pull request or empty commit
  -> temrax-ship M1.1     builds, proves each claim, ticks the package and delivers
  -> temrax-ship M1       ships the first open package or runs independent acceptance
```

Only `temrax-spec` asks you to confirm the plan. The agent records routine choices and rejected
alternatives and asks again only for `Owner decisions` in `AGENTS.md`.

Run `npx temrax init` once on your default branch to install `temrax-spec`, `temrax-define`, and
`temrax-ship` under `.claude/skills/` and `.agents/skills/`. Call them explicitly (`/temrax-spec` in
Claude Code and Antigravity; `$temrax-spec` in Codex CLI and IDE, `@` in the Codex app).

```sh
npx temrax init
```

## When there is no code yet

In a repository of documents alone, `npx temrax init` installs the commands and instructions
without `temrax.config.json`. You can plan. Both `temrax verify run` and `temrax deliver` stop
and name `temrax init`.

1. Make the first commit on the default branch and push it. Run `npx temrax init` there and commit
   its files.
2. Give `temrax-spec` your text. Confirm milestones and technology. Keep the plan branch and any
   GitHub pull request open until the project has a running test and a configuration.
3. Have the agent commit the smallest project with one running test to the default branch.
   Run `npx temrax init` there again and commit `temrax.config.json`.
4. Update the plan branch and run `npx temrax deliver` for the first delivery.

If you know the technology, start with that project and run `npx temrax init` once. With just
`package.json` and no test, even a plan stops at `adapter_refused`. A file named `requirements.txt`
signals a Python project.

## Where each file lives

| File                                      | Written by                     | Purpose and history rule                                                                                      |
| ----------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `docs/plan/SOURCE.md`, `SOURCE-2.md`, ... | `temrax-spec`                  | Pasted text, verbatim. Never overwrite it. Number later inputs and link files already in the repository.      |
| `docs/plan/PLAN.md`                       | `temrax-spec`                  | Outcome, contexts, milestones (`M1`..`Mn`), decisions, `Already there` and `Remainder`. No live status.       |
| `docs/plan/M<n>.md`                       | `temrax-define`, `temrax-ship` | One file per milestone. Each delivery ticks its own package `- [x] delivered: <provider>` in the same change. |
| `docs/plan/M<n>-ACCEPTANCE.md`            | `temrax-ship`                  | Independent results by requirement. Keep the original observations when recording a replay.                   |

- **Never renumber or reuse IDs.** Pull requests and commits point to `M1` or `M1.1`. A dropped
  milestone keeps its ID with `- Dropped: <reason>`. A dropped package keeps its ID with
  `- [x] dropped: <reason>`.
- **The default branch wins.** Trust it over a conflicting tick in `docs/plan/M<n>.md`.
- **Why `docs/plan/`?** On GitHub the tick belongs in the same pull request. With required reviews,
  changing rule folders (`.agents/`, `.claude/`) alongside product code stops at `mixed_change`.

## Example: the gear desk

From a fictional media-school request (excerpt):

```text
Gear desk: 400 students, ~900 pieces of gear, today on a paper book and a spreadsheet.
1. Staff keep a list of all gear (label, condition, note); the spreadsheet can be imported.
2. Students see what is free and reserve gear for a pick-up day, up to 14 days ahead.
3. Desk staff scan labels to hand out gear and take it back with a damage note.
7. Every piece must be traceable: who had it when.
Later maybe: charge for damage, and a phone app.
It must work on the desk's tablet. Sign-in is through the school account.
```

### 1. Milestones (`temrax-spec`)

Give `/temrax-spec` the text or path. It writes `docs/plan/PLAN.md` and commits with
`Criterion none: only the plan`. It opens the `PLAN` pull request on GitHub or pushes the branch
elsewhere. It reports how many numbered points have a place, waits for your yes before running the
project's documented install and build in a new worktree and calling `temrax deliver`, and after
landing tells you the next step in a fresh conversation is `/temrax-define M1`.

```markdown
# Plan: The gear desk lends and takes back equipment without the paper book

Source: [SOURCE.md](SOURCE.md) · Base: empty repository

## Contexts

- **Lending** (core): who has, or will have, which piece until when. Needs: Inventory.
- **Inventory**: which pieces exist (kind, labeled piece, condition). Needs: nothing.

## Milestones

### M1 Desk staff hand out and take back labeled gear

- For: desk staff
- Result: the paper book is gone; every loan and return is recorded on the tablet
- Check: staff scan a label, hand the piece to a student, take it back with a damage note and see
  who had it when
- Needs: nothing · Contexts: Inventory, Lending · Source: 1, 3, 7, last line · Packages: [M1.md](M1.md)

### M2 Students reserve gear for a pick-up day

- For: students
- Result: they see what is free and hold a kind for a day up to 14 days ahead
- Check: a student reserves a recorder for Friday; on Friday the desk hands out a piece for that
  reservation; a 15th day is refused
- Needs: M1 (loans decide what is free) · Contexts: Lending · Source: 2, 3 · Packages: [M2.md](M2.md)

M3 to M5 follow the same pattern.

## Decisions

- The desk comes before reservations. Rejected: start with what students see, because what is free
  is only known once loans are recorded. Owner: no.
- Reminders go by email. Rejected: text messages, because they add a paid service. Owner: yes,
  recommended: email.

## Remainder

- Charging for damage, phone app ("later maybe"). Not planned.
```

### 2. Packages and delivery (`temrax-define M1`, `temrax-define M1.1`, `temrax-ship M1.1`)

`/temrax-define M1` checks `PLAN.md` against the code. Each promise and shared rule needs a package
check that proves it, existing behavior or a reason in the remainder. A source reference alone
doesn't count. Here is part of `docs/plan/M1.md`.

```markdown
# M1 Desk staff hand out and take back labeled gear

Plan: [PLAN.md](PLAN.md) · Base: `4f2a91c`

- [ ] accepted

### M1.1 Staff see all gear from the spreadsheet

- [ ] delivered
- For: desk staff · Needs: nothing · Source: 1
- Result: the list shows every piece with label, condition, and note
- Check: importing the spreadsheet shows its pieces; a row without a label is refused and listed
  with its row number; importing twice adds nothing

### M1.3 Staff hand out a piece by its label

- [ ] delivered
- For: desk staff · Needs: M1.1, M1.2 · Source: 3
- Result: scanning a label and choosing a student records a loan with a due day
- Check: a piece on loan is refused and shows who has it; a free piece is handed out

## Order

First: M1.1 and M1.2 at the same time. Then M1.3. Then M1.4 and M1.5 at the same time.
```

On GitHub, [the package list](criteria.md#from-request-to-verified) can go on the first package's
branch. Land it separately if packages start together or an owner decision is open.
On other Git servers, push the list and land it with `temrax deliver`.

`/temrax-define M1.1` records the refusal and matching valid case and says which existing output,
interface or data changes for whom. On GitHub it opens a draft when possible. Elsewhere it writes
the acceptance in the message of the first empty commit and pushes the branch. It ends by telling
you the next step in a fresh conversation is `/temrax-ship M1.1`.

`/temrax-ship M1.1` measures each statement of `Check`, refusals included, in the running program.
To prove absence, send the input through first. Name changes for existing users in the pull request.
Tick `docs/plan/M1.md` and run `npx temrax deliver`.

## When a milestone is finished

“Verified” applies to a package. The same agent may have misunderstood the request in its
criterion, test and code. A separate acceptance checks the running program against the request.

Run `/temrax-ship M1` to ship the first open package. Once the last package lands, open a fresh
session with a provider that built none of the packages and run `/temrax-ship M1` there. If you
only have one provider, say so there in a fresh session, and the record says “same provider”. If the
builders are unknown, the agent asks you once.

The agent uses `git grep` to check the milestone headings, boxes and builders. On the first pass it
reads the request, later changes and startup instructions, lists each requirement and plays the
cases before opening the full milestone file or commit messages. A replay covers only failed and
unplayed cases in scope and what the repairs touched. It records the commit, provider, date, number
played, steps, expected and observed values and verdicts in `docs/plan/M1-ACCEPTANCE.md`. Each failed case becomes a new package in `docs/plan/M1.md` with that
case as its `Check`. The agent records deliberate exclusions. Dropping a requirement needs your
approval. An unplayed requirement stays open. When acceptance stops on a failure or a user-only
check, it ends with the next command. Land the plan changes with `Criterion none: only the plan`.

Once all packages have landed, run `/temrax-ship M1` in a fresh independent session. It finds the
record and replays only failed and unplayed cases and what the repairs touched. It adds the replay
below with its commit, provider and date, and leaves the earlier observations as they are. The
latest verdict of each case counts. Failed and unplayed cases block acceptance until they hold or
you explicitly drop them. When every required case holds, replace the open box
(or add it below the milestone title if an older plan has none) with
`- [x] accepted: <provider>, <commit>, <n> of <m> played`.

If other packages are still open, the bare command ships the first one. To check just a newly
delivered fix, include the scope in your request, for example:

```text
/temrax-ship M1
Replay M1.6 only. Do not build.
```

### Without the installed commands

Use this order to run the same check manually.

1. Open a fresh session with an agent of another provider, in an empty folder outside your
   repository.
2. Give it the original request and every later input that changed it, such as `SOURCE.md` and
   `SOURCE-2.md`, wherever you keep them. Give it the running program with enough test data to
   repeat a step. Do not give it the plan, the source code, or the reports and tests of the builder.
   If the start command of a command line program leads to the source code, give a built copy.
3. Copy this order and fill in the first two lines.

**This order can find faults. It does not prove that there are none.**

```text
Request: <file, and the files that changed it later>
Program: <address or start command with its folder, how to get help, test accounts with their roles>

You did not build this program. Find out if it does what the request asks. Use only the request and
the running program. Do not look for a plan, reports, tests or source code. Change only test data.

1. List every requirement of the request. If one has several conditions ("only", "at most", "the
   same"), list each condition.
2. Play each one as its user would, on the pages or with the commands that the user has. A call
   behind a page does not prove the page. Use other numbers, names and dates than the examples in
   the request. Work out the right result from the request before you look at the program.
3. Compare each value in two places, for example page and export, list and total, or chart and
   table. Start with everything in view. Then change every choice on the page or option of the
   command, one at a time, and compare all places again. Open exported files and count their rows.
4. Play the opposite case too: what must be refused, left out or not counted.
5. Two places that differ mean "does not hold", even if you can explain why. A total follows the
   same rule as its parts. Put everything you notice into the list, not into a remark beside it.

Answer with a list, one entry for each requirement or condition:
- what the request asks
- what you did, so that somebody else can repeat it
- what you expected and what you saw, in both places
- holds, does not hold or not proven

Not played means not proven. So does a guess, or something you only read. If the program has no way
to do it yet, write "not proven, not there". Put "does not hold" first and count all three results
at the end. Fix nothing.
```

Save the answer as a file outside the repository. Look in the session if it opened the plan, the tests
or the source code. Then work through the answer:

- **Does not hold:** repeat the steps. What you can repeat becomes a new package with a new ID in
  `docs/plan/M<n>.md`. Define and ship it like any other.
- **Not proven:** have it played, or find it in a later milestone or the remainder of `PLAN.md`.
- **The builder does not mark a finding as done.** `[x] delivered` in `M<n>.md` on the default branch
  only says that the package landed. A finding is done when a stranger plays it again and it holds.

## What not to put in a public repository

Keep secrets, tokens, private names and emails, quotes, internal prices and host paths out of
`docs/plan/`. Keep confidential sources private and commit only a sanitized plan.

In public repositories `temrax-spec` asks before saving pasted text. Without your yes the repository
gets only `PLAN.md` and the milestone files.
