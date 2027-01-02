# Project test commands

Built-in presets configure [JavaScript and TypeScript](../technologies/javascript.md),
[Python](../technologies/python.md), [Java, Kotlin and Android](../technologies/java.md),
[.NET (C#, F#, Visual Basic)](../technologies/dotnet.md), [Go](../technologies/go.md), [Rust](../technologies/rust.md),
[C and C++](../technologies/cpp.md), [PHP](../technologies/php.md), [Ruby](../technologies/ruby.md),
[Scala](../technologies/scala.md) (sbt) and [Swift](../technologies/swift.md) (Swift Package Manager)
automatically with plain `temrax init`. [Dart and Flutter](../technologies/dart.md) and
[Elixir](../technologies/elixir.md) are recognized and named under `notRun` with their setup flags.
Any other project names its own test commands with `--test-command` and `--test-reports`.
Temrax runs each command, reads the test reports it writes and decides from both. This is
[support tier](../requirements/stack.md) one. Each selected command runs its whole suite.

## Configuration

Configuration version 10 adds `evidence.stack.commands` and `evidence.stack.environment`. They
belong to the adapter `command`. Temrax reads them from the base commit only. A pull request that
changes them is still judged by the commands of its base.

A single-user project with a Maven back end and a web front end requires both verification
and the gate for `temrax deliver`.

```json
{
  "schemaVersion": 10,
  "operation": { "mode": "single-user" },
  "evidence": {
    "verify": { "effectLevel": "required" },
    "stack": {
      "adapter": "command",
      "commands": [
        {
          "name": "backend",
          "cwd": "backend",
          "tool": "./mvnw",
          "wrapper": ["backend/.mvn/wrapper/", "backend/mvnw", "backend/mvnw.cmd"],
          "args": ["--batch-mode", "verify"],
          "format": "junit-xml",
          "reports": [
            {
              "files": "{module}/target/surefire-reports/TEST-*.xml",
              "modules": ["{module}/src/test/java/**/*Test.java", "!legacy"]
            },
            { "files": "{module}/target/failsafe-reports/TEST-*.xml", "optional": true }
          ]
        },
        {
          "name": "web",
          "cwd": "frontend",
          "tool": "npx",
          "args": [
            "--no-install",
            "vitest",
            "run",
            "--reporter=junit",
            "--outputFile={reports}/web.xml"
          ],
          "format": "junit-xml",
          "reports": [{ "files": "{reports}/web.xml" }]
        }
      ],
      "environment": ["JAVA_HOME", "MAVEN_OPTS"]
    }
  },
  "mergeGovernance": {
    "gate": { "effectLevel": "required" }
  }
}
```

For a restored .NET test project, use one command per project and target framework.
Choose `--test-format trx` at setup or use the following command in the configuration.
The reader accepts flat TRX from VSTest and Microsoft.Testing.Platform and
MSTest data rows in `InnerResults`. Each execution needs a unique ID. Repeated
display names are fine. Count the rows and ordinary tests once, excluding the
parent from the totals. A failed row makes the command red. If the parent
disagrees with its rows or the summary disagrees with the cases, the report is unreadable.
A failed run with zero results and all counters zero reports that the run failed without test
results and points to the test host and target runtime without quoting host output.

```json
{
  "name": "tests",
  "tool": "dotnet",
  "args": [
    "test",
    "./Shop.Tests.csproj",
    "-f",
    "net10.0",
    "--no-restore",
    "--disable-build-servers",
    "--results-directory",
    "{reports}",
    "--logger",
    "trx;LogFileName=tests.trx"
  ],
  "format": "trx",
  "reports": [{ "files": "{reports}/tests.trx" }]
}
```

| Field     | Meaning                                                                                                                                                                                                                                 |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | A unique identifier. It names the test step.                                                                                                                                                                                            |
| `cwd`     | The folder the command runs in. The repository root by default.                                                                                                                                                                         |
| `tool`    | A plain program name found on `PATH` outside the checkout, or `./name` for a wrapper script in `cwd`. Never a command line.                                                                                                             |
| `wrapper` | Required with `./name`: the files that make up the wrapper, relative to the repository root. An entry ending in `/` covers a folder. The script is one of them.                                                                         |
| `args`    | The arguments. `{reports}` stands for a fresh folder outside the checkout with an empty [images folder](../image-checks.md).                                                                                                            |
| `format`  | The report format. The installed readers decide which names exist. `junit-xml` is the minimum format. Use `exit-code` with `"reports": "stdout"` for a required check (such as a security or licence audit) that reports no test cases. |
| `reports` | Where the reports appear, or `stdout` when the command writes its one report to standard output.                                                                                                                                        |
| `paths`   | Optional `"repository"` or sorted unique repository-relative paths (`/`-terminated for folders) narrowing when this command runs.                                                                                                       |

There are at most 64 commands. The schema accepts a format it does not know. Verification then
refuses to start, so a new format needs no new configuration version.

On Windows a program name also finds a `.cmd` or `.bat` file, and `./mvnw` finds `mvnw.cmd`. Temrax
starts such a script through the command interpreter. It refuses arguments the interpreter would
change: `"`, `%`, `!`, `^`, `&`, `|`, `<` and `>`.

## Which commands run

By default every command runs. To limit a command, add `paths` to its entry in
`evidence.stack.commands`. These examples show the selection fields. Keep each command's
`format` and `reports` as well.

```json
[
  { "name": "backend", "tool": "mvn", "args": ["verify"], "paths": ["backend/", "shared/"] },
  { "name": "web", "tool": "npx", "args": ["vitest", "run"], "paths": ["shared/", "web/"] }
]
```

A change in `web/` runs only `web`. A change in `shared/` or a move from `backend/` to
`web/` runs both. **The project says what depends on what, and a dependency it forgets is
not tested.** This is why `temrax init` leaves the choice to the project.

Paths use `"repository"` or a sorted list of distinct files and folders relative to the repository
root, even for commands with a different `cwd`. End folder names with `/`. A command without `paths`
or with `"paths": "repository"` always runs and does not own paths for narrowing. Scope matching
for narrowing uses exact Git path case; if even one changed path matches no declared path list,
every command runs. The same applies to a change to `temrax.config.json` or a declared wrapper, or
an unknown change list (an empty difference stops at planning with `no_change`). If Git cannot list
the diff, Temrax compares both trees for the safety checks and runs all commands. An unreadable tree
still blocks verification. Wrapper changes still require a separate delivery.

Only the protected base supplies these rules. The plan stores the required steps.
`verify plan`, `verify run` and `deliver` explain path omissions in `skippedCommands`. The gate reads the
base and the Git diff again, checks the exact steps before accepting receipts and includes
the omissions in its gate report (kept in local refs).

### Changes to documents only

By default, changing a document runs every command. Give the tests their own `paths`
and add a small check that each plan has a title. With this setup, editing only
`docs/plan.md` runs just the title check. If any changed file matches no list, every
command runs. If a test reads a document, include it in that test's `paths` too.

<!-- prettier-ignore -->
```json
{
  "schemaVersion": 11,
  "evidence": {
    "stack": {
      "adapter": "command",
      "commands": [
        { "name": "tests", "tool": "node", "args": ["--test"],
          "paths": ["package.json", "src/", "test/"], "format": "exit-code", "reports": "stdout" },
        { "name": "titles", "tool": "node", "args": ["check-titles.mjs"],
          "paths": ["check-titles.mjs", "docs/"], "format": "exit-code", "reports": "stdout" }
      ]
    }
  }
}
```

## Green, red and blocked

Each command is one test step. Its result follows from the exit code and the reports, in this order:

1. **Red.** The exit code is not 0, or a report names a failed case. A failed case is red even with
   exit code 0.
2. **Blocked, `no_results`.** The exit code is 0, but a report is missing or unreadable, or no case
   passed. A skipped case did not run, so a suite of skipped cases is blocked. A command that could
   not be started is blocked too.
3. **Green.** The exit code is 0, every expected report is there and readable, no case failed and at
   least one passed.

A command declared with `"format": "exit-code"` and `"reports": "stdout"` is judged as one check
in the run's count: passed at exit code 0 and failed under its command name at any other numeric
exit code. A signal stop, start refusal or missing tool blocks the run without passing. Ordinary
test formats never pass without at least one passed test case.

The change is green only when every selected command is green. After the first red command the others do not
run. The rules for a second attempt, the runtime limit and the end of every started process are the
ones of every test step. See [the verify command](verify-command.md).

The answer of `temrax verify run` and `temrax deliver` has a `commands` list. For each command it
names what the user has to know, at most 20 entries of each kind:

- `failed`: the failed cases
- `reasons`: when a failed case's report carries its own failure message, the first lines of each
  message beside the test's name (cut at a line under fixed per-test and total limits, with control
  sequences removed and secret-shaped lines replaced by `[withheld]`). Absent when no report carries
  a message.
- `flaky`: the cases that passed only when the project's own tool ran them again. When Temrax ran the
  whole command again and it passed then, the answer has it in `retried` beside `commands`, with the
  cases that failed first. See [the verify command](verify-command.md).
- `problems`: a report that is missing or unreadable, with the folder and the way out. When a
  command ended with a non-zero exit code and left no report (such as a compile error), the first
  entry names the exit code instead of missing-report or `modules` advice, followed by the sanitized
  end of its output. When a failing command wrote some module reports and skipped another module,
  that module has the exit code instead of `modules` advice. For checkout report patterns matching
  Gradle's `build/test-results/.../*.xml` layout (root, `{module}/`, `**/`, or a fixed submodule
  prefix), Temrax also removes untracked `binary` files at execution time before the command runs
  (refusing tracked or unreadable `binary` paths without following symlinks; plan-time
  `report_tracked` stays unchanged) and records a problem whenever a module ends with fewer
  collected XML task folders (ignoring files under `binary/`) than test tasks that wrote binary
  results, blocking a partial green result regardless of exit code. Custom Gradle build or binary
  directories outside `build/test-results/` are outside this check.
- `stillRunning`: the processes the step still waited for ten seconds after its command had ended. Only
  what belongs to the step is named: on Windows by its job object, on Linux below the supervisor's
  helper, on macOS by the process group, which a daemon can leave.
- `output`: the absolute path of the file with what the command printed, only when it did not pass

On a GitHub runner, `temrax team check` keeps the last 8192 bytes per failing command for the
step summary, including when a command produces no report. The summary and the JSON field
`skippedCommands` identify each command omitted by its paths, the rules used, and the reason.
The count of commands left unstarted after a failure excludes these omissions.

When you repeat `deliver`, each test command may have written ignored files such as
`target/` or `build/`. Temrax checks the whole passing run. Each command must have started
with the files the previous command left, and the checkout must still match the last command's
result. A later command may overwrite an earlier cache. Editing, adding or removing an ignored
file after the run requires fresh tests. So does a gap in the recorded inputs. The tree, plan,
contract, tools and environment must still match. This check applies only to local delivery.

A step ends only when every process it started has ended. A compiler or build daemon therefore holds
it until the runtime limit. Switch daemons off in the arguments. Temrax shows the name and the
number of such a process in the terminal while it waits. Two helpers of the Microsoft compiler,
`vctip.exe` and `mspdbsrv.exe`, are ended when nothing else of the command is left.

Temrax cannot tell a result that a tool takes from its own cache from a new one. Turn that cache off
in the arguments, such as `-count=1` for `go test` and `--no-build-cache` for Gradle. Every preset
does this. `node --test`, Vitest and pytest take no result from a cache.

## The output of a command

A build that does not compile writes no report. Its cause stands only in what the command printed.
Temrax therefore keeps the output of a command that ended red or blocked, or that was stopped:

- The file is `output-<name>.log` in the folder of the run,
  `<home>/.temrax/state/verify/results/<run>/`. That is the private state of the user, never the
  checkout.
- It holds at most the last mebibyte of the output. When earlier bytes are missing, the first line
  says how many. When standard output is the report itself, it comes first and the rest after it.
- A second attempt replaces the output of the first. A command that printed nothing has no file.
- A green command leaves no file. While any command runs, its whole output lies in the private
  report folder of the run, which Temrax deletes at the end. After a run that was ended hard the next
  verification deletes it.
- Each report that names a failed test lies beside it as `report-<name>-<number>`, with the bytes the
  command wrote. At most 20 are kept, and the answer names them under `reports`.

Test output can contain private data, such as paths, names or values from a test database. The full
files stay on this computer and are never copied into a record, the observer journal, a pull request
or a comment; the answer itself carries only bounded, control-stripped, secret-checked excerpts for
failed tests (`reasons`) and compile errors (`problems`). Look at the file before you pass it on.
Temrax does not delete it. You can delete the output and the reports at any time. Leave
`verify-result.json` beside them, which `temrax observe` reads.

Whether the file could be written changes no result.

## Reports

Each entry of `reports` has a pattern in `files`. `*` stands for part of a name and `**` for any
folders. A pattern below `{reports}` looks in the new folder of this run. Any other pattern is
relative to `cwd` and must name a fixed folder when it has a wildcard. `{module}` at the start
stands for any folder below `cwd` and for `cwd` itself.

- Every entry must find a file, unless it is marked `"optional": true`. A command needs at least one
  entry that is not optional. What an optional entry finds counts like everything else.
- `modules` is a list of patterns that begin with `{module}`. Every folder with a tracked file that
  matches one of them must have a matching report with at least one case. One module without a report
  blocks the run. Reports of other folders are read as well.
- An entry of `modules` that begins with `!` names a folder. That folder and everything below it need
  no report. `"!."` takes out only `cwd` itself. Use it for a module whose tests are switched off.
- A file that matches several entries is read and counted once. It satisfies each of them.
- Before the command starts, Temrax deletes what an earlier run left at the patterns in the
  checkout. An old report can therefore never count.
- A folder that disappears during a search, such as the temporary folder of a build daemon, holds no
  report. One that is there but cannot be read is looked at twice. Then it stops the command before
  the start, or blocks a run that ended with exit code 0, with its name under `problems`.
- It deletes only files that Git does not track. A tracked file at such a place refuses the plan as
  `report_tracked`.
- Temrax never follows a symbolic link or a junction, neither to delete nor to read. A report behind
  a link counts as missing.
- No pattern reaches into `.git` or `node_modules`. Names are compared exactly, also on Windows. A
  report of more than 64 MiB is unreadable.
- Git must ignore the places in the checkout, as it does with `target/` or `build/`. A new file
  that Git does not ignore ends the run as `tree_changed`.

After the command has ended, Temrax copies all reports to its private folder and writes an index
with the path, the size and the SHA-256 of each. This index is the one report of the step. Its
digest in the receipt binds every single report.

For a command that exits successfully without a refusal, the index also records observations
from passing cases in those same bytes and from the command's temporary proof file. Each
name keeps up to two distinct values. The index marks withheld values, unreadable input and
overflow. Older indexes have no such field. Only a green run supplies observations, through
the original receipt of each test step. Observations do not change the run's verdict.

A command may append UTF-8 `name=value` lines ending in LF or CRLF to the file named by
`TEMRAX_PROOF` (1 MiB maximum), with names matching `[a-z][a-z0-9_-]{0,63}` as in
`docs/delivery/criteria.md`. Node's JUnit summary identifies its case names across reporter
versions. A passing subtest can still supply a value if a parent marked `todo` fails later
and the reporter records neither the parent's failure nor a skip of that subtest.

The reading of a JUnit report from a project command is more tolerant about form than
[the readers of the Node and Python runners](stack-runners.md) and as strict about results:

- It accepts a single `testsuite` as the root, foreign attributes and unknown elements. An unknown
  element that holds a suite, a case, a failure or an error makes the file unreadable.
- It counts the `testcase` elements itself. Names may repeat and may be missing.
- A case with a `failure` or an `error` failed, whatever a second run in the project says.
- A case that has only `flakyFailure` or `flakyError` passed. The answer names it as flaky.
- A case that its file marks as not run, such as `status="notrun"`, is skipped.
- A file whose totals name more tests, failures or errors than its cases show is unreadable or red,
  never green. When the totals name more skipped cases, the difference counts as skipped.

## Wrapper scripts

`mvnw` and `gradlew` lie in the repository, so they come from the change. A pull request that
touches a file under `wrapper` may touch nothing else. With any other file it is refused as
`wrapper_changed`. When an upgrade needs both, deliver the changes to the build files first and the
wrapper after them in its own pull request.

A changed wrapper can do no more than a changed test or build file. All of them run with the same
rights and could write a false report. They differ in what a reader sees: `gradle-wrapper.jar` is a
binary that nobody reads inside a feature change. With this rule the command of every ordinary
change is byte for byte the command of its base. An upgrade of the wrapper stays possible as its own
visible pull request, and only that one is judged by the new wrapper. Refusing every change would
leave no way to upgrade.

On Linux and macOS a wrapper needs its executable bit. Without it the plan is refused as
`tool_not_executable` and names the cure, `git update-index --chmod=+x mvnw`.

## Refusals before anything runs

| Reason                 | Cause                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| `commands_unsupported` | the adapter `command` has no commands, or another adapter has some                                |
| `format_unknown`       | no installed reader has the name in `format`                                                      |
| `tool_missing`         | the tool is not on `PATH` outside the checkout, or the wrapper is missing                         |
| `tool_not_executable`  | the wrapper has no executable bit                                                                 |
| `argument_unsafe`      | an argument for a Windows script holds a character the interpreter changes or ends in a backslash |
| `folder_missing`       | the change has no tracked file below `cwd`                                                        |
| `report_tracked`       | a tracked file lies where a report is expected                                                    |
| `wrapper_changed`      | a wrapper file changed together with another file                                                 |

`temrax deliver` works with [your merge queue](../delivery/your-merge-queue.md). It runs the commands on
your computer and queues exactly the verified head. The [server check](queue-gate.md) that runs
Temrax inside the queue refuses project test commands as `tool_missing`. A separate required workflow
can use `temrax team check` to test each merge group under its first parent's rules.

## Required workflow

Run `temrax team checkout` and `temrax team check` as separate steps of the required
`.github/workflows/temrax.yml` from main. The commands take no options. Give only checkout
a read-only `GITHUB_TOKEN`. It fetches the event commit and main into an empty workspace and
checks the Git parents (requiring a two-parent merge commit `(base, head)` whose stacked earlier
merge groups above `main`, if any, are single-parent commits). Install the project's tools between
the steps. Python projects use the same external interpreter as `deliver` through `TEMRAX_PYTHON`
or `VIRTUAL_ENV`.

Set `teamCheck` in configuration version 10 with `operation.mode` set to `single-user`.
With `workflow-pr`, check runs the first parent's tests on the proposed merge. With
`workflow-queue`, it admits a pull request without tests. Both modes test merge groups.
When a change edits the configuration, the proposed rules must also pass on a judging run; only
wrapper declarations already on the base authorize a standalone wrapper edit (`wrapper_changed`
stops a proposed wrapper list from self-authorizing config and code edits). The JSON answer names
the rules for each command, and the step summary shows failed cases. A `command_inputs_changed`
notice alone does not block the change.

Adding the switch to a project without it starts a setup trial under the proposed rules.
A manual dispatch tries the selected commit's own rules. Neither trial proves enforcement.
GitHub must require the workflow and the corresponding check or queue. The project tests
share the job and produce their own reports. Temrax cannot establish that the reports
describe what the tests actually did.

## Environment

A step receives a [fixed list of variables](verify-command.md). `environment` adds names for all
commands. The configuration holds names only. The value comes from the machine that runs Temrax and
enters the environment profile as a hash. A name without a value is left out.

Verification refuses these names, compared without case:

- every name that begins with `TEMRAX_`, which covers the credentials the configuration names
- a name that contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`, `CREDENTIAL` or `APIKEY`
- a name with `KEY`, `KEYS`, `PAT`, `PWD`, `AUTH` or `COOKIE` as one of its parts between underscores
- `NODE_OPTIONS` and every name that begins with `LD_` or `DYLD_`, because they change the program
  that watches the command

## Setup

`temrax init` recognizes a project by its committed files. It runs nothing of the project.

- A repository with only a Node or only a Python project keeps its adapter and its configuration
  unless its preset refuses or hands over to test commands.
- A known technology, or several of them, gets one command each from a preset — including
  [Python](../technologies/python.md) (`uv`, Poetry, Hatch, Conda, pip/venv, and `unittest` via
  `.config/temrax-unittest.py`) and [Ruby](../technologies/ruby.md) (Bundler + RSpec with native
  `rspec-json` reports and Rails Minitest with `minitest-junit`).
- When covered technologies hold at least one test file and at least as many test files as refused
  technologies and markerless Python test folders, setup configures the covered technologies and
  lists every refused part under `notRun`. Otherwise a refusal stops setup and names every refused
  part largest-first before checking whether a root adapter stays. When an earlier setup already
  uses the Node or Python adapter and another covered technology is present, setup keeps that
  adapter and lists the other technology under `notCovered`.
- Tests a preset sees but its command does not start, because the build leaves them out, are listed
  under `notRun` with their folder, the build file and the reason. Setup stops only when no test is
  left.
- A project that already has test commands keeps them.
- For everything else the caller names the command. A named command replaces the automatic setup.
  Setup then says once what it would have run itself and which other tests it found, so the caller
  can check that the command runs them too:

```sh
temrax init --test-command "mvn --batch-mode verify" \
  --test-reports "**/target/surefire-reports/TEST-*.xml"
```

To keep everything that runs and only add a command, put `--add` before it. The command goes behind
the saved ones in `temrax.config.json` or, in a project without a configuration, behind the ones of
the automatic setup. All other settings stay, and a command that is already there is not added twice. The same command
with another report or format is refused, because one entry names all its reports:

```sh
temrax init --add --test-command "mix test" \
  --test-reports "_build/test/**/test-junit-report.xml" --test-folder api
```

`--add` needs a list of commands to extend. It refuses a project that keeps the Node or Python
adapter and a team setup, and changes nothing there.

After setup, the terminal and the JSON result show the first 20 entries across `notCovered` and
`notRun`, in that order. When more remain, `omitted` gives their count. Use `temrax init --json`
to get both lists in full on stdout without terminal notes. You can repeat this on the same
checkout while its configuration still matches the preset. Explicit test commands keep their own
configuration.

Repeat both options in pairs for several commands. Three more are optional:

- `--test-folder`: the folder a command runs in, once for all commands or once for each
- `--test-format`: the report format, once for all commands or once for each
- `--test-environment`: the name of one more variable, as often as needed

A command is one program with its arguments. Quotes keep words together. Temrax starts it without a
shell, so it refuses a pipe, a variable or a second command.

Setup takes a `--test-folder` and a `./name` only as Git spells them, the same on every platform. It
looks for the folder first and then for the script in exactly that folder. It refuses any other
spelling, such as `./mvnw.CMD` for a tracked `mvnw.cmd`, and names what Git holds. That is intended:
the configuration also runs where only the exact name opens, and setup never picks a file or a folder
that the caller did not name. It refuses both in a project without a commit as well.

Setup fills `wrapper` from the committed files. This list names the Windows twin of the script
whatever its case, because Windows opens it in any case and a change to it must come alone. For
`./mvnw` and `./gradlew` that is the script, its Windows twin and the folder `.mvn/wrapper/` or
`gradle/wrapper/`. For any other `./name` it is the script and its Windows twin alone. The result
names such a script as `scriptOnly`, because setup cannot know which further files it loads. Add
those under `wrapper` by hand.

A technology that Temrax recognizes but has no preset for is refused at setup with
`stack_unsupported` and the options to fill in. A repository without any project it recognizes is
refused with `stack_unknown`. Setup writes no file then. A repository that holds only documents gets
the commands for planning without a configuration, so nothing can be delivered there
([When there is no code yet](../delivery/plan-a-larger-request.md#when-there-is-no-code-yet)).

A preset is one file in `packages/cli/src/presets/`. It names the files that identify a technology.
For a project folder it answers the commands and the environment names, or a text that says why it
cannot. It sees and returns paths relative to that folder, and `init` adds the folder. A reader for
another report format is one file in `packages/cli/src/commands/formats/` and one entry in the list
beside it. It turns bytes into cases or refuses. It never decides whether a run is green.

## Image requests from test commands (`#526`)

Each project test command receives a fresh empty `{reports}/images` directory via
`TEMRAX_IMAGE_REPORTS`. Tests may write UTF-8 JSON image requests and static PNG, JPEG, or WebP
screenshots there (up to 16 KiB per request, 256 requests per batch, and 8 distinct pictures up to
5 MiB each) for `temrax image check --from-tests` and single-user `temrax deliver`. See
[Check a picture](../image-checks.md).
