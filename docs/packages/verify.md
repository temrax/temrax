For contributors and integrators reading `@temrax/verify` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/verify

Verification in the Evidence context: the base plan, impact selection over the stack adapter's
answers and a test graph, the binding of a verification plan, plan approval as a Git object, the
start rule for an approved plan, checker provenance, the mixed-change guard and the execution of an
admitted plan with its journal, reuse, case counts, whole verification runs with their green record
and result, the recheck, the marker store and the aggregate run. Dependency table row 8: it depends
on `@temrax/schema`, `@temrax/core`, `@temrax/supervisor` and `@temrax/slots` (processes and slots
only through their public entries). The `verify` command builds on it.

The records are those of `@temrax/schema/verify` (version 1); see
[the design note](../design/verify-contracts.md).

## Canonical records

Every record this package writes or names by digest is its canonical text: JSON with object keys
sorted by UTF-16 code units, arrays in order, no white space, strings as `JSON.stringify` writes
them, integers only. `canonicalText(record)` gives it, `recordDigest(record)` is the SHA-256 of its
UTF-8 bytes. `readCanonicalRecord(text, kind)` reads a record with the schema reader and then
requires the text to be canonical: a reader refusal is `invalid_plan`, a readable but differently
written text is `forged_record` (its digest would name other bytes).

## Base plan (REQ-VERIFY-001, REQ-NFR-003)

`basePlan(input)` is a pure function: no file, process, clock or randomness. Its input is the base
commit, the digest of the base's configuration text with the unknown policy read from it
(`verify.unknown`), the stack adapter's name and version, the changed paths, the unmapped paths and
the adapter's groups with their step drafts (steps without `id`). Identical inputs give
byte-identical records, in any order of the changed paths, unmapped paths, groups and steps.

- Each step's `id` is `stepIdentity` of its draft; a step is listed once even when several groups
  hold it; two drafts with the same identity must be equal in every field.
- A group is fixed exactly when it holds a fixed step (the adapter cannot place a fixed step in a
  group that an approval could exclude).
- Changed and unmapped paths are sorted and must not repeat; unmapped paths lie within the changed
  ones; any unmapped path makes `selection` `unknown`.
- Groups are sorted by name and must not repeat; a group's steps and the plan's steps are sorted by
  `id`.
- The result is read back through the schema reader: whatever the reader refuses (an argument
  outside the grammar, an unsorted list, a group without steps, an unknown field) is `invalid_plan`.

`planScaffold({ binding, basePlan, inventory })` gives the scaffold: the base plan's groups with
their members (the sorted union of their steps' members), fixed flags and steps, the binding (whose
`basePlan` and `base` must be the base plan's) and the case inventory with its kinds and groups
sorted. It is pure and read back through the schema reader as well.

`mandatoryGroups(basePlan, contract)` names the groups no approval may exclude (REQ-VERIFY-005):
`fixed` for a fixed group; else `risk` for a group with a step whose `risks` include a risk class the
contract head names; else, while the selection is `unknown`, `unknown` for every group (the broad
run).

## Planning a change (REQ-VERIFY-002, REQ-VERIFY-003, claim 4)

`planChange(input)` asks the stack adapter and builds the base plan of a change. Its input is the
stack adapter (`StackAdapter` of `@temrax/core/evidence`, bound to the candidate's tree), the base
commit, the bound tree's object ID (`tree`) and every path in that tree (`treePaths`, as Git lists
the tree recursively), the changed paths between base and candidate, the base's configuration
digest and unknown policy, the environment profile digest, the contract head and the test graphs
(`graphs`: the graph sources of the runners that have one, and the graph cache or `null`). It
answers `planned` with the base plan and the selection, or `blocked` with a reason and the
unknown paths. In this order:

1. `describe`. A refused or invalid answer is `blocked` `adapter_refused`. Its fixed steps form
   the group `fixed`, each step marked fixed whatever the answer said.
2. `affected` of the changed paths. A refused or invalid answer is `blocked` `adapter_refused`
   (the selection is `UNKNOWN` with every changed path unknown; there is nothing to run broadly).
3. `steps` of the answer's groups with all their members (the whole groups). A refused or invalid
   answer is `blocked` `adapter_refused`; so is an answer in which a requested group has no step,
   a step names a group that was not requested, or a group's test steps together do not hold every
   member that was requested for it (an adapter that drops a test cannot plan).
4. The groups that must stay whole: a group whose steps hold a fixed step, a step with a risk
   class the contract head names (REQ-VERIFY-005), or a step that is no test step (a build or
   static check no graph speaks for). And the runner of each group: the one runner
   all its test steps name, or `null` when it has no test step or test steps of several runners.
5. The test graphs, only when a path changed and the `affected` answer names no unknown path:
   `graphFor` for each graph source (below), keyed by the tree, the source's runner and version,
   the adapter's name and version, the configuration digest and the profile digest. A source whose
   runner `describe` does not name is not asked (it has no group to narrow); a source whose runner
   `describe` names with another version is not asked and counts as `failed` `foreign_graph`.
6. `selectImpact` (below). A `blocked` selection is the answer.
7. On an `unknown` selection, the broad run: `affected` of every path of the tree (every test is
   then itself changed, so the answer names the whole suite). A refused or invalid answer, or one
   that names an affected test no group holds, is `blocked` `adapter_refused`; then an answer
   without a group is `blocked` `selection_unknown`; then one whose groups do not hold every member
   that the change's answer named is `blocked` `adapter_refused`; then its `steps` are asked and
   checked as in step 3 (a failure is `blocked` `adapter_refused`). The broad run plans both
   answers whole: every group of either, with the members of both and every step of both (each step
   once, by identity; where both name one identity the broad answer's draft is kept, and two drafts
   of one identity that differ in anything but the display label are `blocked` `adapter_refused`),
   so no step of the change's answer (a fixed, risk or other step) is lost or weakened by a broad
   answer; these groups replace the selection's groups (`whole` names them all).
8. Else `steps` again, only for the groups the selection narrowed, with their selected members. A
   refused or invalid answer, one that fails the checks of step 3, or one in which a narrowed group's
   test steps name another runner than the one whose graph narrowed it, keeps those groups whole
   with the steps of step 3: a narrower plan is never forced on the adapter.
9. `basePlan` of the base, the configuration, the adapter's name and version, the changed paths,
   the selection's unknown paths and the groups (`fixed` first, then the selected groups with
   their steps).

Anything the base plan refuses is thrown as `invalid_plan`, as there.

`selectImpact(input)` is the selection itself, a pure function. Its input is the changed paths,
the tree's paths (`treePaths`), the `affected` result (answered, refused or invalid), the graph
lookups (`graphs`), the contract head, the groups that must stay whole (`whole`) and the runner of
each group (`runners`: group name to runner, or `null`; a group it does not name has `null`). The
first rule that applies decides:

1. **The adapter could not answer** (`affected` refused or invalid), or its answer names an
   affected test (`tests`) that no group holds: `blocked` `adapter_refused`, every changed path
   unknown.
2. **A criterion test no group holds:** a test of a criterion of the contract head that is a
   member of no group of the answer is `blocked` `uncovered` with those tests (`tests`, sorted):
   the mandatory set cannot run.
3. **Unmapped paths** (the answer's `unknown` is not empty): selection `unknown`, reason
   `unmapped`, those paths unknown, every group of the answer whole.
4. **A graph failed** (any lookup `failed`) while a path changed: selection `unknown`, reason
   `graph_failed`, every changed path unknown, every group whole.
5. **Never an empty selection on unknown:** an `unknown` selection (rule 3 or 4) whose answer has
   no group is `blocked` `selection_unknown` with its unknown paths.
6. Otherwise the selection is `complete`. Each group is narrowed only by the graphs found of its
   own runner (its runner's graphs), and only when all of these hold: the group is not in `whole`
   and its runner is not `null`; at least one graph of its runner was found; at least one path
   changed; no changed path is among the `configuration` paths of its runner's graphs; and every
   changed path is reached by a test of its runner's graphs (it is one of their tests, or a module
   one of their tests reaches; a changed path no test of theirs reaches could reach a test some
   other way). A narrowed group keeps each member that:
   - changed itself;
   - is a test of a criterion of the contract head;
   - is not a test of its runner's graphs (they cannot speak for it);
   - reaches a changed path through the imports of its runner's graphs (a test reaches itself and,
     transitively, every module its modules import);
   - reaches an open module, or a module that is not one of the tree's paths (an ignored or built
     file, which a change of its sources would not name).

   A group that loses no member counts as whole and is planned, even when it has no member (its
   steps may be build or static checks); only a group that narrowing left without a member is not
   planned. A graph of another runner never narrows a group, even when both runners name the same
   test file.

A selection answers `selected` with `selection` (`complete` or `unknown`), `reason` (`null`,
`unmapped` or `graph_failed`), `unknown` (sorted, within the changed paths), `groups` (each with
its members, sorted by group, members sorted), `narrowed` (the names of the groups that lost a
member, sorted, a group narrowed to no member included although it is not planned) and `whole`
(the names of the groups planned whole, sorted). A blocked one answers `blocked` with
`reason`, `unknown` (every changed path for `adapter_refused`, the unknown paths for
`selection_unknown`, none for `uncovered`) and `tests` (the uncovered criterion tests, else none),
and `planChange` passes it on unchanged. An `unknown` selection never narrows: under
`verify.unknown` `broad` every group of the broad answer (step 7 of `planChange`) runs and no
approval can exclude one (`mandatoryGroups`); under `block` the start refuses (`admitPlan` rule
10). Without graph sources nothing is narrowed: tier 1 plans the whole suite.

What the graph cannot see stays a residual risk the plan names: a file a test reads at run time
without importing it, when that file is also imported elsewhere. A changed file that no test of the
graphs reaches never narrows anything.

## Test graph

A test graph is what one runner's graph source answers for one tree: canonical JSON text (as
`canonicalJson` writes it, at most 32 MiB) of the form

| Field           | Value                                                                                                                                                                                                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | `1`                                                                                                                                                                                                                                                                                            |
| `kind`          | `test-graph`                                                                                                                                                                                                                                                                                   |
| `tree`          | the tree's object ID (40 or 64 lowercase hex digits)                                                                                                                                                                                                                                           |
| `runner`        | identifier `[a-z][a-z0-9_-]{0,63}`                                                                                                                                                                                                                                                             |
| `runnerVersion` | integer from 1 to 2147483647                                                                                                                                                                                                                                                                   |
| `tests`         | the runner's test files, each the path of a module, sorted, unique                                                                                                                                                                                                                             |
| `modules`       | at most 262144 records `{ path, imports, open }`, sorted by `path`, unique: `imports` the paths of the modules it loads, each a module of the graph, sorted, unique; `open` `true` when it loads anything the graph cannot name as a module (a computed import, a file outside the repository) |
| `configuration` | the paths that decide how the runner finds and loads its tests (its configuration files and what they load, manifests, lock files, compiler settings), sorted, unique; they need not be modules                                                                                                |

Paths are repository-relative POSIX paths in the record form of `@temrax/schema/verify`. Sorting is
by UTF-16 code units. Modules from installed packages are not part of the graph. A change of a
`configuration` path never narrows, even when a test imports that file (a manifest read as a
module).

`readTestGraph(text)` reads a graph exactly and throws `TestGraphRefusal` with `invalid_json` (not
JSON), `unsupported_version` (`schemaVersion` another integer from 2), or `invalid_document`
(anything else: a version that is not an integer of at least 1, text that is not exactly the
canonical text of its value, a byte-order mark, another or a missing field, a value of another
type or form, an unsorted or repeated list, a test or import that is no module).

The graph source belongs to the runner and comes from the installation, like every checker (claim
11): what its graph says about imports is trusted as the runner's knowledge, read exactly.

`TestGraphSource` (`@temrax/core/evidence`) is how a runner's graph reaches verification: `runner`,
`runnerVersion` and `produce(tree)`, which returns the graph text for the bound tree's checkout or
throws.

## Graph cache

`graphFor({ key, source, cache })` returns `found` with the graph and its `origin` (`cache` or
`produced`), or `failed` with a reason. The key is `tree`, `runner` (`runner`, `runnerVersion`),
`adapter` (`name`, `version`), `configuration` and `profile`. The cache (`folder`, and the
`candidate` working tree it must stay away from) is an existing folder outside the candidate:
`checkProvenance` over it (role `cache`) refuses `candidate_source` when its real path is the
candidate's working tree, lies below it or holds it, and `unresolvable_source` when it does not
exist or the path is not absolute; either is thrown before anything is read. Its entries are files
named `graphCacheEntryName(key)`, the SHA-256 of the key's canonical text and `.json`, holding the
canonical text of `{ schemaVersion: 1, kind: 'test-graph-cache', key, graph, digest }`, where
`digest` is the SHA-256 of the graph's canonical text as the cache wrote it.

1. An entry is used only when it is a regular file (not a link) of at most 32 MiB of UTF-8 text
   that is exactly the canonical text of such a record, its `key` equals the key asked for in
   every field, its `digest` is the SHA-256 of its graph's canonical text, its graph reads with
   `readTestGraph`, and the graph's `tree`, `runner` and `runnerVersion` are the key's. Anything
   else is no entry, never an error and never a graph.
2. Without an entry, `produce(tree)` is asked. A throw is `failed` `producer_failed`; a refusal of
   `readTestGraph` is `failed` with its code; a graph whose `tree`, `runner` or `runnerVersion` is
   not the key's is `failed` `foreign_graph`.
3. A produced graph is written as the entry (a new file renamed over the old one); a write that
   fails leaves the result as it is.

Every graph a lookup finds is bound to exactly the inputs of its key: a graph of another tree,
runner, adapter, configuration or profile, a corrupted, renamed or linked entry, and an entry
altered without its digest are never used. The folder is verifier state, like the installation:
it must lie outside every candidate, and a process with the user's rights that writes an entry
together with its digest forges a graph the cache cannot tell from its own, as such a process can
change the installation itself (record 0009 decision 6: project code runs without a sandbox).

## Binding (REQ-VERIFY-004)

`planBinding({ head, tree, base, contract, profile, basePlan })` gives `head`, `tree` and `base` as
given, `package` from the contract head, `contract` as the digest of the contract head (which
carries the scope), the environment profile digest and the digest of the base plan. A base plan of
another base is `invalid_plan`. `bindingDifferences(approved, current)` lists the fields that differ
in the order `head`, `tree`, `base`, `package`, `contract`, `profile`, `basePlan`.

## Plan approval (REQ-VERIFY-006)

`checkApproval(approval, context)` judges an approval against the binding and scaffold recomputed
from the candidate as it is now. The first failing rule decides:

1. `stale_plan` with `fields`: the binding fields that differ, then `scaffold` when the scaffold
   digest differs.
2. `unsupported_mode`: an approval whose mode disagrees with the base configuration, a `team`
   approval that is not version 3 or lacks an allowed account, or a `single-user` approval that
   uses `exclude`.
3. `approver_not_architect`: the approver's role is not `architect`.
4. `unknown_group` with `groups`: a decision for a group the scaffold does not have.
5. `missing_decision` with `groups`: a scaffold group without a decision.
6. `deselected_mandatory` with `groups` (`group`, `mandatory`): a mandatory group decided
   `exclude`.
7. `invalid_evidence` with `evidence`: each distinct `path` and `line` that does not name an
   existing line with at least one non-blank character in a versioned regular file of UTF-8 text at
   the bound head; a path with a segment that starts with `.env` (any case) is refused without being
   read.

A valid approval runs the groups it decides `run`.

## Approval store

The approval ref is `git.approvalRef` of the evidence settings. It names a commit whose tree holds
one entry per stored record: mode `100644`, a blob, named by the SHA-256 of the blob's bytes.
`storeApproval(store, { contract, basePlan, scaffold, approval })` stores the approval with the
records it names: the scaffold named by `approval.scaffold`, the base plan and the contract head
named by its binding, the scaffold bound like the approval; otherwise, or when the schema reader
refuses any of them, `invalid_plan`. It writes the blobs, adds them to the tip's tree in a new
commit whose parent is the tip, and moves the ref with a compare-and-set on the old value (absent
before the first approval); when another writer moved the ref first, it reads the new tip and tries
again, up to eight times (`store_conflict`). Storing the same records again changes nothing. It
returns the approval's digest. Every stored record stays reachable from the ref, so `git gc` keeps
it.

`readApproval(store, digest)` and `readStoredRecord(store, digest, kind)` return `null` when the
ref or the entry does not exist (or the digest has another form), and refuse `forged_record` when
the blob's bytes do not hash to its name or are not exactly the canonical text of a record of the
kind (a leading byte-order mark included). A symbolic approval ref (even to a missing target), a ref
to anything but a commit, a tree entry of another mode, type or name form, a name that appears
twice, an entry whose object is not itself a blob (Git's listing names the type the mode implies; a
forged tree can point a file entry at a tag), or a ref name Git refuses is `approval_store_broken`.

Git runs from the full path the caller gives, with an argument vector built here from an allow-list
of plumbing subcommands, without hooks, a file-system monitor,
replace objects, grafts, commit-graph files, lazy fetch or any transport, with literal pathspecs,
and with `core.ignorecase` false on every platform; the hooks folder and the graft file it names
lie below this module's own file, so they can never exist. The approval commits name an invented
identity and are not signed. A file read at a commit must be a blob object itself, never a tag that
leads to one.

Only a read-only Git config query can see system and user settings. It selects the last
value for each of `core.autocrlf` and `core.eol` in Git scope order. When raw bytes differ,
Git applies its built-in check-in conversion with a private index and the commit's
attributes. Even mixed LF and CRLF pass if Git produces the committed blob. Live
attributes, configured drivers, working-tree encodings and ident expansion stay out
of the comparison. After a mismatch, a diagnostic comparison treats CRLF and LF
alike only to classify the refusal. A lone CR or missing newline counts as a content change.

## Contract store (REQ-GATE-016, REQ-PROD-016)

The contract ref is `git.contractRef` of a version-5 configuration. The store has the approval
store's form and Git rules: one blob per record, named by the SHA-256 of its bytes, added by
compare-and-set; every entry must be the canonical text of a version-2 contract head, else
`forged_record`, and a ref or tree out of form is `contract_store_broken`; so is a history in
which a commit the tip reaches holds an entry that the tip lacks or names with another blob. Each
head is one revision of its package. `resolveChain(revisions, package, approvers)` decides the package's
contract: revisions 1 to N, one head each, every `previous` the digest of the one before
(`chain_broken`); an `approver` authorizer listed in `approvers`, compared without case
(`approver_unlisted`); a revision that is no pure addendum of its predecessor (`isAddendum`)
only with such an approver (`narrowing_unapproved`). `authorizedContract(store, package,
approvers)` applies it to the store. `storeContract(store, head, approvers)` adds a head only
when the readers would then take it as the package's contract, else `invalid_contract`; a head
stored already is written again only while it is still the package's contract.
`checkContract(store, head, approvers)` gives `legacy` for a version-1 head, `bound` with the
digest for the package's contract, and refuses `contract_unauthorized` or, for an earlier
revision of a whole chain, `contract_superseded`; without a store (a base before version 5) no
version-2 head is bound. The rules are in
[the design note](../design/config-v5-contract-head-v2.md).

## Starting a plan (claims 2 and 11)

`admitPlan(input)` is the one way a plan starts. Its input is the candidate repository (its working
tree and the full path of the Git executable), the approval store, the digest of the approval the
caller names (or `null`), the expected base, the contract head, the environment profile digest, the
base plan computed for this candidate and base, the case inventory, the trusted stack adapter's
layout of exactly the base plan's changed paths (`layout`), and the further checkers that will take
part (`checkers`: the stack adapter and runner plugins; none by default). The first failing rule
decides:

1. `candidate_source` or `unresolvable_source`: `checkProvenance` over this verifier
   (`verifierLocation`), the Git executables of the candidate and the store and the further
   checkers, before Git runs at all.
2. `unsafe_git_configuration` with `keys`: the candidate repository's own configuration (local and
   worktree scope, includes not followed) holds a key outside the inert list, before any other Git
   call can act on it. Inert are the sections `user`, `extensions`, `init`, `gc`, `gui` and `temrax`,
   ordinary `remote.<name>.*` keys (everything under a plain non-empty remote name that is neither
   `.`/`..` nor contains `/`, `\`, or `:`, except Git's dangerous keys `uploadpack`,
   `receivepack`, `vcs`, `proxy`, `proxyAuthMethod` and `serverOption`),
   2-part `remote.pushDefault`, 2-part `branch.*` keys (`autoSetupMerge`, `autoSetupRebase`,
   `sort`) and 3-part `branch.<name>.*` keys under any non-empty branch name except
   `mergeOptions` (which can invoke `-s <strategy>`),
   the keys `pull.rebase`, `pull.ff`, `fetch.prune`, `fetch.prunetags`,
   `rerere.enabled`, `rerere.autoupdate`, `push.default`, `push.autosetupremote`, `push.followtags`,
   `commit.gpgsign`, `commit.template`, `commit.verbose`, `maintenance.auto` and
   `maintenance.strategy` (the reason of each is in `src/git.ts`),
   the `core` keys `repositoryformatversion`, `bare`, `filemode`,
   `logallrefupdates`, `ignorecase`, `symlinks`, `longpaths`, `precomposeunicode`, `autocrlf`, `eol`,
   `safecrlf`, `checkstat`, `trustctime`, `untrackedcache`, `fscache`, `preloadindex`,
   `protectntfs`, `protecthfs`, `quotepath`, `hookspath` and `fsmonitor` (the last two are
   overridden on every call), and the single key `lfs.repositoryformatversion` (written by Git for
   Windows on clone; every other `lfs.*` key and every filter still refuses). Anything else (filters, diff and merge drivers, includes,
   `core.worktree`, remote `uploadpack`/`vcs`/`proxy`, URL- or path-named remotes,
   `branch.<name>.mergeOptions`, attribute and exclude files, signing, editors, credential helpers, sparse
   checkout, ...) refuses with the keys as Git names them, without a sign-in that an address in a key holds.
3. `unbound_plan`: the head does not resolve, or the base is not exactly the full object ID of a
   commit of the repository.
4. `unsupported_submodule` means that a submodule fails the checks for an unchanged,
   locally available pin and a clean, supported checkout. `verify plan` and `verify run`
   report the affected path. See the [submodule limits](../delivery/gaps.md).
5. `dirty_tree`: the repository's index holds a staged change against the head's tree; or an entry
   of the head's tree is not on disk exactly: a folder that is not a real folder (a link to a folder
   counts as changed), a link that is not a link to the same target (on Windows, a plain relative
   UTF-8 NTFS link target whose `\` separators match the committed `/` target after raw-byte
   comparison also matches; or, when effective
   `core.symlinks` is `false`, a regular file whose exact raw bytes match the link's blob without
   line-ending conversion), a file that is not a regular
   file whose bytes match its blob directly or after Git's built-in check-in conversion, or a file
   that nobody can read.
   Verification uses the commit's text and eol attributes and the checkout's core.autocrlf and
   core.eol settings. A remaining difference confined to line endings has its own reason,
   `dirty_tree_line_endings`. Filter programs never run. A file also counts as changed when,
   except on Windows, which records no such bit, its owner executable bit differs from its mode
   (`100644` allows no execute bit at all); a path with a line feed or carriage return cannot be
   named to Git exactly and counts as changed; or a folder of the tree holds an entry that is not a
   file, folder or link (a FIFO, a socket, a device); or an untracked file or folder
   is there that the `.gitignore` files in the working tree do not ignore (named
   against an index that holds exactly the head's tree: the checkout's own one if the same answer of
   Git lists just these entries in it, else a fresh one; `.git/info/grafts` is ignored everywhere; an
   untracked folder counts as ignored when a rule in a `.gitignore` of the head's tree matches every
   file and link in it, as `check-ignore` says (never `.git/info/exclude` or a negated rule), one
   without any file included, since no commit can hold it, and when it holds no `.gitignore` or
   `.git` of its own, no path approaching Git's 4096-byte limit (3,900-byte UTF-8 cap), no folder
   deeper than 23 levels (Git's own answer fails there), no special file, no folder that nobody can
   read or that lies elsewhere, on Windows no name that ends in a dot, except in a folder further
   down that such a rule ignores as a whole, and at most 100,000 entries; the repository's exclude
   file and configured exclude files are not read). Each tracked name must match the bytes listed in its parent directory,
   including the name of each folder. A case-only rename counts as a change even if the original
   path still resolves and the new name is ignored. The repository's own index is not trusted for
   the working tree:
   its assume-unchanged and skip-worktree bits and its stat data play no part. Ignored files are
   not part of the bound tree. A `.gitignore` file that is itself untracked can ignore itself and what
   its rules match, a whole folder included, and a folder that a rule matches as a whole is not looked
   into: `git status` shows neither. What execution reads from ignored files is the execution's
   concern. A file or folder named `.git` inside a tracked folder is not seen.
6. `base_not_ancestor`: the base is not an ancestor of the head.
7. `untrusted_configuration`: the base plan's configuration digest or unknown policy is not the
   base's (`baseConfiguration`), or the store's ref is not the base's `git.approvalRef`.
8. `stale_plan` with `fields` `['changed']`: the base plan's changed paths are not exactly the paths
   Git reports between base and head.
9. `invalid_layout`, `layout_incomplete` or `mixed_change` (with `rules` and `product`):
   `mixedChangeGuard` over the base plan's changed paths and the layout.
10. `selection_unknown`: the selection is `unknown` and the unknown policy is `block`.
11. `unbound_plan`: no approval is named, or the store does not hold it.
12. Any refusal of `checkApproval`, with its fields.

On Windows, tracked symlinks (`120000`) also match when checked out as exact-target text stubs
under `core.symlinks=false` or as plain relative NTFS symlinks, and long checkout paths above 260
characters are accepted where Windows and Git support them. Untracked folders ignored by committed
`.gitignore` rules are verified within bounded traversal limits (at most 23 levels deep, 100,000
entries, safe path length, no nested `.gitignore`/`.git` or special files, and no Windows
trailing-dot names).

An admitted plan carries the binding, the scaffold and approval digests and the steps of the groups
the approval runs, sorted by identity. Anything thrown (a failed Git call, a broken store, a forged
record, a refused configuration) starts nothing either. The approval format retains its
`growth` field to keep existing records readable.

## Provenance (claim 11)

`baseConfiguration({ repository, git }, base)` reads `temrax.config.json` from the base commit
through Git, never from the working tree, resolves it with the core loader and returns the digest of
its bytes, the effective configuration and its evidence settings. One Git process answers for the
commit, its tree and the file, and each has to hash to the ID that names it. One command asks Git
once for the configuration at a commit and checks the answer at every reading. A base that is no commit with the content of its ID refuses `unsupported_source`, a base
without the file `source_unavailable`, and a tree or file with other content `git_failed`.

`checkProvenance(candidate, sources)` takes the candidate's working tree and the checkers that will
take part (`verifier`, `adapter`, `plugin`, `git`, each a full path) and resolves every path to the
real path the operating system reports (links and junctions followed; compared without case on
Windows and macOS). A checker at the candidate's working tree, below it or at a folder that holds it
refuses `candidate_source`; a path that is not absolute or does not resolve refuses
`unresolvable_source`. `verifierLocation` is the folder this installation runs from.

## Mixed-change guard (REQ-VERIFY-017)

`ruleKindOf(path)` names the rule paths of this installation, compared without case and with
trailing dots and spaces of each name removed: `configuration` (`temrax.config.json` and
`temrax.pin.json` at the root, `.temrax` and anything below it), `ci` (`.github` and below), `hooks`
(`.githooks` or `.husky` and below) and `rule_text`. The last kind covers

- `.claude` and `.codex` at the root and everything below them
- `.gemini`, `.agents`, `.agent`, `_agents` and `_agent` at any workspace depth and everything below them
- `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.local.md` and `GEMINI.md` in any folder

A folder's own name counts because a link can replace the folder.

`mixedChangeGuard(changed, layout)` takes the changed paths and the stack adapter's layout of exactly
those paths (each path once with a path class or `null`). The layout is read exactly: a list of
plain records with exactly the own keys `path` (a string) and `class` (`null` or an identifier
`[a-z][a-z0-9_-]{0,63}`); any other form refuses `invalid_layout`. A layout that misses a changed
path, names another or names one twice refuses `layout_incomplete`. Product code is a changed path that is not a
rule path and has a path class. A change with rule paths and product code refuses `mixed_change`
with both lists in the order of `changed`; any other change passes.

## Execution (REQ-VERIFY-007, REQ-VERIFY-011, REQ-VERIFY-013, claim 18)

`executePlan(input)` runs the obligations of an admitted plan (`admitPlan` answered `admitted`).
Its input is the admission, one obligation per admitted step (the step, the runner's qualification
and where its report comes from, as the stack adapter's `steps` answer gives them), the checkout of
the bound tree with its Git executable, the trusted stack adapter bound to the same tree, the slot
API, the environment profile (tools by name with an absolute executable and leading arguments, and
the explicit environment of every step), the evidence store, an absolute journal folder outside the
checkout and what the entry layer knows of the host (platform, architecture, a SHA-256 pseudonym, the
supervisor's helper of a hold from its records, the application-control state).

It refuses before anything starts, journal included: `unbound_obligations` when the obligations are
not exactly the admitted steps (each once and unchanged), `profile_mismatch` when the environment and
tools do not give the binding's profile digest (`environmentProfileDigest`: every variable by name
with the SHA-256 of its value, every tool with the SHA-256 of its executable and of each absolute file
among its arguments, read now) or the environment is empty, `tree_changed` when the checkout is no
longer exactly clean at the bound head (as admission checked it: no foreign file either), `journal_inside_checkout`, and
`unbound_records` when reuse or known-failing steps are asked for without the plan's own records.

One check decides, before the start and before and after every dispatch, whether the run still has
what the binding names: the checkout's `HEAD` is the bound head; its tree is on disk unchanged, each
tracked link in the form it had at the start (a link, or a file with its text); its
only untracked files that `.gitignore` does not ignore are the outputs and reports of obligations
already dispatched (empty folders are not counted); no untracked entry added since the start is an
ignore file (`.gitignore` in any case of its name, wherever it lies, a declared output included,
except in a folder that a rule of the commit ignores as a whole), or a
folder holding one that rules from outside it do not already ignore whole (only the ignore files the
run started with may hide a file; a cache folder the tree ignores may keep its own ignore file, also
when a step writes beside it); an
untracked ignore file that was there at the start is still there with the bytes it had then (one inside a cache
folder that the tree ignores whole may change; on Windows a file in a folder whose name ends in a dot is
not seen here); and, before the start and before and after every completed dispatch (including the
last step), the environment and the tools read again give the bound profile digest. One command
hashes the bytes of a tool file once while the system reports the same file, size and times for it,
and again after any change of these or when the file changed in the last two seconds. Before a
dispatch it runs once the slot hold is acquired, right before anything is removed and the command
starts, so nothing waits between the check and the start. A failed check before a dispatch blocks it
(`tree_changed` or `profile_changed`, run reason `stale_plan`) and stops the run; after a dispatch
it marks the tree `changed` (or `unknown` on `profile_changed` with no green digest) and stops the
run.

Then, build steps first, then static steps, then tests, window steps last:

- A `blocked` qualification blocks that obligation alone; it is never dispatched, the others still
  run and the plan stays as it is. An unknown tool (`tool_unresolved`) and a test step without a
  report source (`no_results`) block the same way.
- The CLI supplies `reports` for installed test steps. The plan binds logical output paths.
  The CLI maps exact reporter options to a private directory outside the checkout at dispatch.
  Listings, reports and their companions share that directory through retries and evidence reads.
  The CLI removes it on return. No checkout path becomes writable as a result.
  Build and static outputs still belong to the checkout.
- Every path a step may write (its outputs and report) is checked right before anything is removed,
  on every attempt: no tracked entry may have its name or lie below it, compared without regard to
  case or Unicode form; and every entry on its way that exists must be what its name says, with no
  link or junction, no file where a folder must be, and a real path inside the checkout equal to its
  name (no case or short-name alias). Otherwise the obligation is blocked `output_unsafe` (and the
  run stops when an earlier attempt of it ran). A report saved from standard output is checked again
  right before it is written.
- Every command runs in a slot hold through the slot API, and so through the supervisor: the load
  slot, or the exclusive window for a step that needs it (the load hold is released first). A step
  that needs the window (a measurement, REQ-VERIFY-023) is dispatched only under a hold whose entry
  is the window; any other hold blocks it `window_missing` before anything is removed or started
  (the other obligations still run), and its command runs inside that hold to its confirmed end. It
  receives exactly the profile's environment and its resources' run environment, nothing of the
  verifier's own environment (`inherit: false` of the slot API). Stale outputs and the report are
  removed and the report's folder created before it.
- Each dispatch is a `dispatch` record (run, sequence, step, attempt, binding, approval, the digests
  of the effective inputs, environment and tool, the slot hold) stored in the evidence store and
  journalled before the command starts.
- A recorded completion (a confirmed end with an exit code) gets a `step-record` with its receipt:
  dispatch, end time, exit code, the report's digest, the case counts the trusted adapter read from
  it and the digest of an outputs manifest. A test step passes only with exit code 0, a report, at
  least one passed and no failed case, and for an image step its own capture evidence; otherwise it
  is red (a failing exit code or failed cases) or blocked `no_results`, never green.
- Every dispatch also gets an execution record (below). A dispatch without a recorded completion (a
  launch refused or failed, a helper failure, an unconfirmed end, an end without an exit code, and a
  job the slot API stopped for its runtime limit or a requested cancellation, whatever its exit code;
  an end at or after the hold's runtime limit counts as such a stop even when the slot API names no
  reason)
  gets no receipt: its journal entry is `interrupted`, it is never retried, and the run stops.
- A failing test runs once more as attempt 2 with its own dispatch; both attempts stay in the
  journal. A step bound to a risk class or a criterion, and a build or static step, is not retried.
  Red evidence ends the run; the remaining obligations are `not_run`. A helper, supervisor or slot
  failure is never retried.
- An evidence store that refuses a write (its `put` throws, or answers another digest than the
  bytes have) blocks the obligation `evidence_unwritable` and stops the run (`interrupted`): a
  dispatch whose record was not stored never starts, and one whose results were not stored stays an
  open start without a receipt. Holds are released, or kept, as for any interruption.
- An unconfirmed end keeps its hold and job directory: the hold is never released and is named in
  `locked`. A hold whose release the slot API refuses is named in `locked` too, with the refusal's
  code and helper failure in `releases`, and makes the run `blocked` (`interrupted`).

The result names each obligation's outcome (`passed`, `failed`, `blocked` with a reason, `not_run`),
its attempts with the digests of their records, and the run's verdict in the reasons of the verify
result format: `passed` only when every obligation passed and at least one case passed, `failed`
with `red_evidence`, else `blocked` (`runner_unqualified`, `window_missing`, `no_results`,
`interrupted`, `stale_plan`).

### Journal

`<journal folder>/<run>/journal`, created for a new run only, append-only; each line is written whole
and flushed before the call returns, through one descriptor of the file the run created (never
through whatever its name points to later), and a line that cannot be written whole throws, so its command
never starts (a power loss may lose a new run's folder entry, never part of a line reported written). The first line is the header (`entry` `run`, `schemaVersion` 1, `run`);
then `start` (sequence 1, 2, 3…, dispatch digest), and for each start at most one terminal entry:
`end` (dispatch, step record and execution record digests) or `interrupted` (dispatch and execution
record digests). Every line is canonical JSON. `readJournal(text, run)` and `loadJournal(root, run)`
read it exactly: `unsupported_version` for another version, `invalid_journal` for anything else; a
start without a terminal entry is an interruption, and a last line without its line end is a write
the run did not finish (`torn`), not an entry.

### Execution record

`verify-execution` version 1, canonical JSON in the evidence store, named by the journal: the
dispatch digest; the outcome class `ended` (with the exit code, or `null` when the supervisor
confirmed the end without one), `launch_refused`, `helper_start_failed`, `policy_blocked` or
`end_unconfirmed`; the helper failure as the supervisor reported it (call, executable, code, errno,
status, signal, detail, proof state and the policy block record); `jobDirectory` (`locked` exactly
for an unconfirmed end); `cancel` (`requested`, `runtime_limit` or `null`: why the slot API stopped
the job); `tree` (`intact`, `changed` or `unknown` after the command); the environment
(platform, architecture, host pseudonym, helper path and SHA-256, application-control state and log
readability); the end time. Version 2, which runs write, adds `inputs`: the digest of the step's
effective inputs right before and right after the command (`null` without a confirmed end), so an
original whose inputs moved while it ran is never taken over. `readExecutionRecord(text)` reads both
versions exactly: a policy block only with a recorded block record, a helper class only with its own
failure, no exit code without an end, `inputs` only for an end. It stays on the host: it holds the helper's path and the cause as the operating system gave it, unlike
the shared records.

### Reuse of original results (REQ-VERIFY-007, REQ-VERIFY-008, REQ-VERIFY-010, claim 3)

Reuse is asked for with `reuse: { grant, resume }` and the plan's `records` (its base plan,
contract head and approval store, whose digests must be the binding's, else the run refuses
`unbound_records` before anything starts). It happens only under a **tier-3 grant** (record 0004
decision 8, REQ-STACK-003): `{ adapter, version, evidence }`, the stack adapter and version qualified
for evidence reuse and the SHA-256 of the bench acceptance evidence that qualifies it. The grant
comes from the installation's protected configuration only, never from a candidate or an adapter;
it covers the plan only when it names the base plan's adapter and version and its evidence is a
digest. No adapter has one yet: a real grant needs bench acceptance evidence. Without a covering
grant, a reuse request runs every obligation fresh (`reuse.state` `tier_unqualified`; `not_requested`
when none was asked), a resume included: tiers 1 and 2 take over no evidence.

Under a grant, the journals of every earlier run in the journal folder are read exactly, with every
dispatch, step and execution record they name from the evidence store and every obligation and
adapter from the base plan its dispatch's binding names in the approval store. They are read again
for every decision, since another run may have added to them. Anything that cannot be read, a last
line without its line end included (it may have been a start), makes the obligation run fresh with
`journal_unreadable` in `reuse.fresh` (`reuse.state` says so too when it holds at the start). For each qualified
obligation without resources, the bound state is checked, then the step's **effective inputs** are
taken:

- the bound tree's object ID: a step may read any tracked file whatever its declared scope (shared
  configuration, lock files, the runner's configuration), so the scope never narrows what is bound,
  and one byte anywhere in the tree refuses the original. A step without a declared scope binds the
  same;
- the step's input scope, with every tracked file and link within it by path, mode and object;
- every tracked link that lies in the checkout as a file with its text (`core.symlinks=false`), by its
  path: it is clean, but a step reads something else there than through the link;
- every untracked file of the checkout, ignored or not (a dependency folder, a cache, another step's
  output or report, a stale report of an obligation that has not run yet), each by path with the
  SHA-256 of its bytes and a link by its target, and an empty folder by its path, except the step's
  own outputs and report and an empty folder that only leads to them. On verified local POSIX
  filesystems (Linux local block/memory allowlist excluding `overlayfs`, macOS `MNT_LOCAL` via
  `df -l` excluding `/Volumes/`, both verified by a live sub-millisecond `ctime` probe on the same
  device outside the checkout and guarded by a `250 ms` wall-vs-monotonic clock-drift check), an
  in-memory per-run cache may reuse an ignored regular file's SHA-256 when all six `lstat` fields
  `(dev, ino, mode, size, mtimeNs, ctimeNs)` match and both timestamps are strictly older than two
  seconds before both the hashing scan and the current scan. Non-ignored files, symlinks,
  `.gitignore`/`.gitattributes`, declared outputs and reports, cross-run `currentReceipts` checks,
  Windows, and all unverified mounts always read every byte in full (bounded concurrently on Windows
  and streaming above 4 MiB). Known POSIX boundary: an external process mutating an already-dirty
  `MAP_SHARED` mapped page before kernel writeback can change bytes without updating `stat`
  timestamps. A link among them that leads out of the checkout leaves the inputs unbound: the
  obligation runs fresh (`inputs_unbound`). So does a file whose name is no UTF-8, since two such
  names can read the same; that its folder holds one is bound, so a result made there stands for no
  checkout without it.

The inputs are bound right before and right after the command (execution record version 2). A change
that is undone while the command runs is not seen: protection against a concurrent process of the
same account, which could as well rewrite the evidence store and the journals, needs an isolated
checkout, which is later work.

The candidates are then the passed first-attempt fresh results of the same obligation (by identity)
in earlier runs, newest first. A candidate stands for the obligation only when, in this order:

1. its obligation is the same in every field but the label (`step_changed`): its needs, risks and
   criteria decide what its evidence must show;
2. its base plan names the same stack adapter and version, the ones the grant covers
   (`adapter_changed`);
3. its receipt is complete (`completeReceipt`): its execution record (version 2) says `ended`
   with exit code 0, no stop, the tree intact, the job directory free, and the effective inputs
   right before and right after the command both equal to those its dispatch recorded; for a test
   a report and case counts; the report's bytes in the store whenever the obligation has a report,
   of any class; an outputs manifest exactly when the step has outputs; and every artifact it names
   is in the store with its digest (`incomplete_receipt`);
4. it ran on the same host, platform and architecture (`other_host`; results of another host need
   separate evidence of equivalence);
5. its binding names the same package, contract head and environment profile (`binding_changed`);
6. its effective inputs, environment and tool are identical (`inputs_changed`);
7. its head and base are ancestors of the current ones (`not_ancestor`);
8. the step's outputs on disk equal its outputs manifest, its report aside (the receipt binds the
   report's bytes): every file by its SHA-256, every link by its target and every empty folder by its
   path, also one that only leads to an output the step did not make; a link among them that leads out of the checkout refuses, and so does a name that is no UTF-8
   (`outputs_changed`);
9. no dispatch of an overlapping obligation started at or after it (in any run, this one included)
   without a passed recorded completion with the tree intact: no failure, stop, interruption, retry
   or open start (`newer_failure`). Obligations overlap when they are the same, or test steps of the
   same runner and test kind that share a member.

The first candidate that stands is taken over: a `step-record` with origin `reused`, outcome
`passed`, attempt 1, no receipt and the original (its record digest, run, head, tree and base) is
stored, the obligation passes with the original's case counts, and nothing runs and nothing is
journalled (only fresh dispatches are). The original's report is put back at the report path from
the store (its path checked as before a dispatch), so later steps find on disk, and bind, what the
original left there; an original without stored report bytes (none written, or one too large to
keep) is not taken over (`incomplete_receipt`). The run's **reuse list**
`<journal folder>/<run>/reused` gets one canonical JSON line for it (the original's dispatch, the
reused record, the step), written whole and flushed. Otherwise the obligation runs fresh and `reuse.fresh` names its reason
(`no_original` when there was no candidate, else the newest candidate's refusal). A `resume` is a new
run whose originals come from the named run only: its own fresh results and the originals its reuse
list names. An entry of that list counts only when its reused step record is in the store, canonical,
of origin `reused`, of that run and step, and names the indexed original behind the entry's dispatch
(its record and run); a list that cannot be read exactly gives none. The resume reruns exactly the
obligations without a usable original there (REQ-VERIFY-010; deviations from the bound plan cannot
start, since every run starts from an admitted plan).

### Known-failing steps (REQ-VERIFY-012)

`knownFailing` names step identities from the trusted store the aggregate run refreshes. Before
merge such a step runs only when something protects it: a criterion it is bound to, a risk class of
the contract head it covers, a member that is a criterion test of the contract head or a changed path
of the plan, or a group that holds it and runs for a consumer of the change (`affected`), a risk, a
criterion or a changed test under the approval. Otherwise it is `known_failing`: not dispatched, not
red, and the run is decided by the other obligations.

### Local evidence store

`localEvidenceStore(folder)`: the `local` destination of `EvidenceStore`, files named by their
SHA-256 below an absolute folder, written under a temporary name and renamed into place, never
updated; an entry changed on disk is refused on reading (`readEvidence`) and never written over.

## Case counts (REQ-VERIFY-016)

`countCases(plan, answer)` reads the stack adapter's `inventory` answer for the plan's test steps
(`inventorySteps`, in that order). An answer that is refused, unreadable, names other steps or
another order, or holds a `failed` step is `missing` (the verify result's `inventory_missing`:
nothing starts). Otherwise it is `counted`: the scaffold's inventory of the listed cases (a listed
step counts the cases of its files once in the total and its test kind, and in every group that
holds it; a `not_listable` step counts 0 there) and the steps whose runner has no list mode.

Case counts describe the current run. The inventory supplies listed counts. For runners
without list mode the receipts supply the totals. The result reports executed and reused
cases. A change in count or a missing comparison never requires a separate approval.
Missing current inventory, failed tests and incomplete receipts still prevent a green record.

## Verification runs and observing mode (REQ-VERIFY-022)

`runVerification(input)` reads `verify.effectLevel` from the base configuration, counts
cases, admits the plan with the current inventory and executes its obligations. A passed
run yields a green record and the verify
result. A configuration that cannot be read blocks as `required` (`unbound_plan`); a missing
inventory blocks `inventory_missing`. Admission preserves `dirty_tree`, `dirty_tree_line_endings`
and `selection_unknown`. It records `stale_plan` for a stale plan or a base that is no
ancestor. Other admission failures give `unbound_plan` (including a
refusal thrown while admitting); an execution that refuses blocks `stale_plan` or `unbound_plan`,
and a refusal thrown while executing `interrupted`. Anything else thrown is a fault of the caller
and propagates.

The verify result (version 2 for either dirty tree reason, otherwise version 1, `@temrax/schema/verify-result`) is read back through its
reader and put into the evidence store in every case (`recorded`). Its counts leave known-failing
obligations out; `not_run` counts as blocked. Observing and required are the same run with the
same verdict, reason, counts and dispatches: `observing` records `gateValid` `null` and never
blocks (`blocks` false); `required` records `gateValid` true exactly for `passed` and blocks
otherwise.

**Green record.** A passed run in either mode records the
binding, scaffold and approval digests, the run, the mode, and for every passed obligation its step
record (the reused one for a reuse), sorted by step, in the evidence store. Then the passed result,
then the pointer: the one canonical line `{"green":"<digest>"}` of `<journal folder>/<run>/green`,
written new and flushed, so only a run whose record and result are stored is a basis. Every write
is checked (the store's digest must be the bytes' own); a refused write of the record, the passed
result or the pointer blocks the run `interrupted` at stage `recording`, leaves no pointer, and
records the blocked result instead when the store takes it (`recorded` is `null` when it does not).
`readGreenPointer` reads it exactly (a regular file of exactly that line, else `invalid_journal`;
`null` without one) and `readGreenRecord` the record (canonical, or `forged_record`).

## Green records

`checkGreenRecord({ store, evidence, journal }, digest)` is the one authority wherever a green
record is trusted during recheck or at the end of an aggregate run. It answers
`valid` (the record, its approval and base plan) or `invalid` with the first rule that fails:
`green_missing` (no green record of that digest; bytes that are not its canonical text throw
`forged_record`); `unbound_record` (its approval, scaffold, base plan or contract head is not in
the approval store or not bound to its binding); `uncovered_step` (it does not name exactly the
steps of the groups the approval runs, each once: a run that left a known-failing step out has no
green record that stands); `receipt_broken` (rule 5 of the recheck, `receiptsHold`).

## Finding a green delivery

Before listing tests, a local full selection can look for a passed required run under the
same approval store: common Git directory, approval ref and first commit. `deliveryGreen` compares the current tree,
contract digest, profile and complete base plan. It admits the current obligations against
the recorded inventory. Each original dispatch must still have a recorded completion and
matching tools, host, policy and outputs. What a test step wrote into its private report
folder counts by its stored records. For a series of project test commands with private
reports and repository-wide inputs, each command must start with the inputs the preceding
command left. Each must pass on its first attempt. The current inputs, including ignored
files, must match the last command's recorded end state. A missing observation breaks the
chain. Older series without comparable observations need a fresh run.

For other plans the inputs must still match those recorded after every command, including
failed attempts before a retry. Only the first dispatch may have changed its inputs. A later
overlapping failure or an incomplete proof also prevents reuse. A match returns the original
digest without writing a new run. A miss requires fresh verification. This lookup grants no
step reuse. The server does its own work.

## Recheck (REQ-VERIFY-009)

`recheck(input)` decides whether a green record applies to a merge commit (`candidate`) on a base
(`base`) without execution: it takes no slot API, starts nothing and writes nothing; it reads Git,
the stores and the green run's journal, and asks the trusted stack adapter bound to the merge tree
only `layout` and `affected`, and only when the base moved. The first failing rule decides
(`stale` with the reason and the paths, keys or steps it names):

1. `candidate_source` or `unresolvable_source`: `checkProvenance` as at admission;
   `unsafe_git_configuration`: the repository's own configuration holds a key outside the inert
   list.
2. to 5. `checkGreenRecord` (above): `green_missing`, `unbound_record` (also: the bound head is no
   commit with the bound tree), `uncovered_step` (a run that left a known-failing step out cannot be
   rechecked: it runs again), `receipt_broken`: receipts are judged by the authority reuse judges
   originals by. The journal folder is indexed by `indexJournals` (every run read exactly: a torn or
   unreadable journal, a record that does not match its entry, a sequence that is not its
   dispatch's, a missing record or base plan leaves nothing known, and every step is broken; it looks five times
   within half a second, because another checkout of the clone may be writing its journal). Then a
   step record is broken when it is not in the evidence store, not of that step and run, or not
   passed; a fresh one whose dispatch is not an indexed dispatch of the green run under the green
   binding and approval, ended with exactly that record, passed and a recorded completion
   (`recordedCompletion`: rule 3 of reuse but the stability of the inputs during the command, which
   decides only whether a result may stand for another run; ignored caches a first run writes move
   them); a reused one whose original's dispatch the run's reuse list does not name, or that is not
   an indexed end of the original's run with exactly the original record, passed and a complete
   receipt (`completeReceipt`, rule 3 of reuse, as reuse required it). When rechecking a full
   selection a later overlapping dispatch on the same tree without an intact pass also invalidates
   its original. Another checkout of the clone can verify another tree at any time; that counts only
   for taking a run over.
3. `unbound_candidate` covers a missing commit or a different object format. A candidate
   with the verified tree can have a new commit ID, including after an empty commit or replay.
   For a different tree, `head_not_merged` applies unless the candidate has exactly two parents,
   the current base and a commit with the verified tree.
4. `base_not_ancestor` rejects a base outside the original base's history. `moved_own_path`
   rejects a path changed by both the base and the plan.
5. `tree_mismatch`: the merge commit is not the green head with exactly the moved paths taken from
   the base (it differs from the head outside the moved paths, or from the base outside the plan's
   changed paths).
6. Without a moved path the record **holds**.
7. `rule_path_moved`: a moved path is a rule path (`ruleKindOf`); `configuration_changed`: the
   base's configuration bytes are not the plan's.
8. `adapter_refused`: `layout` of the moved paths is refused, unreadable or does not name each
   once; `test_impact`: a moved path is unmapped; `adapter_refused` again for `affected`;
   `test_impact` when `affected` names any test, group or unknown path for them. Graph narrowing
   is not used here: a narrowed group was still affected.
9. Otherwise the record **holds** (`holds` with the record and the moved paths).

## Marker store (REQ-VCS-007)

`gitMarkerStore({ repository, git, ref })` is the `git-ref` `MarkerStore` at `git.markerRef`. The
ref names a commit whose tree holds exactly one entry, `marker`: mode `100644`, a blob (checked as
an object, not only by its mode) with the canonical text of a marker record. `read()` gives that
text, `null` when the ref does not exist; a symbolic ref, a ref to anything but a commit, anything
at the ref's path, read without following a link, that Git does not list (it skips a loose ref it
cannot read, a link, a folder), any other tree, or bytes that are not a canonical marker record is
`marker_store_broken`, and so is a ref name Git refuses or one outside
`refs/`. The tip is decided only on a consistent reading: a listed ref, or no listed ref with nothing
at its path. Another writer's `update-ref` can move a new ref into place between the two reads; the
reading then repeats, and a disagreement that persists over three readings is `marker_store_broken`.
`compareAndSet(expected, next)` refuses `invalid_marker` for a
`next` or `expected` that is no canonical marker record; it writes only while the stored text is
exactly `expected` (`null`: no ref): a new commit on the tip and `update-ref` with the old value, so
of writers that read the same marker exactly one writes (`true`); a lost race is `false`, never a
write over it. Every marker stays reachable from the ref. Git runs as everywhere in this package.

## Aggregate run (REQ-VERIFY-014, REQ-VERIFY-015 single-user part)

One aggregate run at a time over every clone of a repository, through the marker store; one
verification of the whole window from the last green marker to the candidate.

- `aggregateStatus` reads the marker: the start of the next window (`lastGreen`), the merges since
  it (`mergesSince`: the first-parent commits after it up to the candidate, oldest first) and
  whether `collection.recommendAfter` recommends a run. It never starts one.
- `startAggregate` refuses, in this order: `aggregate_running` while the marker names a running
  run; `unassigned` without the owner's assignment; `unbound_candidate` for a candidate that is no
  commit; `assignment_mismatch` when the window (from the marker's last green commit, or before the
  first run the assignment's start, to the candidate) is not exactly the assigned one;
  `nothing_to_check`; `since_not_ancestor`. Then the marker moves to `running` for this run by
  compare-and-set; when another writer was first it refuses `aggregate_running` or `marker_moved`.
- `finishAggregate` ends a started run only from its own `running` marker (else `marker_moved`,
  nothing written). A green record of this run that `checkGreenRecord` accepts (every obligation of
  its approval with a receipt of the run: a known-failing step left out does not count), bound to
  head = candidate and base = start
  (admission binds the changed paths to Git's difference of the two: the full breadth of the window)
  whose approval runs every group, and whose plan holds every step the planner plans for a change
  of every path of the candidate's tree, by identity, moves `lastGreen` to the candidate
  (`advanced`): `planChange` with the trusted stack adapter bound to that tree, the plan's own
  configuration, profile and contract head, every path as changed and no test graph (a merge that a
  later one reverted leaves no trace in the window's difference, so the breadth is the whole tree;
  identity holds the members, so a narrowed step is another step). Otherwise the marker is freed and
  `lastGreen` stays (`kept`: `not_green`, `green_unbound`, `narrowed`, or `breadth_unknown` when
  the planner cannot plan the whole tree).
- `releaseAggregate` is the operator's release of a `running` marker of a named run (a run that
  ended without finishing); `lastGreen` stays. Nothing releases a running marker on its own.

## Refusals

`VerifyRefusal` codes: `invalid_plan`, `forged_record`, `approval_store_broken`,
`contract_store_broken`, `invalid_contract`, `store_conflict`,
`git_failed`, `candidate_source`, `unresolvable_source`, `marker_store_broken`, `invalid_marker`,
`unsafe_git_configuration`, `tree_entry_refused`, `folder_not_empty`, `governance_store_broken`.
Configuration refusals of the core loader pass through unchanged.
