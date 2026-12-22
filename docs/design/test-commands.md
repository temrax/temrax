# Project test commands

A project that is neither a plain Node nor a plain Python project names its own test commands.
Temrax runs them, reads the test reports they write and decides from both. This is
[support tier](../requirements/stack.md) one: the whole suite on every change, no impact selection
and no evidence reuse.

## Configuration

Configuration version 10 adds `evidence.stack.commands` and `evidence.stack.environment`. They
belong to the adapter `command`. Temrax reads them from the base commit only. A pull request that
changes them is still judged by the commands of its base.

A Maven back end with a web front end:

```json
{
  "schemaVersion": 10,
  "evidence": {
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
              "modules": "{module}/src/test/java/**/*Test.java"
            }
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
  }
}
```

One command that lets its tool choose the file names, as `dotnet test` does:

```json
{
  "name": "tests",
  "tool": "dotnet",
  "args": ["test", "--logger", "trx", "--results-directory", "{reports}"],
  "format": "trx",
  "reports": [{ "files": "{reports}/*.trx" }]
}
```

| Field     | Meaning                                                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | A unique identifier. It names the test step.                                                                                                                    |
| `cwd`     | The folder the command runs in. The repository root by default.                                                                                                 |
| `tool`    | A plain program name found on `PATH` outside the checkout, or `./name` for a wrapper script in `cwd`. Never a command line.                                     |
| `wrapper` | Required with `./name`: the files that make up the wrapper, relative to the repository root. An entry ending in `/` covers a folder. The script is one of them. |
| `args`    | The arguments. `{reports}` stands for a new, empty folder outside the checkout.                                                                                 |
| `format`  | The report format. The installed readers decide which names exist. `junit-xml` is the minimum format.                                                           |
| `reports` | Where the reports appear, or `stdout` when the command writes its one report to standard output.                                                                |

There are at most 32 commands. The schema accepts a format it does not know. Verification then
refuses to start, so a new format needs no new configuration version.

On Windows a program name also finds a `.cmd` or `.bat` file, and `./mvnw` finds `mvnw.cmd`. Temrax
starts such a script through the command interpreter. It refuses arguments the interpreter would
change: `"`, `%`, `!`, `^`, `&`, `|`, `<` and `>`.

## Green, red and blocked

Each command is one test step. Its result follows from the exit code and the reports, in this order:

1. **Red.** The exit code is not 0, or a report names a failed case. A failed case is red even with
   exit code 0.
2. **Blocked, `no_results`.** The exit code is 0, but a report is missing or unreadable, or no case
   passed. A skipped case did not run, so a suite of skipped cases is blocked.
3. **Green.** The exit code is 0, every expected report is there and readable, no case failed and at
   least one passed.

The change is green only when every command is green. After the first red command the others do not
run. The rules for a second attempt, the runtime limit and the end of every started process are the
ones of every test step. See [the verify command](verify-command.md).

Temrax cannot tell a result that a tool takes from its own cache from a new one. Turn that cache off
in the arguments, such as `-count=1` for `go test`.

## Reports

Each entry of `reports` has a pattern in `files`. `*` stands for part of a name and `**` for any
folders. A pattern below `{reports}` looks in the new folder of this run. Any other pattern is
relative to `cwd` and must name at least one fixed folder.

- Every pattern must find a file.
- With `modules`, `{module}` stands for a folder. Every folder with a tracked file that matches
  `modules` must have a matching report with at least one case. One module without a report blocks
  the run. Reports of other folders are read as well.
- Before the command starts, Temrax deletes what an earlier run left at the patterns in the
  checkout. An old report can therefore never count. A tracked file or a link at such a place
  refuses the run.
- Git must ignore the places in the checkout, as it does with `target/` or `build/`. A new file
  that Git does not ignore ends the run as `tree_changed`.

After the command has ended, Temrax copies all reports to its private folder and writes an index
with the path, the size and the SHA-256 of each. This index is the one report of the step. Its
digest in the receipt binds every single report.

The reading of a JUnit report from a project command is more tolerant about form than
[the readers of the Node and Python runners](stack-runners.md) and as strict about results. It
accepts a single `testsuite` as the root, foreign attributes and unknown elements. It counts the
`testcase` elements itself. A file whose totals name more tests, failures or errors than its cases
show is unreadable or red, never green.

## Wrapper scripts

`mvnw` and `gradlew` lie in the repository, so they come from the change. A pull request that
touches a file under `wrapper` may touch nothing else. With any other file it is refused as
`wrapper_changed`.

A changed wrapper can do no more than a changed test or build file. All of them run with the same
rights and could write a false report. They differ in what a reader sees: `gradle-wrapper.jar` is a
binary that nobody reads inside a feature change. With this rule the command of every ordinary
change is byte for byte the command of its base. An upgrade of the wrapper stays possible as its own
visible pull request, and only that one is judged by the new wrapper. Refusing every change would
leave no way to upgrade.

## Environment

A step receives a [fixed list of variables](verify-command.md). `environment` adds names for all
commands. The configuration holds names only. The value comes from the machine that runs Temrax and
enters the environment profile as a hash. A name without a value is left out.

Verification refuses these names, compared without case:

- every name that begins with `TEMRAX_`, and every name the configuration uses for a credential
- a name that contains `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `PASSPHRASE`, `CREDENTIAL` or `APIKEY`
- a name with `KEY`, `KEYS`, `PAT`, `PWD`, `AUTH` or `COOKIE` as one of its parts between underscores
- `NODE_OPTIONS` and every name that begins with `LD_` or `DYLD_`, because they change the program
  that watches the command

## Setup

`temrax init` recognizes a project by its tracked files. It runs nothing of the project.

- A repository with only a Node or only a Python project keeps its adapter and its configuration.
- A known technology, or several of them, gets one command each from a preset.
- For everything else the caller names the command:

```sh
temrax init --test-command "mvn --batch-mode verify" \
  --test-reports "**/target/surefire-reports/TEST-*.xml"
```

`--test-format` and `--test-environment` are optional. Repeat both main options in pairs for
several commands.

- A technology that Temrax recognizes but has no preset for is refused at setup, with the options to
  fill in.

A preset is one file in `packages/cli/src/presets/`. It names the files that identify a technology
and answers the commands for a project folder. A reader for another report format is one file in
`packages/cli/src/commands/formats/` and one entry in the list beside it. It turns bytes into cases
or refuses. It never decides whether a run is green.
