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
2. **The shared container.** `container ls --all --no-trunc --filter name=<container>` finds the
   container whose name is exactly the configured one; `container inspect` reads it. It is the
   adapter's own only when its name, image, labels `temrax.provider=postgres-docker` and
   `temrax.adapter=1`, the single published port `127.0.0.1:<port>` → `5432/tcp` and one
   `POSTGRES_PASSWORD` of 64 hex digits (and no `POSTGRES_USER` or `POSTGRES_DB`) are what the adapter
   creates. Any other container of that name is foreign: it refuses `conflict` and is never started,
   changed or removed. Without a container of that name the adapter creates it with `container run
--detach`; the password is generated per container and reaches Docker through the client's
   environment (`--env POSTGRES_PASSWORD`), never an argument. A creation refused because another
   caller created the container first is judged by what exists afterwards. A stopped own container
   (`exited`, `created`) is started with `container start`, never recreated; the adapter never stops
   or removes the shared container, and `release` and `reap` only drop databases.
3. **Ready.** `pg_isready` inside the container over `127.0.0.1:5432` until it answers 0; exit codes
   1 and 2 wait until the deadline (`deadline_passed`), any other code is `tool_failed`.
4. **Template and clone.** One `psql` script on standard input, over the container's local socket,
   with `statement_timeout` and `lock_timeout` set to the time left. It refuses `conflict` when the
   holder's lease database already exists (a resource leased twice). Otherwise it takes the builder
   lock (`pg_advisory_lock`, released with the session even when the session dies), and if the
   template `temrax_template_1` is not published it creates `temrax_b_<acquisition>` from
   `template0` (UTF-8, locale `C`), marks it a template without connections and publishes it by one
   rename. Then it creates `temrax_l_<acquisition>` from the template and compares owner, access
   list, encoding, locale, connection limit and role settings of both. A differing clone is dropped
   and refused `conflict`.
5. **Answer.** `leased` with the lease id `temrax_l_<acquisition>` and the run environment
   `PGHOST=127.0.0.1`, `PGPORT`, `PGDATABASE`, `PGUSER=postgres`, `PGPASSWORD` and `DATABASE_URL`.
   The run environment is never persisted, logged or part of an error.

The template is empty in this version; filling it (migrations, seed data) belongs to a later stack
provider and changes its name.

### Ending

Every script sets the application name `temrax-<acquisition>` for the holder's sessions.

| Operation | Lane                   | What it does                                                                                      | `ended` when                                    |
| --------- | ---------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `release` | `holder-<acquisition>` | terminates the holder's sessions, drops its build and lease databases                             | no database of the holder and no session remain |
| `cancel`  | `cancel-<acquisition>` | terminates the holder's sessions (its run's and a running build), drops its build database        | no build database and no session remain         |
| `reap`    | `reap-<acquisition>`   | as `release`, with or without a recorded lease (a lease recorded as pending is found by its name) | no database of the holder and no session remain |

A lease id other than the holder's own refuses `conflict` before any call. Without a container of
the configured name nothing of a lease can remain, so the end is `ended`; a foreign container
refuses `conflict`; anything else that is not proven is `unconfirmed` with `end_unconfirmed`.
`status` creates and starts nothing: no container is `available: false` with no leases; a foreign
or stopped container is `available: false` with leases unknown (`null`); a running, ready own
container lists the lease databases; an unreadable answer is `null` throughout.

### Reading answers

Docker and PostgreSQL output is the external boundary and is read exactly. Docker's answers are its
own JSON (`--format {{json .}}`), decoded through `decodeExternalFormat` with the observed client API
version; a list answer is one JSON object per line, an inspect answer one object, each read by its
own properties and types. Every `psql` script ends in one JSON line PostgreSQL builds itself
(`json_build_object`) with the format `temrax-postgres-1`; the whole output must be exactly that
line, with exactly the expected keys and types. An unknown format, an extra or missing key, a
negative count or a second line is never success. Exit codes come from the supervisor's confirmed
end; standard error is never read. Calls between Temrax modules are trusted.

PostgreSQL 14 or later is required (`pg_terminate_backend` with a timeout, `DROP DATABASE … WITH
(FORCE)`).

## Evidence

`test/` holds the cases for every platform: `none`, the stub provider through `bindResources`, and
`postgres-docker` against an invented Docker that answers from recorded samples (Docker 29 with the
client at API 1.44, PostgreSQL 18; ids, names, port and password replaced by visibly invented
values). The cases against a real Docker are the bench case `resources-docker.test.ts` of `@temrax/bench`: they
run with `TEMRAX_DOCKER_EVIDENCE=1` (the CI job `resources-docker` on `ubuntu-latest`), and are
skipped elsewhere with the named gap.
