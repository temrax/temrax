# Design note: the merge path, `temrax gate` and `temrax gate accept`

Scope: REQ-GATE-001 (the merge path), -004 and -005 (the acceptance), -007 (no bypass, the three
recovery cases of [record 0016](../architecture/adr/0016-self-hosting-and-stages.md), decision 8),
-009 (single-user mode), -017 (serialized merge) and REQ-CORE-005 for `gate`. The gate's judgement,
its decision record and the acceptance writer are in [the gate note](gate.md); this note is the
command that composes them with the local VCS adapter. The CLI phase is `RG`; `render` stays a
command of a later phase.

The CLI composes: `@temrax/gate` adds one export, `snapshotRefs` (the record and contract refs a
decision is judged from), and no domain package declares `vcs-local`. The merge step
(`packages/cli/src/gate-merge.ts`) is the only place of the CLI that calls `Vcs.merge`.

## `temrax gate`

```text
temrax gate --repository <bare repository> --repository-name <owner/name> --pull-request <n>
            --contract <file> --green <digest> [--checkout <worktree>] [--git <file>]
```

- `--repository`: the bare repository of the local VCS adapter. It holds the pull requests, the
  objects and every store.
- `--contract`: the contract head file, as `temrax verify` takes it, read exactly. Its record digest
  is the delivery's contract.
- `--green` supplies the digest of the delivery's green record. Only a single-user GitHub
  gate may omit it. For a ready pull request it runs the full selection in the merge worktree,
  then rechecks the clean checkout and the green record. A red step, a missing result or an
  observing verification stops before enqueue.
- `--checkout` is required for the local single-user path and the emulated queue. It names
  a clean worktree of that repository at the merge commit. The
  recheck's stack adapter answers for its files, and the journal of verify runs is kept per common
  Git directory, which the worktree shares.

The base configuration selects the operation mode. The request and the
[target capabilities](vcs-contracts.md#target-capabilities) come from `Vcs.readTarget`.
On GitHub a single user without a queue can use a [conditional fast-forward](vcs-github.md#single-user-fast-forward)
after the same verification, review and decision checks. Where the rules of the branch do not allow it,
the decision is stored and reported in the same way and the landing is
[handed over](vcs-github.md#the-hand-over): outcome `verified`. The plain command still requires
the head to include the base. Only `deliver` may proceed on a disjoint, test-neutral base
advance with the verified GitHub merge commit. In team mode a queue takes precedence. Without a queue the command requires the serialized
path below, otherwise it exits 1 with `blocked` and `queue_required` before judgement.

### Local single-user path and emulated queue

1. A refusal reading the request exits 3. These paths use a fast-forward, so the merge commit
   is the head and its tree is what lands. A head that does
   not descend from the base exits 1 with `merge_refused` and `non_fast_forward`; nothing is judged.
2. The checkout must share the repository's common Git directory, sit at the head and be clean;
   otherwise the command exits 3 with `checkout_unusable`. The base configuration is read there as
   every recheck reads it: the repository's own Git configuration first, the base resolved exactly,
   a local evidence store and an installed adapter. A stop exits 3 with its code. No per-run layer
   and nothing of the candidate is read.
3. The tips of `snapshotRefs` are read (T0). Then `judgeGate` runs with the local evidence store, the
   journal folder, the installed adapter bound to the merge tree and the router's view of a pair
   (`readJobView` and the released paths; a view that cannot be built makes that record's validity
   unknown). A tips read that fails does not stop the run: it counts as tips that moved, so it never
   lets a merge through.
4. An open decision is a decision `merge` of a required gate. When an open decision is not
   `current`, or is open while T0 could not be read, it is judged again before anything is
   published. A decision that is not open is never judged again.
5. Otherwise the decision's report (`renderGateReport`) is published through `Vcs.report`, in every
   mode. If the adapter refuses the report, the command exits 2 with `report_failed` and nothing
   merges. A decision that is not open ends the run here: `block` exits 1, an observing decision
   exits 0.
6. For an open decision the tips are read again right before the merge. When they differ from T0,
   or cannot be read, the decision is judged again; its report stays published. When they equal T0,
   the command calls `Vcs.merge` with the base, head and tree of the decision record.
7. A run judges at most three times. When the third judgement would be judged again under step 4
   or 6, the command exits 2 with `not_current`; that line carries the last decision and no report
   status. Any other answer of the third judgement ends the run as in steps 5 and 6.

### Team mode without a queue

The [target lock](vcs-contracts.md#serialized-merge-without-a-queue) covers one attempt.
The local command checks out the candidate in a temporary worktree and removes it after
judgement. An optional `--checkout` must share the repository and is used only for base checks.
The candidate has the base and head as parents unless they coincide, when it is the head.
The green record must name its exact tree and pass the usual recheck on that commit.

Steps 3 to 6 run under the lock. Only the current acquisition can publish the decision's
binding, through `locked.publish`. A moved request, base or record tip, or a lost lock, voids
the attempt. Each retry reads the request again, acquires a fresh lock and judges again.
All causes share the limit of three attempts. A held lock stops the run with `lock_held`.

Each attempt includes the approval ref in the tip checks. On a base move the gate requires
a confirmation for the current head and contract. It uses the [queue's selection rules](verify-contracts.md)
on the locked checkout and compares the resulting obligations with the green run's steps.
The green run binds its own environment profile. Even a fresh green run leaves the gate to
check the changes from the confirmed base for test impact. An affected or unknown change
requires a new confirmation. A stale selection stops the attempt without trying an older
confirmation. An ordinary team approval alone still suffices on its original base and tree
when the head has no confirmation and the base has not moved during the command.

### Exit codes and output

| Exit | When                                                                                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | merged or enqueued; verified, with the landing left to GitHub; an observing gate decided (`would-merge` or `would-block`: observing never blocks and never merges) |
| 1    | the decision is `block`, or the adapter refused the merge on the request or its target (`stale_base`, `non_fast_forward`, `wrong_state`); nothing merged           |
| 2    | the composition refused (its code and detail; nothing written), `not_current`, `report_failed`, any other adapter refusal                                          |
| 3    | the command line or an input was refused before any judgement                                                                                                      |
| 4    | an unexpected failure                                                                                                                                              |

The output is one JSON line: `outcome` (`merged`, `enqueued`, `verified`, `observed`, `blocked`,
`merge_refused`, `refused`, `not_current`, `report_failed`), the pull request, base, head and merge
tree, the contract's package and digest, the green digest, the decision (kind, effect level, digest,
`repeated`, `current`, reasons, disclosures, required set), the report's status, the merge answer
and the number of judgements. With `verified` it begins with `hint` and `next`: what is left to do. A second run is safe: the same inputs give the same decision digest
(`repeated`) and the same report. The single-user adapter answers `merged` again for a merged
binding. The serialized path requires a ready request on every acquisition.

**With a queue or in single-user mode** (row M7.7a) the command reads the queue gate's stage at the base
before it judges ([the gate note](gate.md), "The preliminary judgement"). Under `required` it exits 3
with `queue_gate_selected`, which names `temrax gate --preliminary`: it judges nothing, publishes no
report and merges or enqueues nothing, since only the queue run's decision lets a delivery land. A
stage other than `observing` or `required` exits 3 with `queue_gate_stage_refused`. Under
`observing`, or without a `queue-gate` record, nothing changes.

## `temrax gate --preliminary`

```text
temrax gate --preliminary --repository <repository> --repository-name <owner/name>
            --pull-request <n> --contract <file> [--vcs github --gh <file>] [--git <file>]
```

The preliminary judgement of a pull request, read only. It takes the options of the launcher's gate
call without `--green` and `--checkout`: without a green record nothing is rechecked, so no
worktree is needed, and `--green` or `--checkout` with `--preliminary` is `invalid_option`.

1. The pull request is read through `Vcs.read`; the base configuration is read at its base, and the
   queue gate's stage with it (a stage outside the three exits 3).
2. The merge the gate would judge is formed as for the merge path: on GitHub the merge commit of the
   base and the head in the records repository, never pushed; with the local adapter the head, which
   must descend from the base.
3. `judgePreliminary` judges it, `pathsOutsideScope` reads the paths outside the contract's scope,
   and `preliminaryAnswer` classifies.

It calls neither `Vcs.report` nor `Vcs.merge` nor `Vcs.enqueue`, writes into no store and works under
every stage, so a launcher and a test can call it before the raise.

The output is one JSON line: `command` `gate`, `mode` `preliminary`, `state` (`evidence_pending`,
`stopped` or `refused`), `reasons` (the stop reasons in the gate's order, then `scope_exceeded` with
its paths), `pending` (the pending reasons), `refusal` (code and detail, for `refused` only), the
subject (pull request, base, head and merge tree), the contract's package and digest, and
`queueGate`, the stage (`absent`, `observing` or `required`).

| Exit | When                                                                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `evidence_pending`: nothing stops the delivery before the queue run                                                                                       |
| 1    | `stopped`: a stop reason or a path outside the scope                                                                                                      |
| 2    | `refused`: the composition could not judge, no merge could be formed, or Git failed reading the scope after the judgement (`git_failed`); nothing written |
| 3    | the command line or an input was refused before any judgement                                                                                             |
| 4    | an unexpected failure                                                                                                                                     |

**No `merge` command.** Merging is the consequence of an open decision of a required gate judged in
the same run. A command of its own could never act on a stored decision (the gate note, "No older
approval over a newer block"), so it would judge again: it would be `gate` under a second name, and
a second entrance that has to stay free of a bypass. REQ-CORE-005 lists no `merge`.

## `temrax gate accept`

```text
temrax gate accept --repository <bare repository> --repository-name <owner/name>
                   --pull-request <n> --contract <file> --surface <id> [--surface <id> ...]
                   [--git <file>]
```

The acceptance is interactive only. No option names an account, gives an answer or confirms ahead
of the question, so each such option is refused as `invalid_option`.

1. Without a terminal (standard input and standard error both terminals) the command exits 3 with
   `terminal_required` before it reads anything, its command line included: with no terminal an
   answering option gives `terminal_required` too.
2. Each named surface must be a surface of the contract head; otherwise the command exits 3 before
   it asks: `surface_unknown` for an ID the head does not declare, `invalid_option` for a value that
   is no surface ID, `missing_option` without `--surface`.
3. The terminal shows the repository, the pull request, the head, its tree, the contract's package
   and digest, and each named surface with its mode and its image at the head.
4. The approver types the account. White space around it is removed. An empty line, a line of only
   white space, or the end of input (an interrupt included) exits 1 with `not_accepted`.
5. `writeAcceptance` computes the tree and the images again, checks the account against the base's
   `mergeGovernance.approvers` (ignoring case) and writes the record with provenance
   `interactive-text-rule` and the host clock's time. Written: exit 0 with the record's digest,
   head, tree and images. `approver_unlisted`: exit 1. Any other refusal: exit 2 with its code. The
   typed text appears in the output only once it was accepted.

**The account comes from the terminal.** That the person typing owns the account is a text rule of
single-user mode, disclosed by the record's provenance; team mode makes it mechanics.

## Text rule: the operator names the delivery's contract

In single-user mode the operator names the delivery's contract with `--contract`. Two guards keep
the choice from weakening a delivery's own contract: the head must be its package's latest authorized
revision, and the green record must be bound to the same digest. Nothing yet ties the pull request to
its package: another package's latest contract, with a green record bound to it, would be judged
with that contract's risk tags and surfaces. A check of the changed paths against the contract's
`scope` would not close this (a scope of `repository` covers every path, and delivery-wide files
would fall outside narrower scopes). The gate's output names the contract's package and digest, so
the choice is visible. The planned closure is the mechanical binding of team mode: the server plans
with the contracts of the packages the pull request includes through protected inputs, not with an
operator's choice ([record 0011](../architecture/adr/0011-operating-modes-and-gate.md),
decision 5). Until then it is a known limit of single-user mode.

## The three recovery cases

None of them needs a switch of the gate ([record 0016](../architecture/adr/0016-self-hosting-and-stages.md),
decisions 6 and 8).

1. **The gate throws.** For example, the evidence store's own refusal of a damaged entry reaches the
   composition through `readGreenRecord`. The owner sees exit 4 and one line naming the error's
   class. Nothing merged, because a merge follows only a `decided` answer, and no decision was
   written when the failure came before the write. The way back: remove the cause and run the gate
   again. If the gate itself is at fault, the way back is that of case 2.
2. **The gate blocks everything.** A defect, or a base configuration no delivery can meet, gives a
   block for every delivery. The owner sees exit 1, with the reasons in the output line and in the
   report on the pull request; nothing merged. The way back is one rule change on the base that
   lowers `mergeGovernance.gate.effectLevel` to `observing` or names the preceding pin, and that
   contains nothing else. It lands through the preceding pin's gate, or, when that cannot run,
   through the repository's own merge path on the owner's word, recorded with the change. From then
   on the gate records `would-merge` or `would-block` and never merges.
3. **The pin is unknown.** The product gate reads no pin: the launcher reads the pin from the base or
   the tool checkout (record 0016, decisions 1 and 4). The owner sees the launcher refuse before any
   gate runs; nothing is judged and nothing merges. The way back is the rule change of case 2 that
   names the preceding pin. The launcher of Temrax's own gate (`scripts/pinned-gate.ts`) and the
   case pair of this refusal are described in [the GitHub note](vcs-github.md).

On GitHub (`--vcs github`) the merge commit is not the head: the command computes the merge of the
tip of the base branch and the head and judges it in a worktree of its own;
[the GitHub note](vcs-github.md) describes it.

## Trust boundaries

External, read exactly: the arguments (allow-lists; full object IDs, digests, a pull request number,
fully qualified paths), the terminal (one typed line), files (the contract file through verify's
reader; the checkout's state), and Git (refs, objects, the pull request record through the adapter's
reader, the stores through their readers). Internal, trusted and out of scope: values between Temrax
modules, such as the composition's answer, the adapter's answers, the router's view and the stack
adapter.

## Evidence

Each case with its twin: merge green; red (blocked, nothing merged); stale base (`stale_base`,
nothing merged); observing never merges; `gate accept` without a terminal, with an option that would
answer, with an unlisted account and with an empty answer; the three recovery cases (the third with
the launcher); the same decision with the observer healthy, absent and broken; no force option on
either command. On the host: the merge step with a replaced judgement on a real local adapter
(including not current and moved tips), `gate accept` with a terminal stub, and the red, observing
and throwing gate without a green record. In CI only: the green, stale-base and observing cases end
to end on a real verify run. An oracle written by a separate author from this note decides the merge
step and the acceptance independently.
