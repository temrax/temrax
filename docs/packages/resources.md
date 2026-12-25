For contributors and integrators reading `@temrax/resources` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/resources

The resource providers `none` and `postgres-docker` (REQ-SLOTS-002) behind the `ResourceAdapter`
interface of `@temrax/core/execution`. The package depends on `@temrax/schema` and `@temrax/core`
only (dependency table row 3): it imports neither slots nor the supervisor, and slots import no
provider. The entry layer builds the adapters and hands them to `bindResources`, so a replacement
provider, a stub included, needs no change to slots. The provider `compose` (REQ-SLOTS-005) comes
after version 1.

## `none`

`noneAdapter()` (`@temrax/resources/none`): a resource that does not exist outside Temrax. `lease`
succeeds before its deadline with the lease id `none` and an empty run environment; it refuses
`deadline_passed` at or after the deadline, `cancelled` when the request's signal is aborted, and
`invalid_settings` for a resource of another provider. `release`, `cancel` and `reap` are `ended`,
because nothing of a lease can remain; `status` is available with no external leases.

## `postgres-docker`

`postgresDockerAdapter(options)` (`@temrax/resources/postgres-docker`) keeps one PostgreSQL
container per configured resource (`container`, `port`, `image`; configuration version 3) and gives
every lease a database of its own.

| Option        | Meaning                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `docker`      | absolute path of the Docker command-line client                                                                                     |
| `cwd`         | absolute working folder of every call                                                                                               |
| `environment` | the caller's environment; only the names a Docker client needs (`PATH`, home and profile folders, `TEMP`, `DOCKER_*`) are passed on |
| `execution`   | a supervised execution per lane (the supervisor's streaming execution); the adapter runs one call per lane at a time                |
| `clock`       | epoch milliseconds, default `Date.now`                                                                                              |
| `pollMs`      | pause between readiness checks, default 500                                                                                         |
| `endWaitMs`   | longest wait of `release`, `cancel`, `reap` and `status`, default 120000                                                            |

Lanes are `holder-<acquisition>` (lease and release), `cancel-<acquisition>`, `reap-<acquisition>`
and `status`; the entry layer maps each lane to a supervisor job directory, which admits one active
generation. The adapter never starts a process itself.

### What a lease does

1. **Docker.** `docker version` must report the client API version `1.44` (the adapter sets
   `DOCKER_API_VERSION=1.44`, so every answer has that version's shape) and a Linux daemon. A failed
   call is `unavailable`; an answer that does not decode, or another API version, is `tool_failed`.
2. **The shared container.** `container ls --all --no-trunc --filter name=<container>` lists the candidates (at most 32; more refuse), and `container inspect` reads each one: the container whose inspected name is exactly the configured one is it, and absence is proven only when every candidate is another container; a list row's own text never decides. It is the
   adapter's own only when its name, image, labels `temrax.provider=postgres-docker` and
   `temrax.adapter=1`, the single published port `127.0.0.1:<port>` → `5432/tcp` and one
   `POSTGRES_PASSWORD` of 64 hex digits (and no `POSTGRES_USER` or `POSTGRES_DB`) are what the adapter
   creates. Any other container of that name is foreign: it refuses `conflict` and is never started,
   changed or removed. Without a container of that name the adapter creates it with
   `container run --detach`. Every step is judged by what Docker shows afterwards, not by its exit
   code, because another caller may create or start the same container at the same moment: the
   adapter creates at most once and starts a stopped own container (`exited`, `created`) at most
   once per lease, then waits a bounded while for it to run (`unavailable` otherwise). It never
   recreates, stops or removes the shared container; `release` and `reap` only drop databases and
   roles.
3. **Ready.** `pg_isready` inside the container over `127.0.0.1:5432` until it answers 0; exit codes
   1 and 2 wait until the deadline (`deadline_passed`), any other code is `tool_failed`.
4. **Probe.** A first `psql` script reports whether the holder already has a lease database (a
   resource leased twice: `conflict`, and nothing is removed) or leftovers of an earlier attempt that
   ended before its answer (its build database or role: reaped first). Only after this probe does
   the lease own what it makes: a lease script that fails, or whose answer is unknown, is followed by
   a `reap` of the holder.
5. **Template, role and clone.** One `psql` script on standard input, over the container's local
   socket, with `statement_timeout` and `lock_timeout` set to the time left. It closes the
   maintenance databases `postgres` and `template1` to everyone but superusers, takes the builder
   lock (`pg_advisory_lock`, released with the session even when the session dies), and if the
   template `temrax_template_1` is not published, creates `temrax_b_<acquisition>` from
   `template0` (UTF-8, locale `C`), marks it a template without connections and publishes it by one
   rename. Then it creates the holder's login role `temrax_r_<acquisition>` (no superuser, no
   database or role creation, no replication) with a password generated for this lease, of which the
   server receives only the SCRAM-SHA-256 verifier; clones `temrax_l_<acquisition>` from the
   template, owned by that role and closed to everyone else; and checks encoding, locale, connection
   limit and role settings against the template, the owner, the access list and the role's
   attributes. A clone that differs is refused `conflict` and reaped.
6. **Answer.** `leased` with the lease id `temrax_l_<acquisition>` and the run environment
   `PGHOST=127.0.0.1`, `PGPORT`, `PGDATABASE`, `PGUSER=temrax_r_<acquisition>`, `PGPASSWORD` and
   `DATABASE_URL`. The superuser's password stays in the container's configuration: it is never
   handed to a holder, stored or used to log in (administration runs over the local socket); the full
   `container inspect` answer carries it in the supervised output, where the adapter checks only its
   form. The run environment is never persisted, logged or part of an error.

A holder's role reaches only its own database: not another holder's, not `postgres` or
`template1`, not the template (which allows no connections and which it cannot alter). The template
is empty in this version; filling it (migrations, seed data) belongs to a later stack provider and
changes its name.

### Ending

Every script sets the application name `temrax-<acquisition>` for the holder's sessions. A holder's
sessions are those with that application name, its role, or a connection to one of its databases.

| Operation | Lane                   | What it does                                                                                                | `ended` when                                            |
| --------- | ---------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `release` | `holder-<acquisition>` | stops the role's logins, terminates the holder's sessions, drops its build and lease databases and its role | no database or role of the holder and no session remain |
| `cancel`  | `cancel-<acquisition>` | terminates the holder's sessions (its run's and a running build), drops its build database                  | no build database and no session remain                 |
| `reap`    | `reap-<acquisition>`   | as `release`, with or without a recorded lease (a lease recorded as pending is found by its names)          | no database or role of the holder and no session remain |

PostgreSQL refuses to drop a database marked as a template, and a mark can come from a crash between
marking and publishing a build, or from the lease role on the database it owns: every ending script
clears the mark of each database it drops first, and `release` and `reap` first stop the role's
logins (`NOLOGIN`), so nothing reconnects in between. A lease id other than the holder's own
refuses `conflict` before any call. Without a container of the configured name nothing of a lease
can remain, so the end is `ended`; a foreign container refuses `conflict`; anything else that is not
proven is `unconfirmed` with `end_unconfirmed`. `status` creates and starts nothing: no container is
`available: false` with no leases; a foreign or stopped container is `available: false` with leases
unknown (`null`); a running, ready own container lists the lease databases; an unreadable answer is
`null` throughout.

### Reading answers

Docker and PostgreSQL output is the external boundary and is read exactly. Every JSON text is first
walked token by token: a member name repeated in one object refuses (where `JSON.parse` would keep
the last), and in PostgreSQL's answers every number must be a plain non-negative integer token (no
sign, fraction or exponent, so `-1e-400` cannot become zero). Docker's answers are its own JSON
(`--format {{json .}}`), decoded through `decodeExternalFormat` with the observed client API version;
a list answer is one JSON object per line, an inspect answer one object, each read by its own
properties and types. Every `psql` script ends in one JSON line PostgreSQL builds itself
(`json_build_object`) with the format `temrax-postgres-1`; the whole output must be exactly that
line, with exactly the expected keys and types. An unknown format, an extra, missing or repeated
key, a count that is not a non-negative integer or a second line is never success. Exit codes come
from the supervisor's confirmed end; standard error is never read. Calls between Temrax modules are
trusted.

PostgreSQL 14 or later is required (`pg_terminate_backend` with a timeout, `DROP DATABASE … WITH
(FORCE)`, SCRAM-SHA-256 authentication over TCP).

## Evidence

`test/` holds the cases for every platform: `none`, the stub provider through `bindResources`, and
`postgres-docker` against an invented Docker that answers from recorded samples (Docker 29 with the
client at API 1.44, PostgreSQL 18; ids, names, port and password replaced by visibly invented
values). The cases against a real Docker, among them the isolation of a holder's role, are the bench case `resources-docker.test.ts` of `@temrax/bench`: they
run with `TEMRAX_DOCKER_EVIDENCE=1` (the CI job `resources-docker` on `ubuntu-latest`), and are
skipped elsewhere with the named gap.
