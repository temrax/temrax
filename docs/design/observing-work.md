# Measuring a worker turn

The observer reads a [work result](work-result.md) as author work (REQ-OBS-003,
REQ-OBS-005). A blocked turn can cost as much as a finished one. Neither supplies
a review verdict or evidence for the delivery predicate.

## Which delivery owns the turn

`observe` skips one leading UTF-8 byte order mark only for candidate lookup.
The digest, result readers and verification witnesses use the original bytes.
A marked result can therefore name a candidate while the reader reports
`source/invalid_record`. It supplies no measurements or approval.

Without `--router-results` the command reads the copies that `temrax review run`, `temrax qa` and
`temrax route` keep in the private state folder `router/results`. All projects of a user share that
folder, and two of them can hold the same commit. So each command writes `project.json` beside its
copy with two digests: `name`, the repository on GitHub that `origin` names, else the name the call
gives, and `folder`, the common Git folder of the clone. `observe` reads a copy when one of the two is
its own, and nothing else of that folder, also when a call names it. The binding comes after that:
this repository must know the commit, and for `temrax qa` it must hold the stored QA record.
Another named folder replaces it. The reader is selected by the exact version of `result.json`.
Version 1 keeps its reader and probe accounting. Version 2 goes to a separate
`router-work-result` adapter and must pass `parseWorkResult`. A malformed record
gives `source/invalid_record`, an unsupported version `source/unknown_format_version`.
The version 1 adapter alone still reports version 2 as unknown.

The command resolves `binding.head` through the same Git history and decision records
as a reviewed commit. An earlier turn can be an ancestor of the delivered head.
The unique delivery must agree with `binding.delivery`. Without that agreement the
observer records `attribution/missing_source` and assigns no cost. An unresolved
head can be collected again after landing. Once bound, the job's measurements
replace its provisional gap in the report. Branch names are never evidence.

## A landing without a decision

`temrax deliver` stores a decision that names the head of the branch. A merge by hand on GitHub stores none:

- **"Create a merge commit":** the merge commit holds the branch, so its commits lead to the change. Its preset
  title names the pull request.
- **"Squash and merge":** the title ends with the number. When the main line did not move before, the landed tree
  is the one of the branch. When it did, the observer looks for the branch as described below.
- **"Rebase and merge":** nothing on the main line names the pull request, so the change is unknown.

For a squash the observer takes the marked commits that lead nowhere yet, and the branches that hold them. It
asks Git alone, writes nothing and fetches nothing. Two things prove a branch:

1. The head of the pull request itself, fetched as `refs/pull/<number>/head`, or named by GitHub when the
   call asks GitHub for that pull request anyway.
2. The same change by the same author. The branch, squashed onto the main line of then, gives the landed
   content of every file. Where both sides changed a file, Git merges it and prints the result. The landing
   names the author of the branch: with the same address, in a line for co-authors, or with the address that an
   earlier landing used for this author, one whose tree shows its branch.

The commits of that branch then belong to the change, also when the branch is deleted, as long as Git still
holds them. A commit below a merge of the main line, or below another landing, belongs to it only when the
landing brought every file that the commit changed. These stay unknown:

- two marked branches for one landing, unless one session made both, as after a rebase;
- one branch for two landings, for example after a revert;
- a landing whose content somebody edited, and one that changed no content;
- everything that could not be compared, because a content is missing or there was too much of it.

A record of the queue or a stored decision that names the head counts alone. Two people cannot be told apart
when they share an address: when one of two equal branches is gone with its commits, the other one counts.

Fetching the head of a pull request settles two branches for one landing and an edited landing. For the pull
requests 12 and 15:

```sh
git fetch origin refs/pull/12/head:refs/pull/12/head refs/pull/15/head:refs/pull/15/head
```

## What the journal retains

The run and span identifier is SHA-256 of `work-job`, a newline and the job ID.
Measurement IDs use this digest, the adapter, kind and position. A copy of the
file or a later collection therefore adds nothing. Two jobs in one conversation
remain distinct even when the head stays put. Only a session pseudonym leaves
the adapter. For a rollout this is the same thread pseudonym the client source uses.

An older journal can hold a `router-result` version gap for a version 2 file.
The collector reconstructs that gap's ID from the SHA-256 of the original file
bytes. On an exact match it uses the old ID as the record identity for the work
reader's binding or cost gap. This links the more specific disclosure to the
earlier one in the append-only journal. On replay the report retires only the
linked version gap, even after the file is gone. Each spelling of a file can
resolve its own old gap. The report counts each disclosure once per job.

Every other record follows the same rule. An older Temrax leaves a version gap for a record whose
format it does not know. Once a collection reads that record completely, the collector appends a
note. The note repeats the gap and uses the gap's ID as its record identity, which the SHA-256 of
the record's bytes determines. The report then retires the gap and its note, even after the record
is gone. Other bytes, a record that is still refused and a newer record of the same kind retire
nothing. A session file grows, so its reader names the gap of each message that an older reader
refused and it can read. An older Temrax that reads such a journal counts the note as a second gap.

The single attempt supplies [version 2 events](observation-contracts.md#observer-event-version-2)
with role `author`. Keep the input and output totals, model, effort and subscription
billing. Per-response context and token subdivisions remain unknown. Keep the
recorded API equivalent and catalog together. The amount paid is unknown. Missing
usage and prices have their own gaps. A channel accepted by the work schema needs
no entry in the review channel table, and a model needs no price to retain its
tokens. A channel outside the closed work schema invalidates the record.

## Job time and overlapping sources

Neither the version 2 result nor the version 2 router job record contains a clock
reading. The CLI takes turn times only from the two empty markers that work
status uses in the private state directory. The modification times of
`work/v1/jobs/<job>/started` and `ended` give the two `time_span` edges of phase
`turn`. Only a job UUID can select a directory. An unknown layout version or
missing, linked, nonempty or reversed markers yield `time/missing_time`. The
observer keeps the delivery binding, measured usage and cost in every case.

The job and the rollout share a session pseudonym. When the bound jobs of that
conversation name a single delivery, its responses belong to that delivery
even outside a job window or when the attempt has no price or usage. If jobs
name different deliveries, a response still needs its own binding or a window.

Only a priced attempt can cover a response's value. Inside
a closed job window that job's priced attempt covers the response. If the
attempt is unpriced or missing, the response keeps its own value. Outside all
job windows of the conversation, a priced, bound attempt without a window
covers the remaining responses. With no such attempt, each response still
counts on its own. This rule assigns no guessed time or branch. The journal
retains both sources so replay works in either arrival order.
