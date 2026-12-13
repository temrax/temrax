# Design note: the gate in the merge queue run

Scope: the design every row of M7 cut 1 builds on. A merge into `main` is to happen only after a
run the candidate cannot change has checked the commit that actually lands. REQ-GATE-009 to -013
and -015, REQ-VERIFY-019, -020 and -024, REQ-VCS-002 and -005, REQ-TEAM-002, -003, -005 and -006,
REQ-PROD-010, each only in the part the [requirement map](#requirement-map) names; claims 1, 2, 11
and 12 in the part the [case map](#claim-case-map) names. Not here: code, workflow files, ruleset
changes, configuration version 5, and what stage 1b builds. No requirement changes its meaning.

## Status and stages

**Today.** The merge queue's only required check, `ci-gate`, is defined by the candidate: the queue
run is `ci.yml` on `merge_group`, and the workflow and `scripts/ci` come from the checked commit
([merge queue](../delivery/merge-queue.md)). The own gate judges locally before the enqueue, at the
effect level `observing`, on a merge commit it computes itself ([vcs-github](vcs-github.md)).

**Goal of cut 1.** A merge into `main` happens only after a run the candidate cannot change has
checked the commit that lands. The pinned `verify` runs, on that commit's tree, the plan the
architect confirmed for the pull request's one contract. The pinned gate judges the published
records against base, pull request head and group commit. Only the run the protected configuration
requires reports the check. This holds against the content of the candidate, not beyond it: the
[residuals](#residuals) stay named.

- **Stage 1a, now, everything `observing`:** the protected invocation on the real queue, the
  records in the run, and the pinned gate on the group commit. Without the confirmation of stage
  1b the contract is the one the operator names, so stage 1a is a transport and subject-binding
  trial and no evidence for claim 1. It yields platform behaviour, subject binding, latency and the
  count of base moves (row M7.4). Then the owner decides whether stage 1b starts.
- **Stage 1b, later:** confirmation and server plan, verify and history in the run, the queue path
  under `required`, two pins with the full check, the count and the independent probes at exactly
  the revision to be required, then the owner's raise. A change of pin, execution split or evidence
  path after the count restarts it.

**Decided.** The invocation is an organisation ruleset rule "Require workflows to pass before
merging" with the workflow file from this repository and a branch pin on `main`. There is no
GitHub App, no key and no environment. History is indexed by package and scaffold digest. There is
one contract per pull request. A confirmation carries over only as REQ-VERIFY-020 reads, with no
relaxation. Own use stays in single-user mode with the gate placed in the queue run. The
contract-to-delivery binding keeps its disclosed limit.

**Open for the owner, decided with the pull request of this note:** how stage 1a observes
([Observing in stage 1a](#observing-in-stage-1a)); publishing the records with the model-name
question ([Records in the run](#records-in-the-run)); and whether a confirmation may carry over to
the group commit under the correspondence rule ([The subject](#the-subject)), or REQ-VERIFY-024
needs a rule pull request first.

## Names

- **Q**, the group commit: `merge_group.head_sha`, the queue entry's `headCommit`, the commit that
  lands.
- **B**, Q's parent: `merge_group.base_sha`, the tip of `main` when the group formed.
- **H**, the pull request head: the entry's `headRefOid`.
- **T**, Q's tree.
- **The required workflow**, the workflow file the ruleset entry names. **The wrapper** is that
  file and the launcher it starts.
- **G**, the gate job of the required workflow. **V**, its verify job (stage 1b).

## The invocation

An organisation ruleset targets this repository's default branch with one rule, "Require workflows
to pass before merging". Its one entry names this repository, the path
`.github/workflows/queue-gate.yml` (row M7.1), the ref `refs/heads/main` and no commit (a branch
pin). The
repository's own ruleset of `main` (merge queue and `ci-gate`) stays; the rules of both add up.

**Platform facts.** Each was observed once, live, on 2026-12-08 in a throwaway public repository of
the organisation with this repository's queue settings, on the Team plan, over twelve landings.
Code depends on none of them before it has been seen again in this repository.

1. **File source.** For a merge group the required file comes from the tip of `main` when the group
   formed: `GITHUB_WORKFLOW_SHA` is B. A candidate that edits or deletes the file still runs
   `main`'s version, not its own. Under a pin to a commit the file of that commit runs.
2. **Run identity.** A required run carries a workflow ID of its own, under
   `actions/required_workflows/<id>`, different from the repository workflow at the same path.
   `/actions/workflows/<id>` answers 404 for it, so `gh run view` fails on it, and tools read such
   runs and their logs through the jobs API. The run's `path` equals the repository path, so the
   path alone does not tell the two apart; the workflow URL does.
3. **No second run.** While the rule requires a file, the repository's own workflow at the same
   path does not run in addition.
4. **Same-name checks.** A candidate workflow, job or commit status bearing the required workflow's
   name or job name does not satisfy the rule.
5. **The pull request stage.** The required workflow also runs on the `pull_request` event, from
   `main`'s file, with the pull request's merge commit as `GITHUB_SHA`. It must be green before the
   enqueue: an enqueue is refused while that run is red or still running.
6. **Re-runs and reformed queues.** A red queue run drops the entry. A re-run of it, even a green
   one, never brings the entry back; only a new enqueue forms a new group, whose run starts at the
   first attempt. When a leading group fails, the queue forms new groups for the pull requests
   behind it, and a still running run of the stale group decides nothing.
7. **Missing and late runs.** A red run drops the entry within seconds. A run that never starts, or
   ends after the queue's limit (25 minutes here; dropped after 26 to 27.5 minutes), drops it at the
   limit, and a late success counts for nothing. A run of ten minutes reported in time, and its
   group landed 16 seconds later.
8. **A changed required set.** A workflow added to the rule never runs for a group formed before
   the change: that group waits until the limit and is dropped. Groups formed after the change
   demand it at once. Whether removing an entry releases a waiting group was not distinguished.
9. **Landing.** The landed commit, the group commit and the entry's `headCommit` are one commit,
   with exactly one parent, the previous tip. The pull request's `mergeCommit` is that commit, and
   the group branch is `gh-readonly-queue/main/pr-<n>-<B>`.
10. **A broken file on `main`.** Once a deletion of the branch-pinned file has landed, every pull
    request is blocked, the repair included: no group gets the required run, and on the pull
    request the candidate's restored copy runs only as a repository workflow. The way out is the
    owner's repoint of the rule entry (there: to another branch, pinned to the repair commit). The
    rule change does not re-evaluate an existing pull request head; the head needs a new push. Then
    the repair landed in one queue run.
11. **Run context.** The token holds exactly the declared `permissions`. `GITHUB_WORKFLOW_REF` names
    the source as `<owner>/<repository>/.github/workflows/<file>@<ref>` with the rule's ref, for both
    events. Under a pin to a commit `GITHUB_WORKFLOW_SHA` is the pinned commit. The `merge_group`
    payload carries `base_ref`, `base_sha`, `head_ref`, `head_sha` and `head_commit` (with
    `tree_id`). A `merge_group` run object has `head_sha` Q, `head_branch` the group branch and no
    pull requests.
12. **Record refs.** Refs below `refs/temrax/` can be pushed, fetched from a runner, deleted and
    created again by any writer. No ruleset covers them.
13. **Artifacts.** A job reads an artifact of its own run by run ID and digest, and any later run
    can read an earlier run's artifact. The artifact list of one name mixes events and is not in
    creation order; its `workflow_run.head_sha` is the group commit (`merge_group`) or the pull
    request head (`pull_request`). An artifact expires 90 days after it was created.

Not tried: a required file that lists only `merge_group` ([The pull request
stage](#the-pull-request-stage)); whether removing an entry releases a waiting group; whether a
ruleset can protect `refs/temrax/**`.

## The subject

G is the required run itself. At its start, and again right before it writes its result, it
checks:

1. `GITHUB_EVENT_NAME` is `merge_group`; otherwise the run is in its pull request mode (below).
2. Its source is the active rule entry: `GITHUB_WORKFLOW_REF` and `GITHUB_WORKFLOW_SHA` equal what
   the entry names. Under the branch pin that is
   `<owner>/<repository>/.github/workflows/<file>@refs/heads/main` and `merge_group.base_sha` (B);
   see [Binding to the active rule entry](#binding-to-the-active-rule-entry).
3. `GITHUB_SHA` equals `merge_group.head_sha` (Q).
4. Q has exactly one parent, and it is B.
5. Membership and currentness: the queue of `main` holds an entry whose `headCommit` is Q, read by
   group commit as `vcs-github` reads entries since M5.7g, with one pull request and its
   `headRefOid` H. The group branch name is a diagnostic only.
6. T equals `git merge-tree --write-tree B H`. Otherwise G names the difference, and the way out is
   merging `main` into the branch.

G records the run ID and the attempt. The wrapper, the pin record and the configuration are read at
the workflow's own commit (`GITHUB_WORKFLOW_SHA`, which is B under the branch pin), never at Q. Q is
read as Git data only: its tree, its diff from B, and the files the [would-run
check](#the-pin-and-the-way-back) reads. A stale or replaced entry (a pushed head, a reformed queue,
a removed pull request) reports nothing: the platform drops that group (facts 6 and 7). After the
landing, the new tip of `main` is reconciled with Q. In stage 1a a difference is a finding of the
shadow; after the raise it is a failure of `main-audit`.

**Which binding names what.**

- Verdicts, role results, acceptances, the contract choice and the confirmation name H (and the
  review view's base).
- The green record of the run names head Q, tree T and base B. The recheck accepts a candidate that
  is the green head itself, and a squash commit has no second parent.
- The decision's subject is (B, H, Q, T). The gate decision record of version 1 holds base, head and
  tree; the run binds it to Q, the run ID and the attempt in its own output. It needs no version
  with Q (row M7.3b): without Q and without a time, identical inputs give the local and the run
  decision the same record and digest, which is the comparison the shadow makes.

**The confirmation (stage 1b)** is made before the enqueue, for the launcher's predicted base B',
head H and tree T', and never for a commit ID: the predicted merge commit is never Q. Row M7.5a
builds it as a version-2 plan approval with that subject, written by the architect's
`temrax verify confirm` and answered by `temrax verify confirmation` ([verify contracts](verify-contracts.md)),
which the launcher asks from a later row on. The correspondence rule below was chosen for it; its
register wording comes with row M7.5b, together with REQ-VERIFY-020 as decision D-7 reads it.

- **Same tree, other commit** (B equals B', T equals T'). The confirmation binds the complete
  digest of the predicted scaffold, a `plan-scaffold` record of version 1 unchanged: its binding
  names the predicted merge commit as `head`, and every digest keeps covering the whole record. The
  scaffold the server computes for Q differs from it in `binding.head` alone. Proposed for row M7.5:
  the server accepts the confirmation for Q only under a **correspondence rule**. Its scaffold must
  equal the confirmed one in every field but `binding.head`, and the confirmed `head` must be the
  launcher's predicted merge commit of (B', H), whose tree is T. This is a new rule of the server
  plan, not a reading of an existing digest, and it is no transfer under REQ-VERIFY-020, which
  speaks of another tree. **For the owner:** whether a confirmation "bound to the scaffold digest"
  (REQ-VERIFY-024) may carry over to the group commit under this rule. If not, two ways remain.
  Either every delivery confirms only after its group formed, inside the queue's limit, which
  practically fails. Or a rule pull request amends REQ-VERIFY-024 before row M7.5. Either way the
  scaffold record and its digest keep their meaning.
- **Other tree** (B moved): the server computes the scaffold again. The confirmation carries over
  only under REQ-VERIFY-020: groups, members, fixed obligations and contract equal, and no test
  impact of the base changes. Otherwise the run refuses `confirmation_stale` and
  the pull request leaves the queue. At tier 1 practically every base move has test impact, so this
  means a new confirmation and a new enqueue each time; row M7.4 counts how often it would happen.

**The selection, not the environment** (owner decision 2026-12-10, variant C; REQ-VERIFY-020 and
REQ-VERIFY-024 as amended). The confirmation binds the selection: the groups with their members and
fixed obligations, the decisions and the contract. The run binds its own environment: the scaffolds
correspond, and a confirmation transfers, whatever environment profile and case inventory the
architect's host had; the server's approval and green record name the server's own profile. So
correspondence compares the scaffolds without the merge commit, the profile and the inventory
([verify contracts](verify-contracts.md), "The server's reading of a confirmation").

**One contract per pull request.** Plan binding, green record, gate input and decision each carry
one package and one contract digest ([verify contracts](verify-contracts.md), [gate](gate.md)). So
in cut 1 a pull request carries one delivery package; it may touch several code packages inside
that contract's scope. The confirmation names exactly that package's latest authorized revision of
version 2. A pull request with changed paths outside that scope is refused before the enqueue and
in the run, and is split; the group with two contracts of REQ-VERIFY-019 is this refusal. With the
scope `repository` the check is empty and the choice rests with the architect role, disclosed. The
package ID in the squash title is a diagnostic only. In stage 1a, before the confirmation exists,
the operator names the contract.

## The pin and the way back

**The branch pin.** The rule entry names `refs/heads/main` without a commit. A change of the
required file lands by rule pull request and applies from the next group on, with no owner step. A
pin to a commit would make every change of the wrapper an owner step at the ruleset, whose dialog
pins only the current commit of a branch or tag.

**A thin wrapper.** The required file binds the subject, reads the pin record and the configuration
at its own commit, and starts the pinned gate from a separate tool checkout at the pinned tag, with
the shared pin check (the tag at `origin` names the pinned commit). A new pin therefore needs no
ruleset change. Until the pin has the queue command (`pin-9`), G reports `pin_unsupported` and
still checks the subject.

**The cost (fact 10).** Whatever the wrapper reads from B and needs to run, once landed broken,
blocks every pull request, the repair included, until the owner repoints the rule. So G refuses, in
every pull request, rule pull requests included, a group commit on which the wrapper would not run.
This **would-run check** has three parts, and none of them executes Q's code inside G:

1. **The wrapper's files are fixed while in use.** The wrapper's files are the launcher the
   required file at B starts and every file of the launcher's relative import graph. G refuses a
   group commit that changes any of them. A new version of the wrapper comes under new paths. Row
   M7.1 keeps that graph small and apart from other scripts.
2. **Add, run, then switch.** A new version lands first as a **shadow**: a repository workflow at a
   second path, `.github/workflows/queue-gate-shadow.yml`, with its own launcher files
   (`scripts/queue-gate/v<n>/`). As a repository workflow it runs the
   candidate's own files in that pull request's queue run, so GitHub itself validates and starts the
   new version on a real group commit. That result proves only that it runs, nothing else. A second
   rule pull request then makes the required file equal, byte for byte, to the shadow. G refuses a
   group commit whose required file differs from B's unless three things hold:
   - the file equals the shadow at B;
   - the files the shadow starts are unchanged from B to Q;
   - the shadow's `merge_group` run on B (when B was the group commit) succeeded. G finds that run
     through the runs API as a repository-workflow run of the shadow's path with head B.

   The first version follows the same pattern: under (iii) its final path is its own shadow until
   the owner adds the entry ([Observing in stage 1a](#observing-in-stage-1a)). A change of the
   wrapper costs two rule pull requests. Version 1 (row M7.1) started no gate. Version 2 introduced
   the pinned gate with rows M7.3b and M7.4 and came through the shadow in two rule pull requests.

3. **Static checks** on Q, also in the pull request stage:
   - the required file and any shadow present must use the one accepted form (the line
     `# prettier-ignore`, then the whole workflow as exact JSON: JSON is YAML, so GitHub reads it,
     and the wrapper reads it with JSON alone; the comment keeps the formatter from rewriting it),
     triggered by `merge_group` and `pull_request`, every `needs` target present and the job graph
     without a cycle, every job with `runs-on` and steps, every action pinned by a full commit, and
     exactly one step that starts a launcher;
   - the launcher: every file of its module graph a TypeScript module Node would load, read and
     never run: its types strip (erasable syntax only) and V8 parses the result as a module, which
     also lists the module's static imports exactly. (`node --check` of a TypeScript file with
     imports parses nothing, seen on Node 24, so it is not used.) It imports only Node's built-in
     modules and files of its own version folder, no dynamic import and no CommonJS loading, and
     every such file is a regular file at Q. The wrapper stays without packages, so it needs no
     install step and no lock file;
   - the pin record: in its form, naming a tag that exists at `origin` and names the recorded
     commit;
   - the configuration: readable as JSON, with the stage plan records the wrapper itself reads.

**The trusted source of parts 1 and 2.** Parts 1 and 2 compare with the wrapper of the run's own
source commit, which is B under the branch pin. Under the owner's repoint the active entry pins a
commit P, and subject check 2 has confirmed that the run's `GITHUB_WORKFLOW_SHA` is P. Then the two
parts compare with P instead of B: a group commit may change the required file and the wrapper's
files only by making them equal, byte for byte, to P's. That group commit is the repair. It needs no
shadow, because the run checking it is P's wrapper running on that very group commit. The
authority is the entry, which only the owner can set.

**What the would-run check cannot exclude**, disclosed: a failure that shows only at run time and
that the shadow's run did not meet. That covers a launcher path that depends on a later pull
request's content, a change of the runner image or of GitHub's own validation, and a run that fails
only now and then. Their way back is the owner's repoint below.

**Rule pull requests.** A pull request is a rule pull request when the diff from B to Q changes a
rule path of the base's guard list or an [enforcing path](#the-enforcing-paths-behind-ci-gate), and
no product code: "a dedicated rule pull request containing no product code" (REQ-PROC-010), a pure
rule or tool change in the sense of REQ-VERIFY-017. Product code is a path that a required review
of the base's configuration covers outside those lists; documents and tests that no required
review covers are neutral, as the rule pull requests of `pin-8` and of the neutral review role
carried them. A title, label or branch name never makes one. Outside a rule pull request, G refuses
a group commit that changes the required file, the shadow and its files, the pin record or the
stage plan. Each of them is a rule or an enforcing path, so this refusal is the mixed-change
refusal of a change that also holds product code ([The queue run of `temrax
gate`](#the-queue-run-of-temrax-gate)). Row M7.3b replaced the reading "every path of the diff is a
rule or an enforcing path", which made every rule pull request with a document or a test a mixed
one. Renaming or retiring the required file starts with
the owner's ruleset step, taken with an empty queue; a file the rule no longer names is an ordinary
repository workflow again.

**The way back with a broken wrapper on `main`.** It is owner-only:

1. The architect holds every submit until the queue is empty.
2. The owner repoints the rule entry to a repair commit: a branch with the repaired wrapper, pinned
   to that commit.
3. The repair pull request makes `main`'s required file and wrapper files equal to the repair
   commit's, which the would-run check admits under the repoint. It gets a new push (fact 10),
   lands, and restores `main`.
4. With an empty queue, the owner returns the entry to the branch pin on `main`.

Every other pull request head needs a new push after each of the two rule changes.

### Binding to the active rule entry

G reads the active rules of `main` (`/rules/branches/main`, as `scripts/ci/queue-rules.ts` does
today) and takes the entry of the `workflows` rule that names this repository and the required
path. Subject check 2 then compares `GITHUB_WORKFLOW_REF` with that path at the entry's ref, and
`GITHUB_WORKFLOW_SHA` with the entry's commit when it names one, or with B when it names none (the
branch pin on `main`). So the wrapper the owner pinned for a repair binds its own repair run, and
the branch pin binds every other run. A run whose source matches no active entry reports a subject
failure.

**Probed in row M7.1, and it holds.** A job token holding only contents and actions read reads that
endpoint: in this repository, which has no organisation entry yet, it reads the repository's own
rules; in the throwaway repository of the platform facts, it reads the organisation's `workflows`
rule with each entry's `path`, `repository_id`, `ref` and `sha`, and the rule's
`ruleset_source_type` `Organization`. Both entries there pin a commit, so the form of an entry
without one was not seen; the readers take `sha` absent or `null` as no commit.

**Seen in this repository (row M7.4).** The owner added the entry on 2026-12-09, with an empty
queue: an organisation ruleset for this repository's default branch with the one `workflows` rule
and no bypass. Read back, the branch pin's entry has `repository_id`, `path` and `ref` and no `sha`
key at all; admission, `main-audit` and the wrapper read it as S1 and as the active entry.
`.github/repository-settings.json` holds the read-back.

**Fallback, should the read fail in a run.** G binds the fixed pair (`refs/heads/main`, B) only. Under a
repoint the repaired wrapper then fails its own check 2, so after the raise the repair would block.
The way back becomes:

1. With an empty queue, the owner removes the entry.
2. The repair is a rule pull request that also lowers the record `queue-gate` to `observing`. Its
   own configuration then accepts S0 at admission, and it enters the queue by the recovery submit
   ([Switching the required set](#switching-the-required-set), item 5). It lands under `ci-gate`
   alone.
3. With an empty queue, the owner adds the entry again.
4. The record returns to `required` only by a later rule pull request, on the owner's word.

That lowers the protection while it lasts; it is the owner's decision and is named in the repair
pull request.

**The way back with a working wrapper and a broken gate** (stage 1b, REQ-GATE-015). The wrapper
reads the pin at its own commit, so without more it would judge the repair with the broken pin. So
the wrapper (from version 3) and the launcher know one **recovery class**. The class chooses the
judge from `main`'s own history and byte equality alone, never from the candidate's word (a title,
a label, a branch name), and judges nothing itself: the chosen pin's gate judges the whole change
with its own rules, so a mixed change is blocked by that judge once the gate is required.

- **The preceding state.** Walking B's first parents from B itself, C is the newest commit whose pin
  record differs from its first parent's, byte for byte. That parent P holds the preceding state:
  the pin record, the configuration and the local launcher files in force before. The local
  launcher files are the three the launcher checks against its base: `scripts/pinned-gate.ts`,
  `scripts/pinned-review.ts` and `scripts/checked-gh.ts`. There is no preceding state when the
  walk reaches a commit without parents, or when P's pin record names no pin or the same pin as B's.
- **The recovery class.** A group commit X is in the class when two things hold. First, its pin
  record, configuration and local launcher files equal P's, byte for byte; a file absent at both
  counts as equal. Second, its required file and the wrapper's files equal B's. The wrapper's files
  are the launcher B's required file starts and every file of its import graph, read whole at B.
  Before the enqueue, X is the merge of the head into B. The class returns `main` to a state it held
  before and judges no new content; the wrapper itself works, or this way back does not apply.
  Whether X is a rule pull request is for the judge to find: the preceding pin's gate refuses
  `mixed_rule_change` as it does for any other group commit.
- **In the run.** For X in the class the wrapper takes the preceding pin and checks that its tag
  names its commit at `origin` (else `pin_unknown`). It then runs that pin's
  `temrax gate queue-run` from its own tool checkout, under the same identity, as the required run.
  The summary and the outcome name it (`recovery`: the pin, C and P). The gate reads the
  configuration at Q, which equals P's. For any other group commit the wrapper runs the gate of B's
  pin, as always, and the summary names the first condition of the class that failed.
- **Before the enqueue.** The launcher applies the same class to the merge of the head into B in
  the records repository. A head the repository does not hold, or one that does not merge cleanly,
  is no member. The launcher derives the preceding pin itself and runs the preliminary judgement from
  the clone that `--preceding-tool` names. That clone must stand at the preceding pin with its tag,
  as the pin check requires of every tool clone. The option names a place, never which pin. A head
  of the class refuses `preceding_tool_missing` without the option. Any other head is judged with
  B's pin, as today, and the option is not used.
- **Precondition.** Both pins have the full check: the raise needs the first two pins that carry it.
  Without a good preceding pin the merge stays blocked: there is no preceding state, or its tag is
  unknown at `origin` ([record 0016](../architecture/adr/0016-self-hosting-and-stages.md),
  decision 6).

**Introducing the class.** Row M7.3c1 brought version 3 in as the shadow, together with the
launcher's class. The shadow's runs on real group commits showed that version 3 runs and reads B's
history as the required run does. Row M7.3c2 made the required file start version 3. Since then
the required run has used the class to select the judging pin. Neither pin at the time (`pin-9`
and `pin-10`) carried the full check of stage 1b. Row M7.3c1 used stand-in pins to prove the
multi-file repair pair, with and without a good preceding pin, and a twin for every condition.

## The pull request stage

The required workflow runs on `pull_request` too and must be green before the enqueue (fact 5).
Its pull request mode admits without judging:

- it checks the event, its source (check 2) and that the base branch is `main`;
- it runs the would-run check on the pull request's merge commit, so a change that would break the
  wrapper is stopped before it costs a queue run;
- it reads no records, runs no gate and writes no history. Its green result means "the protected
  workflow ran, and its wrapper would run on this change", and its summary says so.

It cannot weaken the decision of the queue run:

- the queue demands a separate `merge_group` run for the group commit, and only that run decides
  (facts 5 and 7);
- G never reads a pull request stage run: it binds its own run, attempt and Q, and filters the
  artifact list, which mixes events (fact 13), by event and commit;
- the pull request stage runs `main`'s file too, so the candidate cannot change what it does;
- a head that moves after the pull request stage leaves the queue, because the enqueue is bound to
  the expected head.

**A tool change of row M7.1.** `checked-gh pr submit` and the launcher wait for the pull request
stage run of the required workflow as they wait for the admission `ci-gate`, reading it through
the jobs API by its required-workflow ID (fact 2). Otherwise the enqueue is refused while that run
is still going (fact 5). After the admission they read the active rules of `main`; for each
`workflows` entry (one of another repository refuses) they find, in the repository's list of
`pull_request` runs at the expected head, the newest run with the entry's path and exactly the
workflow URL of its own ID below `actions/required_workflows/` of this repository on the host's
API. The shadow has a different path and a repository workflow URL. A shared display name cannot
make its result count.

The latest attempt stays pending while it has no jobs or any job is still running. A run that
skipped every job counts as a draft and stays pending too. Otherwise a green run needs exactly
one launcher job named `queue-gate` and it must succeed (row M7.6d1). Every other job must
succeed or be skipped. This admits version 3's single success and version 4's successful G with
P and V skipped. Any other completed result is red. Without a green run in time the submit
enqueues nothing. A head pushed before the rules changed needs a new push. Without an entry
nothing more is read.

**Assumption with a proposed probe.** A required file that lists only `merge_group` might not be
demanded on the pull request at all; then the pull request mode could go. It was not tried. The
probe: in the throwaway repository, add an entry with a file that lists only `merge_group`, open
one pull request, and read whether the pull request shows the check as expected and stays blocked,
or can be enqueued and lands. Until then the file lists both events.

## Observing in stage 1a

The organisation's plan has no "evaluate" mode for rulesets: a required workflow is enforced or
absent. So the question is how stage 1a observes on the real queue without blocking on the gate's
judgement.

**What the check says in stage 1a.** "Base, pull request head, group commit and tree were bound by
code from `main` and the pin, and the pinned gate's would-decision from the published records is
recorded." It never says that the gate allowed the merge. In `observing` the wrapper passes
whatever the gate answers, a gate that cannot start included, and the run's summary carries
`observing-no-merge-guarantee`. Two things block in stage 1a: a wrapper that cannot run, and the
would-run check. The second is an override that only strengthens the queue path itself. Subject
failures and every gate reason are reported, not blocking. `ci-gate` still decides the rest.

**The options and their costs.**

| Option                                                                                                                                                                                  | Cost                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (i) Required from the start: the owner adds the entry when row M7.1 lands                                                                                                               | Fact 10 applies from the first protected run, before the wrapper has run once in this repository. One switch of the required set, in stage 1a, with an empty queue (fact 8). The queue's limit plays no part while G takes one to two minutes (assumption). One more pull request stage run per head                                                                                                                                                                                                                                                     |
| (ii) A repository workflow on `merge_group`, unprotected, as a transport trial only                                                                                                     | No exposure to fact 10 and no switch in stage 1a. But the file comes from Q, so its workflow ref is the group branch and its workflow commit is Q: subject check 2 cannot be exercised, and nothing about the protected invocation is shown here. The switch (ruleset step, both check sets, empty queue, the dropped group of fact 8) moves to the raise and coincides with the stage change, with `main-audit` red in between. The observation at the revision to be required (record 0016, decision 7) covers the gate's logic but not its invocation |
| (iii) **Recommended:** (ii), then (i). Row M7.1 lands the wrapper at its final path as a repository workflow; after three green queue runs here the owner adds the entry, and (i) holds | Three queue runs without protection, which run anyway. One owner step in stage 1a, needed in (i) too. Fact 10 applies only once the same file has run green here. The repository copy stops running once the rule requires it (fact 3), so no run is doubled. At the raise only the stage changes, by rule pull request: no ruleset step and no red `main-audit` in between                                                                                                                                                                              |

**Recommendation: (iii).** It reaches the end state of (i) without (i)'s risk on the first
protected run, and unlike (ii) it shows the protected invocation in stage 1a and moves the only
switch of the required set out of the raise. The three green runs count from the landing run of row
M7.1; row M7.4's shadow then runs entirely under the protected invocation. The owner decides with
the pull request of this note.

## The wrapper, version 1 (row M7.1)

Row M7.4e removed `scripts/queue-gate/v1/`. Version 2 had its own copy of the shared modules.
This section records version 1's checks, which version 4 still runs.

The owner chose (iii). Row M7.1 lands the required file `.github/workflows/queue-gate.yml`, in the
accepted form, with one job `queue-gate` on `pull_request` (skipped on a draft, as in `ci.yml`) and
`merge_group`. The job reads only (contents and actions), holds no secret and uses no cache or
install step. It checks out S, the workflow's own commit (`GITHUB_WORKFLOW_SHA`), fetches the
commit under test X (`GITHUB_SHA`: Q, or the pull request's merge commit) and `main` as Git objects
only, and starts `scripts/queue-gate/v1/main.ts`, whose files import nothing outside their folder.

- **Stage.** The last `queue-gate` record of the stage plan at S; none means `observing`.
- **Pull request mode.** The event, the base branch `main` (`subject_base`) and the source (check
  2; under the branch pin S must be a commit of `main`), then the would-run check on the merge
  commit. No records, no pin, no gate.
- **Queue mode.** Subject checks 1 to 4 (`subject_event`, `source_unbound`, `source_ambiguous`,
  `rules_unreadable` with the fallback pair, `source_ref`, `source_sha`, `subject_head`,
  `subject_parents`), the second time with the rules read again; the would-run check on Q; the pin
  record at S with its tag at `origin` (`pin_unknown`), and then `pin_unsupported`, because version
  1 starts no gate. Checks 5 and 6 are the pinned gate's (rows M7.3a and M7.3b).
- **Would-run reasons.** Part 1 `wrapper_changed`; part 2 `required_file_changed`; part 3
  `required_file_missing`, `workflow_unreadable`, `workflow_triggers`, `workflow_jobs`,
  `workflow_needs`, `workflow_action_unpinned`, `workflow_launcher`, `launcher_syntax`,
  `launcher_import_form`, `launcher_import_unresolved`, `pin_unreadable`, `pin_tag_unreadable`,
  `pin_tag_mismatch`, `config_unreadable`, `config_stage_unreadable`. Every part runs; the reasons
  are their union.
- **Reading.** Every file the check compares or reads is taken from its tree entry and counts only
  as a regular file (mode 100644): a link, an executable or a folder at the path reads as no file.
  GitHub's answers and the event file are read as exact JSON (a key given twice is unreadable); an
  unreadable rules answer is the fallback pair. The `ls-remote` answer must name the pin's tag, and
  its peeled commit, at most once each; a run list must be complete on one page and every run in it
  readable before the newest is chosen. A run is readable when its ID and workflow ID are whole
  numbers, its workflow URL, path, event and status are strings, its head is a full commit ID of 40
  lowercase hex digits and its conclusion is a string or null. One run that is not, matching or not,
  makes the whole list no evidence.
- **Result.** The job summary names the mode, S, X, B, the run and attempt, every reason, the
  would-decision (`would-block` with any reason, else `would-pass`), `observing-no-merge-guarantee`
  and the active rules as the job token reads them. The run is red only when the wrapper itself
  fails (any error, also after the reasons were found), when the would-run check names a reason, or
  when the stage at S is `required` and any reason is named; version 1 is therefore red on every
  queue run under `required`.
- **Not in version 1.** Recognising a rule pull request by its content, the enforcing-path list and
  the refusal of a change to the required file, the shadow, the pin record or the stage plan outside
  a rule pull request belong to row M7.3b, with the pinned gate.

## The wrapper, version 2 (row M7.4)

Version 2 introduced the pinned gate. It landed as the shadow, `.github/workflows/queue-gate-shadow.yml`,
with the launcher `scripts/queue-gate/v2/`. A second rule pull request then made the required file
equal to it, byte for byte ([add, run, then switch](#the-pin-and-the-way-back)). The shared modules
matched version 1 byte for byte. Version 2 added the enforcing list, the tool steps and the gate's
start.

- **The job.** Version 1's job plus the pnpm and Node setup by pinned actions, the job permission
  to read pull requests (the queue entry names its pull request), and a last step that keeps the
  queue run's output as the run's artifact. That step runs on `merge_group` only and cannot fail
  the job. The job holds no secret and uses no cache.
- **Version 1's checks stay.** The subject, the would-run check on X and the pin at S, with the
  same reasons.
- **The pinned gate, in a queue run.** When the pin at S is known, the launcher fetches its tag into
  its own checkout and checks that the tag names the pinned commit. A pinned commit that does not
  hold `packages/cli/src/gate-queue-run.ts` as a regular file starts nothing (`pin_unsupported`).
  Otherwise the launcher checks the commit out detached in a new folder of its own, checks that the
  checkout is clean, and installs it from its lock file with no token in the environment. It then
  starts [`temrax gate queue-run`](#the-queue-run-of-temrax-gate) on (B, Q), with the run and
  attempt, the enforcing list and an output folder below the runner's temporary folder. The gate
  runs from a new, empty folder and gets only `PATH`, `HOME` and the job token as `GH_TOKEN`. Any
  failed tool step, a tool or working folder found before the run included, is `tool_unavailable`;
  an output folder found before the run fails the wrapper.
- **The job token** goes to the launcher's own reads of GitHub and to the pinned gate only. Git runs
  without it, and so does the install.
- **The gate's exit.** 0 names no reason, 1 `queue_run_blocked`, 2 `queue_run_void`, 3
  `queue_run_refused`, any other exit, a signal or the time limit `queue_run_failed`. The gate
  reported a decision when it ended with 0, 1 or 2 and left its decision record.
- **The role.** The run is the shadow when the workflow path in `GITHUB_WORKFLOW_REF` is exactly the
  shadow's path, and the required workflow otherwise. The two files are byte-equal after the
  switch, so only the platform's own value tells them apart.
- **Red or green.** A wrapper failure and a would-run reason are red in both roles.
  - The required workflow is red, beyond these, only when the stage at S is `required` and any
    reason is named, the gate's included. While the queue gate observes, nothing the gate answers
    turns the run red, a gate that cannot start included.
  - The shadow is red, beyond these, only when a queue run reports no decision. Its subject reasons
    do not count, since a shadow is never bound to the rule entry, and neither does the stage. So
    its green run on a group commit, which the switch reads, shows that this version runs to a
    judgement there.
- **Result.** The job summary holds version 1's lines, the role, the tool and the gate's exit,
  outcome and decision digest, and the gate's report. The artifact holds the gate's output folder
  and the wrapper's own outcome.
- **The switch (row M7.4c).** Once a group commit's shadow run reported a decision and was green,
  the rule pull request of the switch makes the required file equal to the shadow, byte for byte,
  and removes the shadow. Version 1, the wrapper of its own queue run, admits it by part 2 of its
  would-run check. Version 1's files stayed while the switch was judged, as the running wrapper's
  files. From the next group on version 2 was the required wrapper, and row M7.4e removed version
  1's files.
- **Not in version 2.** The recovery class and the narrow `doctor` check (row M7.3d).

**Version 3** (`scripts/queue-gate/v3/`, row M7.3c1) is version 2's files plus the recovery class
(`recovery.ts`, [the way back with a working wrapper and a broken gate](#binding-to-the-active-rule-entry)).
It came in the same way: first as the shadow, whose files are new paths, so the running version
2 admitted it by part 1 of its would-run check. Then row M7.3c2 made the required file equal to the
shadow, byte for byte, and removed the shadow; version 2, the wrapper of that change's own queue
run, admitted the switch by part 2, since the shadow's run on B reported a decision and was green.
Version 3 became the required wrapper from the next group onward. Version 2's files remained in
place while the switch was judged. M7.W removed them after the switch.

## The wrapper, version 4 (row M7.6c)

Version 4 runs stage 1b in one workflow. P plans, V runs the [planned parts](verify-parts.md)
in separate jobs and G judges the whole plan. Version 4 first ran as the shadow
(`.github/workflows/queue-gate-shadow.yml`) beside the required version 3. Only the required
run counted for admission. All jobs start the same launcher
`scripts/queue-gate/v4/main.ts`: without an argument it is G, with `plan` P, with `verify` V. Each
takes the pin the way G takes it, the pin at S or the preceding pin of the recovery class, so the
plan, the run and the judgement name one pin, and each prepares that pin's tool before anything
else.

- **P**, trusted, `contents: read` and `actions: read`: the wrapper's checkout of S, Q and `main`
  as Git objects only, the pinned `temrax gate queue-plan --remote --parts`, which reads Q's queue entry and
  the published records with G's readers and resolves the pull request, its head and the contract
  itself (row M7.6e), with the workflow ref and commit and the pin. P's folder becomes the artifact
  `temrax-plan-<attempt>`. P's job outputs are `planned` and `manifest`, the digest of the
  manifest's bytes, which the wrapper computes from the file itself, and `artifact`, the name its
  attempt uploaded the plan under, so a rerun of the failed jobs, which keeps P's run, downloads
  P's plan by the name P used. P also emits `count` and `matrix` from the manifest. Each entry
  names the index, file digest and pinned tools. With no plan V is skipped and G still judges.
- **V**, untrusted from its first candidate step on: no permission at all (`permissions: {}`), no
  token in any step's environment, no secret, no cache, no environment, and no checkout action: its
  first step ends the job unless P planned (every later step names that step's answer). The
  workflow fetches S and Q from the public repository with plain Git and no token, so no action
  that runs after candidate code holds a checkout token. Q goes into its own folder with Git's user
  and system configuration switched off (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`) and
  with `.git/info/attributes` unsetting `text`, `eol`, `working-tree-encoding`, `filter` and
  `ident` for every path before the checkout; those attributes take precedence over Q's own
  `.gitattributes`, so no line-end conversion, re-encoding or filter changes the bytes V runs from
  the bytes P planned. V downloads P's artifact by the name P's output gives. The wrapper prepares
  the pinned CLI and checks the plan digest, assignment and installed tool identities before
  installing Q's dependencies with lifecycle scripts and package manager hooks disabled.
  Each `temrax verify queue-run` starts with only `PATH` and `HOME` on the same runner image
  as P. Its artifact is `temrax-verify-<attempt>-<index>-of-<count>`. With a manifest and exit
  0 (passed) or 1 (domain blocked), the job succeeds and puts the digest of the manifest bytes
  in its index's output slot. G judges the part. Any other exit, a signal, a timeout or a missing
  manifest fails the job and leaves its slot empty. **The residual:** candidate code
  shares the runner with the steps that follow it in V (the upload of V's artifact and the post
  steps of the setup actions), and can change their files or read what they receive: the job
  token, which has no permission, and the run's artifact runtime token, with which it can upload
  or replace artifacts of this run. G trusts none of it: it takes P's plan only by the digest of
  P's job output, and admits V's artifact only bound to run, attempt, Q and that plan.
- **G**, trusted, needs P and V and runs in every merge group run. The wrapper always passes
  the workflow ref and commit, the pin and `--history-out`. G writes the history even when P
  produced no plan or verification failed. Only a valid manifest digest from P adds
  `--plan-digest`. With it, the wrapper passes `--part-digest` for each index in order only
  when every V job succeeded and the slots match P's count. G judges every part, including
  refusals. Missing evidence cannot verify a version 2 plan. G uploads
  `queue-gate-attempt-<n>` and `temrax-history-<attempt>`.

**Tool changes for pin-18 (M7.6h).** When a part stops before dispatch, V names the reason
on its answer line and keeps its exit code. The version 2 manifest still has `complete: false`,
the inventory V counted and no steps. G checks the same bindings and file digests as for a
passing part, including the server approval derived from G's donor. G checks growth on the
bound inventory even if no step ran. If growth blocks, G reports `growth_blocked` with the
reason. Otherwise it reports `failed` with the first incomplete part's index. Both leave
`verify_missing`. Only a complete join can supply the final case counts and a green record.

**Preparing the switch (row M7.6d1).** On a ready pull request P and V skip. G uses `always()`
so those skips do not suppress the [pull request checks](#the-pull-request-stage). It runs the
static checks without starting the pinned gate or uploading queue output or history. Drafts skip
all three jobs. In a merge group G still runs after P and V whatever their results.

The workflow and G both use the required name `queue-gate`. P and V appear as `queue-gate P`
and `queue-gate V <index> of <count>`. This keeps the check names stable across a byte-for-byte
switch. P and V pass their job as an argument. G's bare launcher step leads the would-run
check to the whole version 4 graph.

**The switch (row M7.6d2).** Version 3 judges the switch's own group. Part 2 of its
[would-run check](#the-pin-and-the-way-back) admits the new `.github/workflows/queue-gate.yml`
when its bytes match B's shadow, the shadow's launcher files are unchanged from B to Q and
the shadow's `merge_group` run on B succeeded. The switch removes the shadow and leaves both
versions' files under `scripts/queue-gate/` unchanged.

From the next group onward version 4 is the required wrapper. The ruleset still names the same
path on `refs/heads/main`. The pin stays `pin-18` and the queue gate stays `observing`.
The local launcher reads the required workflow at B and follows its imports, including
`v4/parts.ts`. It still imports the recovery and file readers from version 3. M7.6d3 will move
those imports to version 4 and remove version 3's files. See the
[way back to version 3](../delivery/self-hosting.md#returning-the-required-workflow-to-version-3).

## Switching the required set

1. **Only with an empty queue.** The architect holds every submit and waits until the queue is
   empty; the owner changes the entry and reads it back; then submits resume (fact 8). The read-back
   goes into `.github/repository-settings.json` in a rule pull request of its own right after.
   **Fresh heads.** A rule change does not re-evaluate an existing pull request head (fact 10), so a
   ready pull request has no run of the changed set at its head. Before its submit, every such
   pull request gets a new push (merging `main`, or an empty commit). `pr submit` and the launcher
   wait for the pull request stage run that the active rules require (row M7.1), and refuse without
   it, with nothing enqueued.
2. **Two accepted sets.** `queueProblem` (the admission of every pull request and `main-audit`)
   checks the active rules of `main` by name and source. Row M7.1 teaches it two sets, chosen by the
   stage plan record `queue-gate`. Admission is the candidate's own `ci.yml`, a tripwire and no
   protection, so it reads the record in the configuration of the commit it checks. `main-audit`
   reads it in the configuration of `main`'s tip. The sets:
   - **S0:** the merge queue rule and `ci-gate` bound to integration 15368, and no `workflows` rule;
   - **S1:** S0 plus one `workflows` rule with exactly one entry: this repository, the required
     path, `refs/heads/main`, no commit.

   While the record is absent or `observing`, both sets are accepted, so the owner's step can come
   whenever the queue is empty without turning admission red. Once it is `required`, only S1 is.
   The repaired state (the entry pinned to a repair commit, on any ref) is accepted for admission in
   every stage: the platform enforces the entry whatever the record says, so under `observing` too
   the repair could not be admitted otherwise. It is a finding of `main-audit` until the owner
   returns the entry to the branch pin. Anything else is refused, as today. `ci-gate` is now also
   checked by source: bound to GitHub Actions (integration 15368). Both read the configuration and
   GitHub's answers as exact JSON: a key given twice refuses.

3. **At the raise** the rule pull request sets the stages `required`. Under (iii) S1 is in place
   since stage 1a, so admission and `main-audit` demand it at once, with no gap. Under (ii) the
   owner adds the entry right after that rule pull request, and `main-audit` of the raise commit is
   red in between by design and is run again once.
4. **The way back.**
   - With a working gate: a rule pull request lowers the stage, after which S0 and S1 are accepted
     again. Removing the entry is then optional, owner-only, with an empty queue.
   - With a broken gate: the preceding pin, as above.
   - With a broken wrapper: the owner's repoint, as above.
   - Without a good pin: merges stay blocked. The owner may remove the entry with an empty queue,
     which lowers the protection and is named in the pull request that follows. That rule pull
     request lowers the record to `observing`. Its own configuration then accepts S0, so its
     admission passes; it enters the queue by the recovery submit (item 5) and lands under
     `ci-gate` alone. `main-audit` is red from the removal until it lands.

5. **The recovery submit, owner-authorized.** It applies only while two things hold: the active
   rules of `main` are S0 although the base selects `queue-gate` `required`, which only the owner's
   removal of the entry produces; and the pull request is a rule pull request whose change lowers
   that record to `observing`, a repair included. The owner's word for the removal is recorded in
   that pull request.
   - The submit and the launcher wait for what the active rules require. With no `workflows` entry
     they wait for the admission `ci-gate` alone, and the fresh-head rule asks for no run of the
     required workflow.
   - If B's pin is known and supported, the launcher runs the preliminary local judgement at that
     pin. A local reason of the queue path (below) stops it, and otherwise it enqueues. No run of
     the queue gate follows.
   - If B's pin is unknown or broken, the launcher refuses as today. The pull request then enters
     the queue through the platform's own enqueue, done by the owner, as the launcher's note
     describes for an unknown pin ([vcs-github](vcs-github.md), "The launcher of the own gate"),
     and this is recorded in the pull request.
   - Either way the delivery lands outside the merge guarantee. Raising the record again is a later
     rule pull request on the owner's word.

## Local and server responsibility

**Mode.** Own use stays `single-user` (`operation.mode`). REQ-GATE-009 and
[record 0011](../architecture/adr/0011-operating-modes-and-gate.md), decision 4, run the gate
locally in single-user mode, and it still runs there. The gate in the queue run is an override that
only strengthens (decision 1): the same check, at the same pin, on the commit that lands. No record
changes. This note reads decision 4 as "single-user mode always runs the local gate; a project may
add the same check in its queue run".

**The protected configuration that selects it** is the stage plan of the base's configuration: a
record with the component `queue-gate`. A component is an identifier, so this needs no new
configuration version. The record means:

| Record      | Meaning                                                               |
| ----------- | --------------------------------------------------------------------- |
| absent      | as `observing`, the default effect level                              |
| `observing` | G judges and reports would-decisions; the local gate decides as today |
| `required`  | G's decision binds; the local gate is preliminary (below)             |

The record enters the stage plan at `observing` with the rule pull request of `pin-9` (row M7.4)
and becomes `required` only at the raise, each on the owner's word. The way back is the rule pull
request that lowers the record. The local launcher reads the same record at the base. The effect levels of configuration version 5 (plan, verdict, gate) keep their
meaning. The verdict effect level stays `observing` and is deferred: the gate does not read it
([gate](gate.md), "The decision").

**The queue path under `required` (built in rows M7.7a and M7.7b).** Row M7.7a builds steps 1 and 2
and the command's half of step 3 in the product: `temrax gate --preliminary` and the merge path's
refusal under `required` ([gate](gate.md), "The preliminary judgement"; [gate command](gate-command.md)).
Row M7.7b builds the launcher's half: the pin check, the call of the preliminary form, and the one
enqueue path.

1. From base and pin, the launcher runs a preliminary local judgement with its own state
   `evidence_pending`: every reason is absent, `verify_missing` or `verify_observing`.
2. Local reasons stop the enqueue and save a queue run: a contract that is unknown or unauthorized,
   paths outside its scope, a required verdict that is missing, blocking or stale in its view, a
   missing required acceptance, a mixed rule change, a record its reader refuses, an unknown or
   unsupported pin.
3. There is one enqueue path: the launcher publishes records and confirmation, then enqueues bound
   to the expected head. Where the queue gate is selected, the CLI gate does not enqueue.
   `temrax gate accept` stays the owner's terminal step.
4. Only the run's decision on Q lets a delivery land (REQ-GATE-010).
5. The case pair: a pull request with only `verify_missing` locally reaches the run and lands on a
   green decision; a pull request with a missing verdict stops locally.

**The launcher under `required` (row M7.7b).** `scripts/pinned-gate.ts` chooses its path from the
base and builds the half of steps 1 to 3 that is not the command's
([vcs-github](vcs-github.md), "The launcher of the own gate").

- **The path from the base.** The launcher reads the last `queue-gate` record of the stage plan in
  the base's configuration, for a head of the recovery class too: the stage plan comes from the
  base, never from the head ([record 0016](../architecture/adr/0016-self-hosting-and-stages.md),
  decision 4). It reads it as `queueGateStage` and the wrapper's `stageOf` do: no `delivery` or no
  `stages` is `absent`; a `delivery` that is no object, `stages` that are no array of objects, or a
  last record whose stage is neither `observing` nor `required` exits 3 with
  `queue_gate_stage_refused` before anything runs. Absent or `observing` is today's path, unchanged
  in its steps, line and exits, with the two additions below that apply in both stages. The stage
  check of the `gate` record (`gate_required_unsupported`, `gate_not_observing`) stays in both
  paths: under a required queue gate the local gate is preliminary and decides nothing locally, so
  its own record stays `observing`. The raise keeps it there and sets only the `queue-gate` record
  to `required` ([record 0011](../architecture/adr/0011-operating-modes-and-gate.md), decision 4: the
  local check is a preliminary check where the server's check binds).
- **The pin check under `required`.** After today's pin check (`pin_unknown`), the judging pin's
  commit must hold `packages/gate/src/preliminary.ts`, the file row M7.7a2 added together with
  `temrax gate --preliminary`, as a regular file. The launcher asks Git for the path at the pinned
  commit, the way it finds the records command and the confirmation query; it reads no content. A
  pin without it exits 3 with `pin_unsupported` before anything is written. For a head of the
  recovery class the judging pin is the preceding pin, which must carry the file as well (the raise
  needs two pins with the full check).
- **The preliminary answer decides.** After today's submit checks (step 4 of the launcher's note),
  the pinned `temrax gate --preliminary --vcs github` runs with an argument list the launcher
  builds: the same as the plain gate's without `--green`. The plain gate never runs under
  `required`. The last line of its output counts only as the canonical JSON text of its value, as
  the CLI writes it, and only as the answer to this question: `command` is `gate`, `mode` is
  `preliminary`, the exit it names is the process's, and the pull request, base, head and
  `queueGate` are the ones the launcher asked about (`queueGate` is `required`). Exit 0 with the
  state `evidence_pending` goes on. Every other answer stops, with `launcher: stopped` and a
  `stop` of step `preliminary` that copies the answer's exit, state, reasons, pending evidence
  and refusal. A refusal line of the command (no mode, its `refusal` code) gives its exit and
  code, and any other answer is `answer_unreadable`. Nothing is published and nothing is enqueued;
  the exit is 2.
- **The confirmation** is asked as today, at the pin, and its answer is recorded in the line. It
  stops nothing, under `required` too: which confirmation counts, for the base or an older one that
  transfers, is P's to decide by its own rule (record 0011, decision 7), and the launcher reads no
  record store itself (the readers come from the pin). A missing confirmation costs one queue run
  that does not land. A pinned query that answers whether a confirmation exists for the head at the
  base or an ancestor of it, with the pin's own reader, would let the launcher stop earlier; it is a
  later package.
- **A refused publication stops under `required`.** Every refusal of the publication, and a pin
  whose commit holds no records command, stops with `stop: {step: records, code, reason}`, exit 2
  and no enqueue. Under `observing` the outcome is recorded and the enqueue goes on, as today.
- **The bounded retry, both stages.** Concurrent submits from several sessions move the stores
  between a read and a push. The pinned records command runs at most three times in all. It runs
  again after its refusal `stores_moved`, and, as today, once after a push whose local tips moved
  meanwhile. When no run is left, the last refusal stands (`records_refused` with `stores_moved`, or
  `records_moved`). Other refusals are not retried. Under `observing` the line does not change; under
  `required` it names the runs (`attempts`).
- **The launcher's temporary folder, both stages.** Every pinned child (the gate, the preliminary
  form, the confirmation query, the records command) runs with `TEMP`, `TMP` and `TMPDIR` set to a
  folder the launcher creates fresh for this run: `launcher/run-` plus a random suffix below the
  CLI's private state folder, `.temrax/state` in the user's home folder (`placesOf(home).state` in
  `packages/cli/src/places.ts`). The CLI creates that folder private to the user
  (`createPrivateFolder`: on Windows an access list of its own that grants only the user and hands
  the grant down). The launcher makes its folders with a plain `mkdir` (mode 0700), so they inherit
  that list, and sets no access list itself. It never creates the state folder: one it made would
  not be private (mode bits mean nothing on Windows, and the home folder may hand down another
  account's access, as on the own host). Without it, under `required` the launcher exits 3 with
  `temporary_unavailable` before anything runs; any CLI command that keeps state creates it. Absent
  or `observing`, where nothing binds, the children keep the session's temporary folder as before
  row M7.7b, and the line adds `temporary: session`. The
  run folder is removed after the run, whatever the run answered; one that cannot be removed is named
  on standard error and changes no exit. So a verdict's validity never depends on the calling
  session's `TEMP`: in a session whose `TEMP` carries a foreign access entry, the helper that
  builds the review views refuses the folder (`helper_start_failed`, then `validity_unknown`), and
  the preliminary form would stop every reviewed delivery. Git's own calls keep their environment.
  The folder holds no secret: the children write their scratch files there, as they would in `TEMP`.
- **The line under `required`:** `launcher` (`submitted`, `stopped`, `submit_refused` or
  `refused`), `queueGate: required`, `pin`, `base`, `recovery` when the class chose the judge,
  `preliminary` (exit and line), `confirmation`, `records`, `attempts`, `stop` when it stopped, and
  `submit`. There is no `gate` field. Exits: 3 a refusal before any write; 2 a stop or a refusal of
  the submit; otherwise the submit's.
- **The recovery submit** (item 5 of [Switching the required set](#switching-the-required-set)) needs
  no path of its own. Its base selects `required`, so the launcher runs the preliminary form at a
  known pin with the file and enqueues on `evidence_pending`; under S0 the shared submit waits for
  the admission alone. An unknown pin refuses as today, and one without the file refuses
  `pin_unsupported`; either way the owner's enqueue is the way, as for an unknown pin.
- **What this does not do.** The landing on a green decision is G's and comes with the switch of the
  required set (row M7.6d). The case pair's launcher half is proved here with stand-in pins: a pull
  request with only `verify_missing` is published and enqueued, one without its first review stops
  with nothing published.

**The minimum path for deliveries without a review.** Documents, tests, scripts and CI need no
review, but after the raise they, and every revert, still need a contract, the architect's
confirmation, the launcher's judgement, records and enqueue, and one queue run with `ci.yml`, V
(the whole suite at tier 1) and G. The contract is a standing authorized head per review-free class
with a narrow scope, such as `docs/`; a revert uses the reverted delivery's contract (assumption).
That is three host steps and a longer queue run, against one queue run today. Row M7.9 measures
whether a revert fits the start text's 60 minutes.

**Time.** A full queue run of `ci.yml` takes about four to five minutes today. In stage 1a G adds
about one to two runner minutes (assumption). In stage 1b V runs the whole suite at tier 1: 441
seconds on the host, about 8 to 12 minutes on a standard runner (assumption, measured at `pin-10`).
G needs V, and the run must report within the queue's limit; a run of ten minutes did (fact 7).

## Trust boundaries of G and V

**G** runs no candidate code. It checks out the workflow's own commit for the wrapper and a
separate tool checkout at the pinned tag. It reads Q only as Git objects: the tree listing, the diff
from B and blobs read by Temrax's readers. It uses no cache and reads artifacts only through a
collection bound to run, attempt and Q, with their manifest. Its token holds only the read
permissions the job declares (contents, actions, and what reading the queue needs), none that
writes; it has no secret and no environment. It writes its check
conclusion, its run summary and its artifacts (decision, history index), and nothing to the
repository.

- External boundary, read exactly: the event payload and the run's environment; GitHub's answers
  (active rules, queue entry, runs, jobs, artifacts); the Git objects of Q and of the record refs;
  the pin record and the configuration at the workflow's commit; the artifacts of earlier runs.
- Internal boundary, trusted and out of scope: values between Temrax modules, such as the gate's
  answer, the adapters' answers and the subject once G has built it.

**P** (stage 1b, row M7.6a) plans the server's side before V: trusted like G, with a read-only work
tree of Q, which is candidate content. P reads Q's files but executes none of them. The work tree is
written by `writeReadOnlyTree` of `@temrax/verify` from Git's objects, byte for byte, with Git in
verification's own environment: no hooks, no user or system configuration, no replace objects, no
transport; no filter, smudge, attribute, line-end conversion or LFS applies, because no Git checkout
runs. A tree with a symbolic link, a gitlink or a path that could leave the folder refuses
(`tree_entry_refused`) before anything is written. P runs no install and no package script, updates
no submodule, and no module resolves out of Q's `node_modules`, which the work tree does not hold.
The stack adapter answers `layout` and `affected` from these files alone. Counting the cases runs
candidate code, so it happens in V. **Project tools by identity** (row M7.6n): the static and build
checks name their tools (the compiler, Prettier, ESLint) by their identity in Q's `pnpm-lock.yaml`,
read as data ([stack-node](stack-node.md), "Project tools by identity"), so P plans them without
`node_modules` and without installing, not even without scripts (pnpm runs a `.pnpmfile.cjs` of
Q). V binds each tool to the launcher its own install wrote, only when the installed package is the
one the plan names; otherwise that obligation blocks (`tool_unresolved`) and V's answer names why.
A base whose lockfile names no tool exactly (no pnpm lockfile of version 9, or one outside its
form) plans no such check: P answers `unplanned` with `adapter_refused` and `checks` naming
`launcher_unknown`, V does not run, and verify stays missing. **Known limit:** the `vitest` and
`playwright` runners still find their launchers in `node_modules` when they plan, so P cannot plan
their test steps; the `node` runner needs none.

**V** (stage 1b) runs the confirmed obligations, that is candidate code, on T in the same workflow
run, without a sandbox ([record 0009](../architecture/adr/0009-security-and-trust-boundaries.md),
decision 6). V has no secret, environment, token permissions or shared cache. Each part sends
its receipts in its own artifact. For multiple parts only G can issue the green record.
G admits receipts only through the CI adapter's collection
bound to run, attempt and Q, against the full expected set of obligations; an artifact of another
run or attempt, a receipt without its dispatch, a step record or dispatch of another verify run
than the green record, a step record of another class than P planned for the step, and a green
record whose binding names another package, are refused.

**The original single-run commands** (row M7.6a). P is `temrax gate queue-plan`: it chooses the confirmation for
H from the base's approval store, writes the read-only work tree of Q, plans the server's base plan
there with the configuration at B, decides the path and the obligations, and writes its artifact
folder: the `ci-verify-plan` manifest and the records it carries as `evidence/<sha256>` (the base
plan, the contract head, the confirmation, and the confirmed scaffold and base plan). Its answer
names the digest of the manifest's bytes, which becomes P's job output. Without a confirmation that
can hold it writes nothing and answers why (`confirmation_missing`; `confirmation_unbound` when
the store lacks the scaffold or base plan it names; `confirmation_stale`, `configuration_changed`;
or the plan's own stop), and V does not run. V is `temrax verify queue-run`: in its own checkout
of Q it reads P's artifact, counts the cases, builds the scaffold, derives the server approval,
stores both in a throwaway approval store of its checkout, runs exactly P's obligations with
`verify run`, and writes the `ci-verify-run` manifest with the green record, the step records and
their dispatches; a run that is not green writes the manifest with no green record. V names its own
attempt, so after a rerun of the failed jobs the plan of P's earlier attempt still binds it. G is
`temrax gate queue-run` with the stage 1b options.

**P's subject** (row M7.6e). The workflow knows only Q and B. With `--remote` P resolves the rest
itself, by G's own steps over the same seams (`resolveQueueSubject` of `@temrax/gate`, and the
CLI's `queueSubjectSeams`, which G uses too): it fetches Q from the remote into a repository of its
own, binds Q's one parent B, reads Q's queue entry once with G's reader and takes the pull request n
and its head H from it, fetches H and requires Q's tree to be the merge of H onto B, reads the
configuration at B, fetches the published records it lists and checks them with G's record step,
and takes the one contract chosen for (n, H) in `refs/temrax/choices`. The contract head comes from
the published contract store at B, by the chosen digest. The first step that fails refuses with
G's reason (`entry_stale`, `entry_refused`, `entry_unreadable`, `subject_parents`,
`subject_unreadable`, `head_unfetched`, `tree_differs`, `configuration_refused`,
`records_unfetched`, `records_refused`, `not_current`, `contract_unchosen`), and two different
choices for H, which the record check refuses first, `contract_ambiguous`; a chosen digest the
store lacks is `contract_unstored`, a store that cannot be read `contract_unreadable`. P then
writes nothing and answers `unplanned` with that reason, so V does not run and G judges verify
missing; P's reason stands in P's answer line. P and G resolve one group alike: one test runs both
on one world. P reads the entry once; the read before the result, the judgement and the stage 1b
store checks are G's. `--pull-request`, `--head` and `--contract` stay for toy runs with
`--repository` in place of `--remote`; given together with `--remote` they must name what P
resolved, else `subject_mismatch` names both. P runs no candidate code: it reads Git objects and
records through exact readers, with read permissions on contents and actions only, and costs one
queue read per group.

**The contract chain travels with the plan** (row M7.6f). V's checkout holds Q's objects and
nothing else, and V reads no records over the network: it has no token, and a second reader in an
untrusted job would be a second path (claim 11, [record 0009](../architecture/adr/0009-security-and-trust-boundaries.md), decision 1). So V's planning
finds no contract store, and `checkContract` refuses the bound head `contract_unauthorized`
(observed in the first merge group with a confirmation). The authorization therefore comes from P,
the trusted job, as the confirmation does:

- **P carries the chain.** P reads the published contract store at B through its exact reader
  (`readPublishedContracts`) and adds to its plan every revision of the bound head's package, the
  chain `checkContract` resolves, as contract-head records under the digest of their bytes. It adds
  no other record of the store. The bound head was carried before; its predecessors are new. No
  record kind and no schema change: the manifest names records by digest, within its 64.
- **V writes the chain before it plans.** V takes from the plan's records every version-2 contract
  head of the bound head's package, one per digest (a head given twice is one record). The bound head must be among them, and they must form the
  package's authorized chain under the base's approvers with the bound head as its latest
  revision; otherwise V refuses `plan_unreadable` before it runs anything. When the contract store
  the base's configuration names is absent from V's checkout, V writes the chain into it in
  revision order through the store's own writer (`storeContract`), never pushed. When it is present
  (a toy world shares one repository between P and V; in a run, candidate code may have made it),
  V writes nothing. Either way V reads the package's chain back through the store's reader and
  requires exactly the carried digests in revision order, else `plan_unreadable`. Then
  `planCandidate` and its `checkContract` run unchanged.
- **What a store in V's checkout can do.** Candidate code that runs in V before or during this step
  can only make V refuse, or confirm the head P authorized: G binds V's contract digest to P's plan
  and admits V's artifact only bound to it.
- **G is unchanged.** When V fails before a green record, G still answers with the artifact's binding
  (`artifact_plan_mismatch` and the like); naming V's own reason in G's report would need a field of
  V's manifest, a schema change, and is left for a later row.

**P's artifact.** Any job of the run can upload an artifact under P's prefix, V included. G takes
P's plan only from the artifact whose manifest has the digest P's job output names, and every
artifact with that manifest must carry exactly the records it names, each under the digest of its
bytes (`plan_missing`, `plan_unreadable`); a plan of another run, workflow, subject or pin is
`plan_foreign`. So V can withhold the plan, which leaves verify missing, but cannot change it.
G judges V with `judgeServerVerify` of `@temrax/gate`, then `judgeVerifyRun`: it derives the
scaffold and the server approval from P's plan and V's inventory, admits V's artifact bound to them,
and applies the confirmation once more on the server's scaffold. V's manifest is the CI record
`ci-verify-run`; G collects V's artifacts from its own run's list (`collectVerifyArtifacts`) and
admits them with `admitVerifyRun` of `@temrax/gate`, whose refusal codes name the first binding that
fails (artifact missing, ambiguous or unreadable; manifest unreadable; foreign run, attempt or
workflow; subject, pin or plan mismatch; obligations incomplete; evidence, receipt or green record
unbound). The case inventory V counts enters the scaffold and the server approval G derives, so it
is part of the residual; everything derived from it is checked. **The residual:** candidate code in
V can shape V's output within its job, so G trusts V's receipts only as far as V's isolation. That
is stated wherever claim 1 is claimed.

With the invocation chosen, no key exists that a workflow could reach; the list of workflows that
can reach a key, which a key-based design would have to audit, is not needed.

## Records in the run

G judges from records the launcher published before the enqueue: verdicts, role results,
acceptances and the whole contract chain, and in stage 1a also the contract the operator names. The
published form is an allow-listed projection whose fields the server can check, never digests
alone: the server must check binding and family policy itself (REQ-GATE-003, record 0011,
decision 8, claim 6). Completeness is the gate's own ([gate](gate.md), "No older approval over a newer
block"): whole growing stores, the highest round per role, and the tips read again before the
report. Row M7.2 proves a later blocking round at the same head, a superseded contract, a ref
outside the list and a record its reader refuses. REQ-SEC-008 applies to the whole publication
path: the pre-push hook checks what is pushed. The [published records](published-records.md) note
is the design of row M7.2: the allow-list, the store form, the projection check, the contract choice,
the reader in the run and the record tips.

**The published payload, for the owner's decision:**

| Record kind     | Fields published                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Objects a fetch reaches                                                                     | Consequence                                                                                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verdict         | repository, pull request, base and head; the view's hash and paths on either side; the digests of the diff, the request and the attachments; the omissions with item path and reason; the declared authors (kind, family, model); role and round; the profile requested, the profile used (ID, provider, family, model, effort) and the switches (kind, reason, from and to profile and billing); the router job ID and its result digest; read profile; `team` (always `null`); family mode; verdict line; finding counts | the commit chain of the verdict ref with every verdict ever stored, of every pull request   | Per pull request anyone can read which models are declared as authors and which model reviewed, on which billing route and fallback, with finding counts and the paths the review saw or did not see |
| Role result     | the same review parts; operation (`qa` or `role`) and domain state                                                                                                                                                                                                                                                                                                                                                                                                                                                         | the commit chain of the result ref, every pull request                                      | Per pull request anyone can read which QA and role checks ran, with which model, and their domain state                                                                                              |
| Acceptance      | approver account; repository; accepted head and tree; accepted surface IDs with their image digests; contract digest; time; provenance                                                                                                                                                                                                                                                                                                                                                                                     | the commit chain of the acceptance ref, every acceptance                                    | Per accepted surface anyone can read which approver account accepted which head and when. Approver account form: owner decision before stage 1b                                                      |
| Contract chain  | per revision: package, scope prefixes, risk tags, criteria with their tests, protective flag, surfaces (ID, mode, paths, baseline, criterion), revision, predecessor digest, authorizer (architect with a model profile ID, or approver account)                                                                                                                                                                                                                                                                           | the commit chain of the contract store with every revision of every package since its first | Per delivery package anyone can read what it promised to test, its risk tags and surfaces, and who authorized each revision                                                                          |
| Contract choice | repository, pull request, head, contract digest (stage 1a: the contract the operator names for the head)                                                                                                                                                                                                                                                                                                                                                                                                                   | the commit chain of the choice store, every choice of every pull request                    | Per pull request head anyone can read which contract the operator named                                                                                                                              |
| Gate decision   | decision, effect level, subject (repository, pull request, base, head, tree), input digests, required set, disclosures and reasons                                                                                                                                                                                                                                                                                                                                                                                         | no ref: the run's artifact and summary; the local decision ref stays local                  | Per queue run anyone can read the would-decision and its reasons, for 90 days                                                                                                                        |

Every record is published whole, with its `schemaVersion` and `kind`. Each commit of a chain
names the stores' fixed identity, the store's message and its write time, and nothing else
([published records](published-records.md)).

Once pushed to a public repository, an object can be copied by anyone and cannot be recalled by
moving the ref later. No record holds free text: finding texts, prompts and answers are not in any
record. Plan approvals and scaffolds come with the confirmation in stage 1b and are listed there.

**The model-name question.** The start text forbids model names in commits and platform texts.
Records are neither, by its wording. The owner decides:

- **(i)** the rule does not apply to records, and the payload above is disclosed; or
- **(ii)** it applies, and the projection carries the family, not the model.

**Recommendation: (i).** The server must reach the local gate's decision from the same inputs, and
the family rule reads models ([review assignment](review-assignment.md); [gate](gate.md), "The
judgement"): a used profile counts only when its provider, family and model equal an entry of the
role's list; `other-model` compares a review's model with the first review's; single-family mode
compares with the authors' models. Without the model the server can check the first only through
the profile ID, and the other two not at all. (ii) needs a projection record kind of its own, a
second reader with claim 8 at a new boundary, and a family check by profile ID with its own
evidence, and the local and the server decision would no longer rest on identical inputs.

**Where the records live.** Under `refs/temrax/*`, as today. Consequence (fact 12): any account
with write access can push, delete and replace them, and no ruleset covers them. In own use every
writer is the owner's account, so that the stores only grow rests on the writers' compare-and-set
and the pre-push hook, a property of the client: a [residual](#residuals). The run can detect part
of it (rows M7.2 and M7.6b): G records the store tips it read in its history, and a later run
refuses a tip that does not descend from the recorded one or whose chain drops an entry, as the
contract store's readers already do. Each judgement checks the tips it fetched against the donor's:
a recorded tip that is gone, does not descend, or whose tree lacks a file of the recorded tree
voids the run (`records_rewritten`). A namespace protected by a branch or tag ruleset is not open to
the configured refs, which may not lie below `heads/` or `tags/`
([verify contracts](verify-contracts.md), "Configuration version 4"); it would be a format change of
its own. Whether a ruleset can protect `refs/temrax/**` is an owner try, still open. If the owner
rejects public records, a private records repository would need a credential that G reads, which
the chosen invocation avoids, and it departs from REQ-TEAM-005: a requirement change of its own.

## History, retention and evidence import

**The index (stage 1b, row M7.6b).** For `node --test`, a scaffold's growth basis is its newest
green run with record, base plan and every receipt stored and complete, and a plan approval names up
to two basis scaffolds, `initial` and `previous` ([verify contracts](verify-contracts.md)). So the
run keeps its history **by package and scaffold digest**: per kept green run the scaffold, the base
plan, the green record and every step record with the dispatch its receipt names and, for a test
step, the cases its receipt shows. It is the record `history-index`, which also holds the record
tips the writing run read. It is not "the base's
artifact" and not "the nearest ancestor", either of which can be another package's run.

**The basis by package** (the architect's decision of 2026-12-11). A server scaffold binds the group
commit Q, so no confirmation can name it in advance: on the server the basis is chosen **by package**
from the donor's index, never by a named digest. The register's "last comparable plan approval and
the initial plan" (REQ-VERIFY-016) read, on the server, as the package's newest and oldest kept
entries, by finish time. The confirmation's named `initial` and `previous` are host scaffolds and are
not used on the server: the host's own growth check against them ran before the architect
confirmed. Each place checks against its own history. The residual: growth between the host's
confirmed run and a package's first server run is not compared; it is bounded by correspondence
(the same selection on the same tree, or a transfer without test impact) and by V's inventory
residual (H-9). The cases:

| Case    | Meaning                                                | Decided as                                              |
| ------- | ------------------------------------------------------ | ------------------------------------------------------- |
| found   | the donor's index holds kept entries of the package    | the oldest is `initial`, the newest `previous`          |
| first   | the donor's index holds no entry of the package        | this run sets the basis, as the first run of a scaffold |
| missing | there is no donor                                      | `missing`, decided by the approval's growth decision    |
| foreign | a chosen entry's scaffold binds another package        | `foreign`, as today                                     |
| expired | every entry of the package is older than the retention | as `missing`                                            |

A missing or expired basis is a fail-closed restart: after the index starts again (no donor, or a
gap longer than the retention) a growth decision `within` blocks, so the first run needs the
architect's growth word once. No other gap needs a new word.

**Growth before the start** (REQ-VERIFY-016), split as the code splits it:

- **P** chooses the donor and the basis and carries the basis in its plan artifact, never the
  donor's whole history: an index of the chosen entries only, with each entry's scaffold and base
  plan (`found`, `foreign`); an index without entries (`first`); nothing (`missing`, `expired`,
  which decide alike). The cases travel in the index, so at most five records travel whatever the
  plans' size, within the 64 records of P's manifest. P's answer names the donor and the case.
- **V** takes the same basis from what P carried; its server approval names it (`initial` and
  `previous` the chosen entries, or the scaffold itself with none). Its verify run checks growth
  before the first obligation on the listed cases and after the run for runners without a list mode
  (`node --test`). A growth the confirmation does not cover stops V before it runs anything.
- **G** chooses its donor again on its own and derives the same basis; another basis in V's approval
  is `artifact_plan_mismatch`. G then decides growth itself, the binding decision since V is
  untrusted: on V's reported inventory before the start, and on the cases V's step records show for
  every test step V ran after it. Zero to positive, the threshold, and the approval's decision at
  exactly the threshold hold as in the code; a missing basis refuses unless the decision is
  `approved`. A blocked growth is `growth_blocked`, which leaves `verify_missing`.

**Carried forward.** Each G run of stage 1b writes the whole index after its decision as the
artifact `temrax-history-<attempt>` of its own run. G carries the donor's entries still within
retention and the record tips it read, even without a plan or a verified join. With no donor the
index starts empty. G adds its own entry only when it judged V verified. Its manifest,
the record `ci-history-run`, names the run ID, the attempt, B and Q, the run's
`GITHUB_WORKFLOW_REF` and `GITHUB_WORKFLOW_SHA`, the index's digest and every record file, which
travel as `evidence/<sha256>`. A run whose group does not land leaves an index nobody takes, since a
donor's group commit must be the next run's B.
The next run takes the index only from a **donor run** for which every one of these holds:

- the event is `merge_group` and its head is the next run's own B;
- the run is a required run of this run's own required workflow: its workflow URL under
  `required_workflows` (fact 2) is the one this run's own entry at its group commit names;
- it belongs to this repository, and its path is the required path the active entry names;
- its source (workflow ref and commit, in the run object and the manifest alike) is what the active
  entry names, applied to that run. Under the branch pin that is the required path at
  `refs/heads/main` with the donor's own base, B's first parent; under a pin to a commit, that ref
  and commit;
- it is the latest attempt, and it succeeded;
- the artifact belongs to that run and attempt, and its manifest agrees with the run object on
  every field.

Another required workflow, a pull request stage run, a repository workflow or a shadow is never a
donor (fact 13). No identity transition is allowed: when the required path or the entry's source
changes (a rename, or a repoint), or B has no donor run, the index starts again and every basis is
`missing`.

**Retention.** Artifacts and logs expire after at most 90 days; the repository may set less. The
carry-forward keeps the index alive while landings come at least every 90 days; a longer gap makes
every entry `expired`. Run decisions and logs expire as well, so row M7.9 copies the evidence the
count needs into the evidence file, with run IDs, attempts and digests.

**From Q back to the delivery.** The pull request's `mergeCommit` is Q, and the queue entry read by
group commit names H and the pull request. The group branch name and the squash title are
diagnostics only. The observer binds a result to a delivery by its candidate, and a result of the
run names Q, so the import maps Q to the pull request and H by that route before the observer could
count it. The observer's predicate, and the start-text rules the gate replaces, change later in a
rule pull request of their own, once the replacement is evidenced.

## The enforcing paths behind `ci-gate`

`ci-gate` stays required and defined by the candidate, before and after the raise. The
[guard](../../packages/verify/src/guard.ts) recognises `.github`, the hooks, the pin record, the
configuration and the rule texts. The caller supplies the scripts that enforce its own rules.
This repository's **enforcing paths** include

- `.github/workflows/**` and `.githooks/**`, which the guard knows;
- `scripts/ci/**`, which plans, selects and holds `ci-gate` to its plan, and proves the queue rules;
- the launchers `scripts/pinned-review.ts` and `scripts/pinned-gate.ts`;
- the checked command `scripts/checked-gh.ts`;
- the wrapper `scripts/queue-gate/**`, and the other scripts a required review covers,
  `scripts/contract-head.ts` and `scripts/gh-guard.ts` (row M7.3b, for the wrapper's version 2).

For stage 1b the wrapper passes G the [`ENFORCING` list](../../scripts/queue-gate/v4/enforcing.ts)
from the workflow's commit through `--enforcing`. V's command line passes no `--enforcing`.
For V and confirmation the pinned source CLI loads `enforcing.ts` at the pin's commit by default.
Neither job reads the candidate's copy.

If the workflow adds a script to the list before the pin catches up, G is stricter when that
script changes alongside product code. Only G sees the script as a rule. If a required review
covers the script and it changes alongside another rule instead, V is stricter because it still
counts the script as product code. Removing a script reverses the roles. Raising the pin to a
commit with the workflow's list realigns the checks.

**One classification for verification and G (REQ-VERIFY-017).** `classifyChange` in
`@temrax/verify` gives rule and enforcing paths precedence. Of the remaining paths only those
covered by `review.required` at the base count as product code. Both sides compare each path
segment without case or trailing dots and spaces. A stack may classify a test or a document for
planning even when it needs no review. Such evidence can travel with a pin change.
`mixedChangeGuard(changed, layout, config, enforcing)` first checks the layout's form and exact
path set (`invalid_layout`, `layout_incomplete`).
`verify confirm` checks the predicted merge before counting cases. `admitPlan` checks the Git diff
again at run admission, including V. Both name the two sides on `mixed_change`. G reports them on
`mixed_rule_change` and continues its judgement.

**The mixed-change test (row M7.3b):** a group commit changing `scripts/ci/gate.ts` and a
package file is refused, naming both paths. Its twins pass: the same change of `scripts/ci/gate.ts`
alone, as a tool change, and the package change alone. Widening mandatory review to more paths is
the owner's decision and is not proposed here. The required check protects the merge path.

## The queue run of `temrax gate`

Row M7.3b builds the command that the wrapper first started from the pinned tool in version 2
(row M7.4).
Once that version uses it, it is frozen.

```text
temrax gate queue-run --remote <url> --repository-name <owner/name> --base <B> --group <Q>
  --run <id> --attempt <n> --enforcing <prefix>... --out <folder> --gh <file> [--git <file>]
  [--history-out <folder> --workflow-ref <ref> --workflow-sha <commit>
   --pin-tag <pin-n> --pin-commit <commit>
   [--plan-digest <sha256> [--part-digest <index>:<sha256>...]]]
```

- `--remote` is the repository's https URL without credentials (a full path in tests). Q with its
  history, B among it, H and the published records are fetched from it over the records' transport
  into a bare repository of the command's own, which it removes at the end. The command reads no
  other repository, the wrapper's checkout included.
- The pull request and H come from the queue entry, never from an option. There is no `--green`
  and no `--contract`: in stage 1a verify is absent (`verify_missing`), and in stage 1b G collects
  V's artifact by run and attempt.
- Stage 1b takes the run's workflow ref, workflow commit, pin tag and pin commit together with
  `--history-out`, a new folder for the history artifact. Without this set, G runs stage 1a.
  When P planned, add `--plan-digest` from P's job output and each `--part-digest` in index
  order for a version 2 plan. Without a plan digest, G refuses part digests, skips collection
  of P and V and leaves verify missing.
- `--enforcing` names the [enforcing paths](#the-enforcing-paths-behind-ci-gate), which live with
  the wrapper at the workflow's commit. A prefix that ends in `/` covers its folder and every path
  below it; any other prefix covers exactly one path. Both are compared folded, as the guard
  compares its rule paths.
- The output folder `<out>` must not exist. The command writes its files into a new folder beside
  it and renames that folder to `<out>`, so the output appears whole or not at all; the line on
  standard output follows it:
  - one JSON line on standard output, and the same line in `<out>/queue-run.json`; in stage 1b
    its `verify` names G's judgement of V (`verified` with the green record, `failed` with the
    part index for a version 2 run, `growth_blocked` with the reason,
    `refused` with the code, or `confirmation_stale` with the condition), `null` without one;
  - the report for the job summary in `<out>/report.md`;
  - when the run reports a decision, the decision record's canonical text in `<out>/decision.json`.

  The wrapper appends the report to the summary and keeps the folder as the run's artifact.

- The line and the report name each record whose validity is unknown, as `views`, in closed
  fields only. These places are public (the run's artifact and job summary; the local line is
  copied into pull request texts), so no free text of a failure (a Git message, a helper's
  output, an error message) is kept or written; a value off its list is `other`:
  - the record, its pair, and the step that failed: `view`, `base_changes` or `head_changes`;
  - the cause: `git_read_failed`, `end_unconfirmed`, `view_refused`, `git_failed` (a Git read
    of the composition) or `unknown`;
  - the class: the reader's state (`not_started`, `end_unconfirmed`, `output_unreadable`),
    `output_incomplete` (the supervisor confirmed the reader's end but not its whole output), a
    class of Git's first error line by known patterns (`object_missing`, `bad_revision`,
    `not_a_repository`, `permission_denied`, `timeout`, `program_missing`), `helper_failed`, a
    reason of the view builder's refusal (`too_many_entries`, `tree_too_deep`,
    `invalid_object_ids`, `invalid_patterns`, `objects_unreadable`, `over_size_limit`,
    `unknown_view`, `object_invalid`), verify's refusal code, or `other`;
  - the Git command of the reader that failed (`rev-list`, `cat-file`, `diff`), or none;
  - the supervisor's helper failure, or none: its call, its program by file name from a fixed list
    (`git`, `keeper`, `cc`, `node`, `python`, with `.exe` on Windows), Node's error code from a
    fixed list (`ENOENT`, `EACCES`, `EPERM`, `ETIMEDOUT`, …), the exit status as a number and the
    signal.

  The classifier reads the free text only in memory; the gate checks every field against its list
  again. A view explains a `validity_unknown`; the decision and its record do not change with it.

**The steps.** Each step's reason ends the run, except the mixed change.

1. Q is fetched with its history, and Q and B are commits with Q's only parent B
   (`subject_unreadable`, `subject_parents`).
2. Subject check 5, the first read of the entry (`groupEntry`): a stale, refused or unreadable
   entry reports nothing (`entry_stale`, `entry_refused`, `entry_unreadable`).
3. H is fetched (`head_unfetched`). Subject check 6: a conflict, or a merge tree of B and H other
   than T, ends the run with `tree_differs`, naming both trees.
4. The base configuration is read (`configuration_refused`).
5. The change's content: the rule side (the guard's rule paths and the enforcing paths), product
   code, and the kind. A change with both is `mixed_rule_change`, which blocks, and the run judges
   on.
6. The judgement, at most three times:
   - The published refs are fetched into refs the repository does not hold yet, and checked
     (`records_unfetched`, `records_refused`).
   - The contract choice for (repository, pull request, H) gives the contract (`contract_unchosen`).
   - The local gate's composition judges B, H and Q with that contract and no green record
     (`gate_refused`).
   - The remote's tips are listed again. If one moved, the run judges again; after three
     judgements without still tips it ends with `not_current`.
   - In stage 1b, before the first judgement: G's judgement of V for the bound subject (below).
     When it is `verified`, the composition takes V's green record as its verify input in place of
     a green record and its recheck; the decision record names it. Otherwise verify is missing.
7. The second read of the entry, bound to the first read's entry and head. Anything but a current
   entry withholds the decision. A group that landed in the meantime keeps it (`entry_landed`);
   this happens only while the required workflow is a repository workflow (stage 1a).

**The outcome.**

- Every reason but `mixed_rule_change` voids the run: `void`, exit 2, and no binding decision.
- Otherwise the run is `blocked`, exit 1, when it found a mixed change or the decision is `block`
  or `would-block`.
- It is `passed`, exit 0, when the decision is `merge` or `would-merge`.
- A refused command line exits 3, a failure of the command 4.

In `observing` the wrapper passes whatever the command answers; under `required` it passes only
exit 0. A void run of a stale group is red there. That costs nothing: the platform drops that group
anyway (facts 6 and 7).

**The contract.** The run reads the contract that the operator chose for H from the published
choices. The gate reads its head from the approval store, else from the contract store, and judges
it with the same check as before ([gate](gate.md), "The composition"). The local gate does the
same, so a head stored only in the contract store is no longer `contract_unknown` there either. The
run never reads a local decision: the decision store is neither published nor fetched.

**Comparing.** The decision record holds no Q and no time. So identical inputs give the local
decision and the run's decision the same record and digest: B, H, T, the configuration, the
contract and the records. The shadow (row M7.4) compares the digests. It also compares, reason by
reason, against the outcome written before the enqueue: the decision, and each reason's code and
role, never computed by gate code.

**Trust boundaries.**

- External, read exactly:
  - the options;
  - the queue answer, through the adapter's reader;
  - the remote's listing and the fetched objects, over the one transport, with object checks;
  - the published stores, through their exact readers, with their history;
  - the configuration at B.

  Q is read as Git data only: it is never checked out and never run.

- Internal, trusted and out of scope: values between Temrax modules, such as the adapter's answer,
  the judgement and the views.

## Claim case map

Each case is a refusal with its expected reason and a permitted twin. Stage 1a cases are would-cases
with the expected outcome written before the enqueue; in stage 1a every decision also carries
`verify_missing`, so claim 1 is evidenced only after stage 1b.

| Claim                              | Refusal                                                                                                                                                                             | Permitted twin                                                                                   | Stage and row   |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------- |
| 1, judged in the run               | a missing verdict (`assignment_missing`); a later blocking round at the same head beside an earlier approval (`changes_requested`); a superseded contract (`contract_unauthorized`) | all records present and effective: would-merge                                                   | 1a, M7.2, M7.3b |
| 1, verify in the run               | green on another tree (`verify_stale`); a green record bound to another contract (`verify_contract_mismatch`); a failed server verify (`verify_missing`)                            | a green, rechecked record of the confirmed plan                                                  | 1b, M7.6        |
| 2, team part                       | candidate, base or profile changed after the confirmation (`confirmation_stale`); an unbound green run; a confirmation for another head                                             | the bound confirmation for the same tree starts                                                  | 1b, M7.5        |
| 2, two contracts                   | changed paths outside the named contract's scope                                                                                                                                    | one delivery package within its scope                                                            | 1b, M7.5        |
| 11, team part                      | a candidate editing `ci.yml`, `scripts/ci/*`, the required file or the gate: `main`'s file runs, the check is unchanged (facts 1 and 4)                                             | a rule pull request changing the required file applies from the next group                       | 1a, M7.1        |
| 11, rules and plugins              | a candidate changing a selection rule or plugin does not qualify itself                                                                                                             | trusted rules and plugins perform the check                                                      | 1b, M7.5        |
| 12, queue part                     | a moved head or a replaced entry, and a reformed queue with two waiting pull requests whose leader fails: the stale group's run reports nothing                                     | the new group is judged on its own subject                                                       | 1a, M7.3b       |
| 12, verdicts and base moves        | a base move inside a verdict's view (`record_stale`)                                                                                                                                | a base move outside the view keeps the verdict effective                                         | 1a, M7.3b       |
| 12, only the required run reports  | a same-name job or status of the candidate does not satisfy the rule (fact 4)                                                                                                       | the required run's check satisfies it                                                            | 1a, M7.1        |
| 12, the narrow `doctor` check      | a required workflow not bound to its source, a missing queue, a bypass or a direct path to `main` is an error                                                                       | the configured rule set passes                                                                   | 1a, M7.3d       |
| Recovery (record 0016, decision 8) | in the run the gate throws, blocks everything, or meets an unknown pin: the delivery stays blocked                                                                                  | the rule pull request returning to the preceding pin passes; without a good pin it stays blocked | 1b, M7.9, M7.10 |

**Deferred, not in cut 1:** claim 12 without a queue (REQ-GATE-017); the real GitHub team case with
a second account; concurrent deliveries beyond two waiting pull requests at group size 1; groups of
more than one pull request (refused); claim 2's approval from the implementer's session, whose
origin stays a text rule; the `team` preset and VCS accounts in records; the general `doctor` and the
rest of the capability matrix; the verdict effect level.

## The count

Before any count: one combined count of five pull requests at exactly `pin-11`, plus the independent
probes ([record 0016](../architecture/adr/0016-self-hosting-and-stages.md), decision 7). A pull
request counts when, for the same subject (B, H, Q):

- V's verdict equals that of the full, independent `ci.yml` suite on Q: passed with green, failed
  with red;
- G's decision equals the expected outcome written before the enqueue from the list of records,
  never computed by gate code, and fits what the queue did;
- reasons are compared one by one: `verify_missing` locally and `verify_observing` in the run are
  left out; staleness and a contract mismatch stay decisive; a failed server verify gives
  `verify_missing` there too;
- over the count and the probes, passed, failed, blocked, absent and a moved base each occur.

A disagreement counts for nothing and is explained before the next pull request. The time measure
of five deliveries before and after a control runs in the same period: one documentation, one
product and one repair delivery, with re-runs, runner minutes and time to merge.

## Requirement map

| Requirement           | What cut 1 delivers                                                                                                                                             | Rows              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| REQ-GATE-009          | kept: the local gate runs, and is preliminary where the queue gate is `required`                                                                                | M7.0, M7.7        |
| REQ-GATE-010          | in part: the check in the run on the own queue path; the local gate preliminary; the `team` preset later                                                        | M7.3, M7.7, M7.11 |
| REQ-GATE-011          | in part: only the required run reports, bound to base, head and group commit; candidate code in V runs without publication rights, with the residual trust in V | M7.1, M7.3, M7.6  |
| REQ-GATE-012          | in part: the merge through the platform queue, P and G reading the subject from the queue entry alike; team cases later                                         | M7.3, M7.6e       |
| REQ-GATE-013          | in part: published records checked in the run; accounts later                                                                                                   | M7.2, M7.3        |
| REQ-GATE-015          | for this repository only with two full-check pins and the live repair pair                                                                                      | M7.3c, M7.10      |
| REQ-VERIFY-019        | in part: groups of one pull request, one contract per pull request, two contracts refused, in P as in G                                                         | M7.5, M7.6e       |
| REQ-VERIFY-020        | in part: the queue path, as written                                                                                                                             | M7.5              |
| REQ-VERIFY-024        | in part: the record and its binding; the origin outside the implementer's session stays a text rule                                                             | M7.5              |
| REQ-VCS-002           | in part: real GitHub queue runs in own use; the case with a second account later                                                                                | M7.1 to M7.10     |
| REQ-VCS-005           | in part: the GitHub row for queue, required workflow with its source and check with its commit; the narrow `doctor`                                             | M7.3              |
| REQ-TEAM-002          | in part: an effective gate in the run, selected by protected configuration; the team switch later                                                               | M7.1, M7.11       |
| REQ-TEAM-003          | in part: an ineffective required workflow, a direct path, a missing queue                                                                                       | M7.3d             |
| REQ-TEAM-005          | in part: gate and verify inputs in refs and CI results; the table of host state                                                                                 | M7.0, M7.2, M7.6  |
| REQ-TEAM-006          | in part: plan and gate raised; the verdict effect level deferred                                                                                                | M7.11             |
| REQ-PROD-010, claim 1 | the merge guarantee as mechanics in own use, with the residuals                                                                                                 | M7.10, M7.11      |

**Readings, with no change of meaning.** The "designated CI identity" of REQ-GATE-011 and the "same
protected CI identity" of REQ-GATE-015 are the run the protected rule requires, from its protected
source: a same-name job or status of the candidate does not satisfy it (fact 4), and no App is
involved. Record 0011, decision 4, reads as above. **Rule pull requests that may be needed, none
proposed here:**

- an amendment of REQ-VERIFY-024 before row M7.5, if the owner does not admit the correspondence
  rule of "same tree, other commit";
- a relaxation of the transfer (record 0011, decision 7, REQ-VERIFY-020, claims 2 and 12);
- a change of REQ-TEAM-005, if the records go private;
- a protected namespace for the records, which is a format change.

## Residuals

They enter the published guarantee table at the raise.

- The contract choice rests with the architect role, bound in the confirmation, one package per
  pull request; with the scope `repository` the scope check is empty.
- A verdict's author set is declared; that it is true is a text rule
  ([governance records](governance-records.md)).
- Candidate code and verify share V without a sandbox; G trusts V's receipts only as far as V's
  isolation.
- That the person at `temrax gate accept` is the approver is a text rule.
- Every agent acts under the owner's administrator account, which can change the rulesets and the
  record refs; that the stores only grow is a client property, detected in part by the run.
- The candidate defines `ci-gate`, which remains required.
- The owner's repoint or removal of the rule entry lowers the protection while it lasts and lies
  outside the merge guarantee.
- The would-run check cannot exclude a wrapper failure that shows only at run time; its way back is
  the owner's repoint.
- The approver account form is an owner decision before stage 1b.
