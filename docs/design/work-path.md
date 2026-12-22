# One worker turn

M1.W3 adds a writing path beside `dispatch`. A caller supplies a repository, full base
commit, linked worktree, delivery, role and private brief. Each invocation owns one job,
one profile and at most one subscription attempt. Continuing means starting a fresh job
with the previous conversation and a new brief. There is no live message channel. The
caller can stop a job, inspect its files and continue later.

## Admission

The CLI reads the project from the named base in the named repository. Configuration
version 7 selects an eligible assignment from `work.roles`, its first profile, the turn
deadline and the project concurrency bound. No installation override, review qualification,
fallback, API key or billing switch can grant work. The router checks the provider's
release for `work` before starting even a login check. The release must cover the candidate.
The worker sees a live tree. Each writer refuses project or provider exclusions,
custom secret patterns and partial tool lists that it cannot enforce in that tree.
The prompt check covers secret patterns and raw diffs. Only the brief's UTF-8
text goes to standard input. The private input and output locations stay outside both
writable roots.

Roles listed in `work.roles` are reserved for `work`. Both read operations of `route`
and `review run` refuse them with `role_unassigned`, even with an explicit family policy.
With `--config-dir`, a reservation in either the installation or the base suffices.
Other roles may share the profile. The review check in `doctor` counts only read roles.

Each row below changes one fact of an admitted turn. Every row must produce zero client
starts. Restoring that fact must admit one turn.

| Changed fact                                                         | Decision                    |
| -------------------------------------------------------------------- | --------------------------- |
| Project release absent                                               | `provider_data_missing`     |
| Provider absent or released only for review                          | `provider_data_unreleased`  |
| Personal allowance absent, for another provider or on CI             | `subscription_not_personal` |
| Adapter lacks write, a native location or confirmed end              | `route_unsupported`         |
| Main checkout, unregistered tree or foreign repository               | `worktree_invalid`          |
| Detached head or branch outside the selected client's namespace      | `branch_invalid`            |
| Base is missing or outside the history of the current head           | `base_unrelated`            |
| The base commit has no readable project configuration                | `config_refused`            |
| The selected Git executable resolves inside the worker tree          | `invalid_request`           |
| Git selects another hooks folder, or a hook cannot run               | `hooks_invalid`             |
| Trusted project files differ from the base                           | `project_files_changed`     |
| Same physical worktree already held, including through an alias      | `worktree_busy`             |
| All project slots held by active turns or pending recovery           | `work_limit`                |
| Version 6 or role absent from the project's work roles               | `role_unassigned`           |
| Unknown conversation or a change of tree, branch, delivery or client | `continuation_invalid`      |
| Model or effort cannot identify an attempt in the result             | `invalid_request`           |

The repository's first worktree identifies the main checkout. Match Git's NUL-delimited
registration against the worktree root, common Git directory, symbolic branch and actual
head. Resolve the Git executable outside the worker tree before reading the base.
Ask Git for ancestry with replacement objects disabled. The expected hooks live in
the main checkout's `.githooks`. Compare directories by filesystem identity, check all
configured values and the effective path, and require executable entries as in
`bootstrap-hooks.ts --check`. The tool never repairs a checkout.

The selected client owns its branch prefix. Codex uses `codex/` and Antigravity uses
`antigravity/`. Before granting project trust, compare the root files `AGENTS.md`,
`AGENTS.override.md` and `GEMINI.md` and everything under the root directories `.codex`,
`.agents`, `.gemini`, `.agent`, `_agents` and `_agent` with the base. Match
these names case-insensitively on every platform. Check the branch head, index and
working copy separately. Reject additions, edits and deletions, including untracked
and ignored files. Require ordinary tracked files with no hidden index changes.
The comparison cannot establish the behaviour of a hook or of programs it invokes.

## Execution and recovery

Keep the lock, project slots and conversation index in `temrax/work/v1` below Git's
common directory. Check that directory against the registered tree before starting.
Exclusive directory creation keyed by the tree's device and file number serializes starts
across processes even with different homes, job IDs and spellings of the tree. Hold the
lock through the final Git inspection. Job files stay in the CLI's private state directory.
A job has a fresh UUID, its own supervisor records, an empty scratch directory and private
outputs. Git's starting head is the checkpoint. A continuation can repair a partial turn
in that same package tree, including staged changes left by a hook refusal. The caller
must dedicate the tree to the package. All pending changes there belong to the turn.

After the tree check, reserve one of `work.maxConcurrentTurns` numbered slots by
exclusive directory creation. The common Git directory's device and file number
identify the project across linked trees. Keep the job's name in the slot and its
slot reference in the tree lock. An uncertain end retains both reservations. Only
the same recovery proof releases them. With one slot freed another tree can start.

Index a new conversation once by a digest of the UUID the client returned.
The index leads to the originating job. Its empty marker binds the conversation to
the physical project and tree, full branch ref, delivery, client channel, executable
and subscription home by digest. Before login, match the new turn against that
marker under the tree lock. A continuation cannot supply or replace the original
binding. A stopped turn can leave a conversation for a repair.

The native supervisor runs Git and the client. Pass the deadline to the keeper and cancel
the tree on interruption. A signal, CLI exit or closed output alone cannot authorize a
commit. Wait for the supervisor's end proof. An uncertain end produces `end_unconfirmed`
and hands the lock to recovery. Only `reap` for that job's native directory can release
it after terminal proof. The handoff identifies the original job directory by device and
file number. Run `temrax route reap --job <uuid> --worktree <path>` from the same home for that
handoff. A missing record, another job ID and a still-running tree cannot
release it. An interrupted coordinator that left no handoff needs operator inspection.
Never reclaim by age.

`temrax route status --job <uuid>` reads only private progress markers. It reports state,
elapsed milliseconds, the number of completed items, tokens reported so far (unknown
until supplied), and the last event kind from a fixed list. An unknown kind becomes
`other`. No event payload, paths, conversation, answer, command, error or brief appear
here. The markers are empty filesystem entries in a versioned layout. No client event
log or new interchange document is needed. Observation of progress has no authority to
prove an end or change a result.

## Native writing profiles

### Codex

Use the dedicated subscription home and check login before inference. Run `codex exec`
in the tree. Give the exact worktree command-line trust, enable project hooks and allow
normal project instructions including `AGENTS.md`. Request read-only access to the
literal project paths above. The profile can restrict an existing path. It cannot
guarantee that a missing path stays absent or that another spelling is covered during
the turn. The checks at admission and before commit enforce the base comparison even
when the profile cannot prevent a write. A rule pull request that changes this layer
needs a direct worker session. Keep approvals at `never`, web search
off, and network disabled in the permission profile. Grant writes only in this tree and
the job's scratch directory, minimal runtime reads and the configured denials including
Git metadata and credentials. Keep the review builder read-only and untrusted. Project
instructions and hooks are executable configuration. A live rollout must verify their
provenance and confinement before relying on this profile.

Read the JSON event stream by structure. The first `thread.started` supplies a UUID.
Use that exact ID for `exec resume` and require it back. Check the session evidence for
model and effort. Take the last completed agent message for the private answer file and
the turn summary for usage. A missing completion, malformed stream or mismatched evidence
blocks technical success. A stub demonstrates arguments, resumption, event handling and
the supervision boundary. Only a live qualification can demonstrate what the installed
client loads and which operations the platform sandbox enforces.

### Antigravity

Use `--agy` for a Google profile. A project may reserve `work-agy` for high effort and
`work-agy-xhigh` for extra-high effort. The role's first profile selects the model and
effort. The two supported families both allow low, medium and high. Only Neon permits
extra-high. The router selects one exact, level-qualified slug before checking login.
A review release alone grants no writing access.

Check the personal subscription with `agy login --status`. Start one supervised
`agy -p` in the worktree with a JSON message on standard input, sandboxed edits,
slash commands disabled and a per-job settings file. Use the plan with no provider
override and no extra credits. The settings select `proceed-in-sandbox`, enable the
terminal sandbox, disable non-workspace access and deny URL and MCP tools.
This requires a trusted host, account, client installation and user-level configuration.
Project hooks can run code. Git checks detect changes to protected files at the
checkpoints and cannot prevent a transient edit between them.

**Read limits.** Each configured deny path becomes a literal `read_file` rule.
Reject patterns and paths that cannot be expressed on this host. These rules do
not constrain shell reads or searches. Names matching `.env*`, `*.pem`, `*.key`
or `id_*` outside those listed paths can remain readable. A sandboxed command
can read every folder outside the user profile that the account can read.
The project must accept these limits before releasing work. Interactive app modes
have separate permissions and supply no routed usage record.

Require the selected slug, working directory and permission mode in the first event.
Bind step updates and the single final result to that conversation. A denied action,
tool error or diagnostic on standard error blocks the commit even on exit zero.
Keep measured usage on a denial. Only the final cumulative result supplies counters.
Count cache reads once in total input and thinking once in output. The subscription
estimate uses the same upper rate for fresh input as a review.

Bind the model, effort and literal rules to the originating job as well. Consume the
private counter snapshot before a continuation. Require the same UUID and exactly
one new turn, then subtract the preceding counters individually. Missing or decreasing
counters, an interrupted continuation or an uncertain end require a fresh session.
Only a confirmed successful client run supplies the next snapshot.

### Stops

A stop before launch gives `aborted` and an expired deadline gives `deadline`, including
during Git inspection and after login. A start exception before supervisor reservation
gives `launch_failed` and releases both the tree lock and the project slot. These
refusals and a failed login produce no subscription attempt, result or job record.
After reservation a start exception carries a ticket. Request cancellation and retain
both reservations for recovery under `end_unconfirmed`. A crash after launch blocks
the attempt and retains any measured usage and conversation.

The login check can pass before a later credential refresh fails. A rejected login
check gives `authentication_failed`. After launch, the JSON events `error` and
`turn.failed` supply only a message. Its wording cannot distinguish a revoked login
from another client failure. Keep the attempt with `invalid_response` and report
`reason: client_error_unclassified` in the CLI summary without the message. A stream
ending without either an error or a completion gives `reason: turn_incomplete`.

## Saving and reporting

On a completed, confirmed attempt, check the same tree, branch, head and hooks again.
Repeat the case-insensitive project file comparison before staging. A difference blocks
the result with `project_files_changed` and leaves the files and index untouched. Otherwise
stage additions, edits and deletions. Check the staged project files against the base
once more before committing. Commit once with the main checkout's hooks, skipping
an empty diff. A failed commit gives `commit_refused`. Keep the index and files and write
the hook's finding lines to a separate private file. A stopped attempt leaves its changes
in place. If saving throws after a confirmed end, a separate bounded status read
observes the final head and cleanliness even after cancellation. No worker turn pushes,
manages a pull request, starts a review or submits a merge.

The result writer uses version 2 only for `work`. Record the delivery, base, observed final
head and cleanliness, conversation, one attempt, usage, catalog and API equivalent. The
subscription charge stays unknown. Reject an unrepresentable model or effort before
launch. Never substitute unchecked client text for those fields. An invalid conversation
becomes null with a blocked result. Preserve measured usage even on that path. Validate
the serialized result and keep the existing digest-bound job record beside it. A refusal
before an attempt has no invented attempt. The brief ends with the form of the state.
Read the state as for `role`: from the first line, or with its label directly below an opening
heading. A technical failure forces both states to `blocked`. A finished turn
can itself report `owner_needed` or `blocked`.

Run `temrax route --operation work --repository <path> --base <commit> --worktree <path>
--role <role> --delivery <id> --prompt-file <file>` with either `--codex <executable>` or `--agy <executable>`. Use
absolute paths. Optional `--git` selects Git. Only Codex accepts `--codex-home`. Its default
subscription home is the native review home under `.temrax/codex-native`. Pass
`--conversation <uuid>` to resume. The job ID goes to standard error at startup for
status reads. Interrupt the command to cancel the supervised tree. Standard output
has one JSON summary. By default the private job directory holds `result.json`,
`job-record.json` and the answer. Use `--result <file>` to place the result and
record together elsewhere and `--answer <file>` to request a copy of the answer.
The empty `started` and `ended` entries in `work/v1/jobs/<job>` retain their own
modification times independently of progress, results and recovery.
