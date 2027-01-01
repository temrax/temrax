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

| File                                      | Written by                     | Purpose and history rule                                                                                 |
| ----------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `docs/plan/SOURCE.md`, `SOURCE-2.md`, ... | `temrax-spec`                  | Pasted text, verbatim. Never overwrite it. Number later inputs and link files already in the repository. |
| `docs/plan/PLAN.md`                       | `temrax-spec`                  | Outcome, contexts, milestones (`M1`..`Mn`), decisions, `Already there` and `Remainder`. No live status.  |
| `docs/plan/M<n>.md`                       | `temrax-define`, `temrax-ship` | One file per milestone. Each delivery ticks its own package `- [x] delivered` in the same change.        |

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
elsewhere. It reports how many numbered points have a place and waits for your yes before `temrax deliver`.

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
the acceptance in the message of the first empty commit and pushes the branch.

`/temrax-ship M1.1` measures each statement of `Check`, refusals included, in the running program.
To prove absence, send the input through first. Name changes for existing users in the pull request.
Tick `docs/plan/M1.md` and run `npx temrax deliver`.

Temrax checks each package, not yet the finished milestone as a whole.

## What not to put in a public repository

Keep secrets, tokens, private names and emails, quotes, internal prices and host paths out of
`docs/plan/`. Keep confidential sources private and commit only a sanitized plan.

In public repositories `temrax-spec` asks before saving pasted text. Without your yes the repository
gets only `PLAN.md` and the milestone files.
