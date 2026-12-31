# Plan a larger request

A small, clear change needs no plan: on GitHub the pull request is the order, and on a Git server
without pull requests the commit is. A missing plan never blocks `temrax verify run` or
`temrax deliver`.

## The chain at a glance

```text
raw request
  -> temrax-spec          writes docs/plan/SOURCE.md and docs/plan/PLAN.md
  -> one owner yes        you confirm the milestones and any owner decisions
  -> temrax-define M1     writes docs/plan/M1.md against the current code
  -> temrax-define M1.1   opens the draft pull request with observable acceptance
  -> temrax-ship M1.1     builds, verifies, ticks delivered, and delivers the change
```

Only `temrax-spec` asks you to confirm the plan; routine splits and technical choices are recorded
with the rejected alternative, and you are asked again only for `Owner decisions` in `AGENTS.md`.

Run `npx temrax init` once on your default branch to install `temrax-spec`, `temrax-define`, and
`temrax-ship` under `.claude/skills/` and `.agents/skills/`. Call them explicitly (`/temrax-spec` in
Claude Code and Antigravity; `$temrax-spec` in Codex CLI and IDE, `@` in the Codex app).

```sh
npx temrax init
```

## When there is no code yet

`npx temrax init` also runs in a repository that holds only documents, such as your requirements, a
README and a licence. It installs the three commands and the instructions, but no
`temrax.config.json`. You can plan at once. Nothing can be delivered yet, because no test can prove
a change: `temrax verify run` and `temrax deliver` stop and name `temrax init`.

1. Make the first commit on the default branch and push it. Run `npx temrax init` there and commit
   its files.
2. Call `temrax-spec` with your text. Confirm the milestones and the technology. The plan's pull
   request stays open.
3. Have the agent commit the smallest project in that technology with one running test to the
   default branch. Run `npx temrax init` there again. It adds `temrax.config.json`; commit that too.
4. Bring the plan's branch up to date and run `npx temrax deliver` for it. The plan is the first
   delivery. From here on the chain above applies.

If the technology is settled already, begin with that small project and run `npx temrax init` once.
A project file such as `package.json` without a test is not enough: a pull request with only the plan
then stops with `adapter_refused` until one test runs. Do not name your text `requirements.txt`.
Temrax reads that name as a Python project.

## Where each file lives

| File                                      | Written by                     | Purpose and history rule                                                                                                                    |
| ----------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/plan/SOURCE.md`, `SOURCE-2.md`, ... | `temrax-spec`                  | Pasted raw requirements, verbatim. Never overwritten; later input gets the next number. Files already in the repository are linked instead. |
| `docs/plan/PLAN.md`                       | `temrax-spec`                  | Outcome, contexts, milestones (`M1`..`Mn`), decisions, `Already there`, and `Remainder`. Holds no live status.                              |
| `docs/plan/M<n>.md`                       | `temrax-define`, `temrax-ship` | One file per milestone so parallel work avoids conflicts. Each delivery ticks `- [x] delivered` on its own line in the same pull request.   |

- **Never renumber or reuse IDs.** Pull requests and commits point to `M1` or `M1.1`. A dropped
  milestone keeps its ID with `- Dropped: <reason>`. A dropped package keeps its ID with
  `- [x] dropped: <reason>`.
- **The default branch wins.** If a tick in `docs/plan/M<n>.md` and the default branch disagree
  about what has landed or how the product behaves, the default branch is right.
- **Why `docs/plan/`:** when required reviews are turned on, rule folders (`.agents/`, `.claude/`)
  cannot change alongside reviewed product code (`mixed_change`). Keeping the plan in `docs/plan/`
  lets every delivery tick its own package in the same pull request.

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

Pass the request text or file path to `/temrax-spec`. The agent saves pasted input verbatim in
`docs/plan/SOURCE.md`, writes `docs/plan/PLAN.md`, opens the `PLAN` pull request, and stops for your
yes. Its commit message says `Criterion none: only the plan`, because a plan has no result that a
test could report:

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

`/temrax-define M1` reads `PLAN.md` and the current code and writes `docs/plan/M1.md` (excerpt):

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

`/temrax-define M1.1` opens the draft pull request with observable acceptance (the refusal and its
valid counterpart). The package list may be committed on that branch first:
[a plan is no begun work](criteria.md#from-request-to-verified). `/temrax-ship M1.1` builds and
verifies the package, ticks `- [x] delivered` in `docs/plan/M1.md` in the same pull request, and runs
`npx temrax deliver`.

## What not to put in a public repository

Never commit secrets, tokens, private customer or staff names, private emails, quotes, internal
pricing or host paths into `docs/plan/`.

In a public repository, `temrax-spec` asks before saving pasted input. Without your yes, it writes
only `PLAN.md` and `M<n>.md` and leaves the raw text out of the repository. Keep confidential source
documents in a private location and commit only the sanitized plan.
