# Claiming deliveries and setting team scope

Each delivery has one pull request. In single-user mode its description records the order.
The gate and verifier derive a repository-wide head for that pull request. Required reviews
still follow the changed paths and the protected base. No stored revision is needed.

In team mode the architect authorizes a [version 2 head](../design/config-v5-contract-head-v2.md#contract-head-version-2)
before work starts. The gate and verifier check the selected revision and its scope.

## Claiming a package

Use the [pull request template](../../.github/pull_request_template.md) to claim the package
in a draft PR. Start the title with the package ID because the observer reads it from the
squash commit's subject.

In the template's **Package head**, state the order, the requirements the package serves and
the acceptance evidence. Say whether the change touches a protective function and list the
open architecture points the package closes.

## Team contracts

- One delivery package per pull request. Its authorized version-2 head exists in the contract store
  before the work starts.
- The architect writes revision 1 of each package when the package is defined, with the authorizer
  `{ "role": "architect", "profile": <profile> }`, where `<profile>` is a model profile ID of the
  base's `models` or `null`.
- A later revision that only adds (a risk tag, a criterion, a test, a surface, a path) may also be
  written by the architect. A revision that narrows its predecessor (another scope, a dropped risk
  tag or criterion, `protective` lowered, a dropped or changed surface) counts only with an approver
  listed in `mergeGovernance.approvers`: `{ "role": "approver", "account": <account> }`. The list
  names one account, `temrax-approver`, a dedicated machine account of the owner's: no member of the
  organization, and its credentials never sit where agents work. So a narrowing revision, a scope
  addition included, names `{ "role": "approver", "account": "temrax-approver" }`, and the architect
  writes it only on the owner's word. In single-user mode that stays a text rule (Limits, below).
- The head file that was stored is the file every later step of the package passes as `--contract`:
  `temrax verify`, the pinned gate launcher and `temrax gate accept`.

## The store

Revisions live in the contract store under `evidence.git.contractRef` of the configuration
(`refs/temrax/contracts`), in the records repository of the own gate: the main folder, which every
worktree shares. The store only grows; a stored revision is never replaced. It is a local ref and
is not pushed.

## Writing a head

From the main folder, after `git fetch origin`:

```text
node scripts/contract-head.ts --repository <records repository> --head <head file> [--git <git>]
```

`--git` takes an absolute path; without it the command runs the Git the review starter runs by
default. The command reads the configuration at the tip of `origin/main` of the records repository, never a
working tree: the store's ref, the approvers and the model profiles come from there. It writes the
head as the package's next revision and prints one JSON line, `{"outcome":"stored", "package",
"revision", "digest", "repeated"}`, with exit 0. Writing the package's current revision again is
`repeated` and changes nothing. Every refusal prints `{"outcome":"refused", "code", "message"}`,
exits 3 and writes nothing:

| Code                          | Cause                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------ |
| `usage`                       | an unknown, repeated or missing option, or a path that is not absolute                           |
| `base_unknown`                | the records repository has no `origin/main`                                                      |
| `config_unreadable`           | the configuration at the base is missing or refused by the configuration reader                  |
| `contract_store_unconfigured` | the configuration at the base is older than version 5 and names no contract store                |
| `head_unreadable`             | the head file is missing, no file, or larger than 1 MiB                                          |
| `invalid_contract`            | the file is no contract head of version 2 (version 1, a doubled key, a field outside the schema) |
| `profile_unknown`             | the architect names a profile that is not a model profile of the base                            |
| `chain_broken`                | the revision is not the next one, or it names another predecessor                                |
| `approver_unlisted`           | the approver is not listed at the base, compared ignoring case                                   |
| `narrowing_unapproved`        | the revision narrows its predecessor without a listed approver                                   |
| `contract_store_broken`       | the store's ref names history outside the store's form                                           |

**Limits, in single-user mode.** Who runs the command and whether the named approver authorized the
narrowing stay text rules. A local move of the ref back to an older commit is not detected (a later
commit that drops a revision is). Team mode makes both mechanics later.

## Template

Temrax has no image surfaces, so `surfaces` stays empty: "none" is stated, not omitted. The scope is
the package's path prefixes (a prefix ending in `/` covers its folder, any other prefix exactly that
path); `scope`, `risks` and each criterion's `tests` are sorted and unique.

```json
{
  "schemaVersion": 2,
  "kind": "contract-head",
  "package": "M7.1",
  "scope": ["docs/design/", "packages/gate/src/", "packages/gate/test/"],
  "risks": ["merge-path"],
  "criteria": [
    {
      "id": "gate-decides-at-the-landing-commit",
      "tests": ["packages/gate/test/compose.test.ts"]
    }
  ],
  "protective": true,
  "surfaces": [],
  "revision": 1,
  "previous": null,
  "authorizer": { "role": "architect", "profile": null }
}
```

For revision `n` above 1, `previous` is the `digest` the command printed for revision `n - 1`.
