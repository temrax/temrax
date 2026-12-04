# @temrax/verify

Verification in the Evidence context: the base plan, the binding of a verification plan, plan
approval as a Git object, the start rule for an approved plan, checker provenance and the
mixed-change guard. Dependency table row 8: it depends on `@temrax/schema` and `@temrax/core` only
(the supervisor and slots join with execution). Impact selection, execution, reuse, the recheck,
the marker and the `verify` command build on it.

The records are those of `@temrax/schema/verify` (version 1); see
[the design note](../../docs/design/verify-contracts.md).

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
2. `unsupported_mode`: a `team` approval (team mode is not part of this release).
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
of plumbing subcommands, without user or system configuration, hooks, a file-system monitor,
replace objects, grafts, commit-graph files, lazy fetch or any transport, with literal pathspecs,
and with `core.ignorecase` false on every platform; the hooks folder and the graft file it names
lie below this module's own file, so they can never exist. The approval commits name an invented
identity and are not signed. A file read at a commit must be a blob object itself, never a tag that
leads to one.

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
   call can act on it. Inert are the sections `branch`, `remote`, `user`, `extensions`, `init`, `gc`
   and `temrax`, and the `core` keys `repositoryformatversion`, `bare`, `filemode`,
   `logallrefupdates`, `ignorecase`, `symlinks`, `longpaths`, `precomposeunicode`, `autocrlf`, `eol`,
   `safecrlf`, `checkstat`, `trustctime`, `untrackedcache`, `fscache`, `preloadindex`,
   `protectntfs`, `protecthfs`, `quotepath`, `hookspath` and `fsmonitor` (the last two are
   overridden on every call). Anything else (filters, diff and merge drivers, includes,
   `core.worktree`, attribute and exclude files, signing, editors, credential helpers, sparse
   checkout, ...) refuses with the keys as Git names them.
3. `unbound_plan`: the head does not resolve, or the base is not exactly the full object ID of a
   commit of the repository.
4. `unsupported_submodule`: the head's tree holds a gitlink.
5. `dirty_tree`: the repository's index holds a staged change against the head's tree; or an entry
   of the head's tree is not on disk exactly: a folder that is not a real folder (a link to a folder
   counts as changed), a link that is not a link to the same target, a file that is not a regular
   file with exactly the bytes of its blob (Git hashes it without any conversion: no attribute,
   line-end, encoding or filter applies, so a checkout that converts line ends is not the bound
   tree) or, except on Windows, which records none, whose owner executable bit differs from its mode
   (`100644` allows no execute bit at all); a path with a line feed or carriage return cannot be
   named to Git exactly and counts as changed; or a folder of the tree holds an entry that is not a
   file, folder or link (a FIFO, a socket, a device); or an untracked file or folder, an empty one
   included, is there that the `.gitignore` files in the working tree do not ignore (named against a
   fresh index read from the head's tree; the repository's exclude file and configured exclude files
   are not read). Names compare with their case: a name whose case differs from the tree is
   another file. The repository's own index is not trusted for the working tree:
   its assume-unchanged and skip-worktree bits and its stat data play no part. Ignored files are
   not part of the bound tree, and a `.gitignore` file that is itself untracked can ignore itself;
   what execution reads from them is the execution's concern.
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

An admitted plan carries the binding, the scaffold and approval digests and the steps of the groups
the approval runs, sorted by identity. Anything thrown (a failed Git call, a broken store, a forged
record, a refused configuration) starts nothing either. Case growth against earlier approvals
(REQ-VERIFY-016) is not judged here; the approval's `growth` field is only bound.

## Provenance (claim 11)

`baseConfiguration({ repository, git }, base)` reads `temrax.config.json` from the base commit
through Git, never from the working tree, resolves it with the core loader and returns the digest of
its bytes, the effective configuration and its evidence settings. A base that is no commit refuses
`unsupported_source`, a base without the file `source_unavailable`.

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
(`.githooks` or `.husky` and below) and `rule_text` (`.claude`, `.codex` or `.agents` and below,
and any file named `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md` or `CLAUDE.local.md` in any
folder). A root folder's own name counts, since a link of that name replaces the folder.

`mixedChangeGuard(changed, layout)` takes the changed paths and the stack adapter's layout of exactly
those paths (each path once with a path class or `null`). The layout is read exactly: a list of
plain records with exactly the own keys `path` (a string) and `class` (`null` or an identifier
`[a-z][a-z0-9_-]{0,63}`); any other form refuses `invalid_layout`. A layout that misses a changed
path, names another or names one twice refuses `layout_incomplete`. Product code is a changed path that is not a
rule path and has a path class. A change with rule paths and product code refuses `mixed_change`
with both lists in the order of `changed`; any other change passes.

## Refusals

`VerifyRefusal` codes: `invalid_plan`, `forged_record`, `approval_store_broken`, `store_conflict`,
`git_failed`, `candidate_source`, `unresolvable_source`. Configuration refusals of the core loader
pass through unchanged.
