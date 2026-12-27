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

`temrax deliver` stores a decision that names the head of the branch before it lands the change. When somebody
merges on GitHub by hand, the landing itself may have no decision. Then the observer takes only what names the
branch exactly:

- **"Squash and merge":** the title ends with the number of the pull request. Its head is known from a decision
  of the gate about this pull request, or when somebody fetched `refs/pull/<number>/head`. Without either, the
  landed files have to be those of a marked commit. That is so when the main line did not move before.
- **"Create a merge commit":** the commit holds the branch as its second parent. Its preset title names the pull
  request, and so does a decision about that very head. A project with a name pattern of its own reads the name
  from the title as always.
- **"Rebase and merge":** nothing on the main line names the pull request. Only when the gate had let it through
  and the main line did not move since, the new commits have the files and the words of the decided ones, one by
  one. Otherwise the change is unknown, also when the branch had got another commit after the decision.

Work on a commit that reached the main line without the name of a pull request belongs to no change. It is not counted
for the next one of the same session. The page of `temrax ui` then says that a change merged on GitHub can be missing,
and names the command of the GitHub CLI that lists the merged ones.

Equal files prove a branch only while nothing names it or the head that landed: somebody else can have made the same
change. A session whose commit has the files of a landing with another head gets nothing from it. The change then
says that a part of its work may be missing, because the commit can also be an earlier form of the one that landed.

A commit belongs to the first landing whose head holds it. A record can name an older head of the pull request.
Git shows that: a squash of the head that landed gives the files of the landing. The observer lets Git work this out in a
temporary folder and remembers the answer beside the journal, so it asks once for each head and landing. In a shallow
clone the answer can be another one, so it is not remembered there. When the two
differ, the commits after the known head stay unknown. The work up to it counts, because the head belonged to the pull
request. The change then says that its record is not complete. A commit that was changed or rebased keeps its author and the time it was written. When another
form of it landed, the work counts for that change only where the folder of the session shows the way, or it stays
unknown with the same sign. A sign goes away when a later collection can tell, for example after somebody
fetched the heads. For the pull requests 12 and 15:

```sh
git fetch origin "refs/pull/12/head*:refs/pull/12/head*" "refs/pull/15/head*:refs/pull/15/head*"
```

The page of `temrax ui` shows this command with the missing numbers, at most twenty. With the pattern a number that
is no pull request does no harm. The observer itself fetches none of them, and to tell the heads apart it writes no reference and
no object into the clone. While it works out a squash, Git can set the time of existing object files to now, so a backup that goes by time
can copy them again. When Git cannot read these references, the report counts it as refused by `git-merge`.

The time of a landing is that of its commit. Where the main line holds the pull request's own commit, it is the time of
the decision. When its branch had merged the main line before, the first parents of the main line lead along that
branch from then on. The base of the decision still names what the main line was, so the earlier landings stay.

## A refused delivery

A change whose delivery was refused has not landed. A later delivery can still land it, and then its windows are other
ones. So each collection works out anew what belongs to such a change, by the marks of its sessions, and the journal
holds nothing of it. The report and the page show it until the change lands. A decision of the gate names its pull
request. A test run does not: the collection that `temrax deliver` starts knows the number and stands in the checkout that was
delivered. It keeps both beside the journal, in `attempts.json`, and asks no service for them.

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
