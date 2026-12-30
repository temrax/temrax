# The personal-host allowance

Package M1.A0, REQ-SEC-006: subscription routes stay personal, and a server uses only the API
route. A subscription login belongs to one person on one machine. Before this package nothing in
the router stopped a CI job or a server from calling a client on its subscription. Now the router
allows a subscription only on a host the operator marked as personal, for the providers the mark
names, and never in a CI run.

## The mark

One host-local record, written by `temrax host mark-personal` and removed by `temrax host unmark`.

- Place. Windows: the local, non-roaming application data folder, `Temrax\host\personal-host.json`.
  Elsewhere: `~/.temrax/state/host/personal-host.json`. The place derives from the platform, the
  process environment and the home folder; no option, configuration or repository file moves it.
- Fields, read exactly: `schemaVersion: 1`, `kind: "personal-host"`, `host`, `subscription`,
  `markedAt`, and nothing else.
  - `host` is the SHA-256 digest of the machine's host name and the user name. A record bound to
    another host or user is no mark.
  - `subscription` is a list of provider ids in the registry's form (lower-case letters, digits and
    hyphens, starting with a letter), each once, at least one. It is not a fixed list: `openai` and
    `anthropic` today, `google` once its adapters exist, without a new mechanism. An id no adapter
    carries is kept and changes nothing. One id outside the form makes the whole record malformed.
  - `markedAt` is the time as Temrax writes it (`Date.toISOString`).
- The record is a regular file, not a link, at the expected place: each folder the CLI owns on the
  way (`Temrax` and `host` on Windows; `.temrax`, `state` and `host` elsewhere) is a real folder,
  not a link, and the file that is read is the one that was looked up. On POSIX the record and
  those folders belong to the user and no other user may write them. At most 4 KiB, UTF-8, JSON
  without duplicate keys.
- A missing, unreadable, malformed, wrong-version, wrong-kind or differently bound record, a link,
  and a folder in the wrong place are no mark. The reader is strict code (`readPersonalHost`,
  `packages/router/src/host.ts`), as for the remembered qualifications; the mark has no schema file.
- The mark holds no key and no credential (REQ-SEC-001).

## The CI predicate

Read first, on the process environment as the process got it, before the reduction a client child's
environment gets. A CI run is one where `CI` is set to anything but empty, `0` or `false`, or one of
`GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `JENKINS_URL` or `TF_BUILD` is present with any value.
Names are compared without case; values are compared exactly. In a CI run no allowance is returned,
mark or not, and `temrax host mark-personal` refuses (`host_in_ci`).

## The allowance and where it is enforced

`readPersonalHost(place)` returns an allowance object, or `null`. Only the router makes one: it
keeps the covered providers itself, so an object of the same shape, or a changed copy, covers
nothing (`coversSubscription`). It is enforced at three places of the router's public API:

1. The subscription factories. `claudeCliProvider` with billing `subscription` needs an allowance
   that covers `anthropic`, `codexCliProvider` one that covers `openai`; without it construction
   throws `RouterRefusal` `subscription_not_personal`.
2. `dispatch`, and through it `runJob`. An effective `subscription-only` route, configured or
   derived from a caller of the reviewer's own provider, whose provider the allowance does not
   cover is refused with `subscription_not_personal` before any call; `runJob` turns that into a
   blocked result with that cause.
3. Availability under `api-first`. A subscription adapter of a provider the allowance does not cover
   is not available, whoever registered it: no billing switch goes to it, and the attempt's outcome
   stands.

The CLI reads the allowance once per command (`route`, `review run`, `doctor`) and passes it on:
`jobAdapters` registers no subscription adapter it does not cover, and the dispatch context carries
it. `temrax doctor` reports the mark as `host.personal` (`marked`, `unmarked`, `ci`, or blocked
`mark_refused` with the reader's reason and an operator step) and does not run a subscription
profile probe it does not cover (blocked `subscription_not_personal`, no launch).

The allowance changes nothing about when a switch happens; it only removes the subscription from
the hosts and runs it does not cover.

## Stated limits

- A clone of a machine with the same host name, the same user and a copied local folder is not told
  apart from the original.
- On Windows the access list of an existing folder is not checked; the CLI creates the mark's
  folders with an access list of the user's own, as for its other places.
- The place and the environment are a seam of the reader (`PersonalHostPlace`), as every host fact
  of the CLI is. A program that uses the router as a library and hands in another environment or
  home folder chooses its own answer; the CLI always hands in its own process's.

## Observer and costs

A refusal is a structured stop, `subscription_not_personal`, in the result and the router job
record, and no call is made, so there is no cost. The mark's state is not telemetry. On a server
and in CI no subscription call can happen, so the only dollar path left there is the API budget.

## Operating a personal host

After installing a version with this check, an operator of a personal machine marks it once, for
the providers whose subscription may be used there:

```sh
temrax host mark-personal --subscription "openai,anthropic"
```

`temrax host unmark` removes the mark; `temrax doctor` shows its state.
