# Criteria and Verified

To reach **Verified**, a change names the results the user asked for before editing, and the tests
report the values they observed on the delivered commit. Temrax compares both values as exact text
(`107.7` is not `107.70`) before merging.

## What a criterion is

Write one line per requested result into a commit message on your branch—ideally in the first,
empty commit before changing code. Two statements need two lines. Take the expected value from the
user's request, not from your code, and copy a message or number the user gave exactly as written.
Ask for something a test can measure (for example, the refusal message or code rather than `refused`:
`Criterion empty-order: an order without items is refused with this message => Order is empty`).
Write the short value itself, not a sentence: Temrax compares it as text. Then let the test that
checks that result report the value it measured, under the same name, as its last line after its
assertions. Report what the test measured, never the expected text itself.

Temrax reads all commits on the branch that are not yet on the default branch. A criterion named
after files already changed still counts and is marked as named later.

## The five forms

```text
Criterion <name>: <what is requested> => <expected value>
Criterion <name> in <file>: <what is requested> => <exact line>
Criterion <name> open: <reason>
Criterion <name> dropped: <reason>
Criterion none: <reason>
```

- **Names:** lowercase letters, digits, `-`, or `_`, starting with a letter (`[a-z][a-z0-9_-]{0,63}`,
  maximum 50 active criteria per branch; `none` is reserved, and names of configured test commands
  are reserved for mandatory checks).
- **Text, expected value, and reason:** 1 to 200 characters, single line, UTF-8, no control
  characters (staying within 100 characters per line avoids commit-linter refusals). Separated at
  the first space-padded arrow (`" => "`).
- **File lines (`in <file>`):** proven when the exact line (ignoring leading and trailing spaces)
  is present in the delivered version and was not yet present on the default branch.
- **Fixing mistakes without rewriting history:** a later commit on the branch overrides an earlier
  one. Only an unreadable line gets a generated id (such as `line-3f2a91c0`), which you clear with
  `Criterion line-3f2a91c0 dropped: <reason>`. A valid name with a typo is dropped directly by
  that misspelled name (for example `Criterion balnce-after dropped: typing error, now balance-after`).
  If two lines in the same commit or on merged branches give different expectations for the same
  name, the criterion stays open until a later commit settles or drops it.
- **`open` and `none`:** both avoid the one-time stops, but never reach **Verified** (even one open
  criterion beside ten proven ones makes the delivery **Checks passed, proof open**).

## One-time stops

When `temrax deliver` runs on a branch, naming and reporting each have their own stop—at most two
stops total per branch on this computer, never the same gap twice and never a third (each stop shows
every gap visible at that moment and saves the note for each gap it showed; landing clears all saved
notes for that branch):

- **Unnamed results (before tests — `Nothing was tested or merged yet.`):** stops once if no
  criterion is named at all and `AGENTS.md` on the base branch already contains
  `Criterion <name>: <request> => <value>`.
- **Named criteria and reporting (at most once per branch):** its own separate stop, either before
  tests (`Nothing was tested or merged yet.` — unreadable line, conflicting duplicate, reserved test
  command name, named criterion absent from every file of the commit, an `in <file>` line that is
  not new, or a test that writes the expected text itself as a literal instead of reporting a
  measured value: `The test writes the expected text itself for: <names>.`) or after passing tests
  (`The tests passed. Nothing was merged yet.` — when the green run reports no value for a requested
  criterion, or when an automatic refresh from the default branch introduced a literal expected
  value, stopping before push, gate, or paid image checks and showing the reporting line for your
  tool).

Follow the numbered steps in the message, push, and run `temrax deliver` again. If nothing was named
and you add a criterion without reporting its value, the separate criteria stop still fires once; if
you ignore the unnamed-results stop and name nothing, it does not repeat; if you name the result and
report the expected value after the first stop, there is no second criteria stop. On the next call
after a stop, Temrax skips every gap already shown, runs or reuses the required checks (a commit
with no file changes, such as `open` or `dropped`, reuses the green run without running tests
again), and can still refuse for other reasons (such as a failing test, a differing reported value,
or a missing required review); if every check passes and the change lands with an unresolved
criterion gap, it is recorded as **Checks passed, proof open** with its exact reason. A shallow
clone that holds only part of the branch's history can miss criteria: `temrax deliver` includes the
`git fetch --unshallow` step as part of the first stop together with any other visible gap (not as a
third stop), and until the full history is fetched the delivery stays **Checks passed, proof open**.

A **differing reported value** (`result_differs`, exit 1) is not a stop—it fails delivery like a
red test and merges nothing, even if every test passed.

## What `Verified` means

A landed change is **Verified** only when:

1. at least one criterion was named and not dropped,
2. every active criterion was proven on the delivered commit,
3. no unreadable criterion line remains open,
4. every required test, check, and review passed on that exact head and tree—and in a single-user
   project with a required review, every counted review read the user's request via
   `--request-file`, and
5. both local records (gate decision and `delivery-proof`) were written.

Whenever a **Verified** delivery has a **dropped criterion**, a **changed expected value**, or a
**result proven by a line in a file** instead of a test, that fact always appears **in the same
sentence as the word `Verified`**:

- `Verified: 2 of 2 criteria, checked by tests.`
- `Verified: 2 of 2 criteria, checked by tests; 1 dropped: balnce-after (typing error, now balance-after).`
- `Verified: 2 of 2 criteria, checked by tests; 1 expected value changed: units-after (first 3, now 2).`
- `Verified: 2 of 2 criteria, 1 checked by a test, 1 by a line in docs/setup.md.`
- `Verified: 1 of 1 criterion, checked by a line in docs/setup.md.`
- `Verified: 1 of 1 criterion, checked by a test and by <model>.`
- `Verified: 2 of 2 criteria, reviewed by <model>: 1 checked by a line in a.md, 1 by a line in b.md.`

Deliveries whose checks passed without full proof land as **Checks passed, proof open** (for
example `Checks passed, proof open: 1 of 2 criteria proven. No test reported a value for units-after.`).
Deliveries recorded before a project's first `delivery-proof` record stay visible separately under
the earlier checks-only rule and do not count in new **Verified** totals. In a repository that
allows only squash merges, adding the first, empty commit makes a two-commit branch, so
`temrax deliver` hands the merge over (`"outcome": "verified"`, `next.merge`); run `next.collect`
after merging so the landed change shows as **Verified** on the page.

**Independent review (single-user projects).** When a single-user project requires a review for
the changed paths, write the user's request word for word into a file outside the checkout and
pass it with `temrax review run --request-file <file>`. The file is never committed or stored by
Temrax and goes to the reviewer's provider under the project's data release rules. Temrax masks
exact request lines of at least 20 characters after trimming their ends in review findings and
reports, so shorter lines, paraphrases, or partial quotes from a reviewer can remain visible in the
command output and in the local report under `refs/temrax/reports`; put nothing into the request
file that the reviewer's provider or your own Git database must not hold. The reviewer
compares the criteria and test code against those words (Temrax compares the reported values
itself and never sends observed values to the reviewer). Changing any criterion invalidates an
earlier approval at the gate; passing a different request text to
`temrax review run --request-file <file>` triggers a fresh review, whereas the gate does not read
the request file and cannot detect unsubmitted edits. A review run without `--request-file` cannot
establish completeness against the user's words: delivery reports
`The review did not see the user's own words.` and stays **Checks passed, proof open**. CI and
merge-queue workflows that verify reviews with criteria must fetch full Git history
(`fetch-depth: 0`), not a shallow clone.

**Limit.** Temrax proves that the delivered version reported the stated result, not that the agent
reported honestly or stated every requirement. A value written into the test by hand does not count
as proof; limit: Temrax does not detect a fixed value that goes through a variable. With single-user
review enabled and `--request-file` supplied, a second model compared the criteria and test code
against the request the agent provided; Temrax compares the reported values itself.

## Reporting values from tests

After the assertions, report each measured result under the name on its `Criterion` line.
For a refusal, report the message you observed. Examples include
`await t.test('empty-order=' + error.message, () => {});`,
`record_property("empty-order", str(error.value))`, `t.Attr("empty-order", err.Error())`
and, with Vitest 3.2 or later, `await annotate(error.message, 'empty-order');`.

Temrax reads passed tests of a passing run and compares values as exact text (`107.7` differs
from `107.70`). It withholds values over 200 characters, multi-line values and secrets.
A literal expected value leaves the criterion open, including two literal lines in one write.
Temrax looks for common spellings in the source. If a test input also contains `'item-count=2'`,
make the measured write explicit, for example `'item-count=' + count + '\n'`. Temrax can miss
a fixed value passed through a variable.

- In pytest, add `record_property` to the test parameters and call it once per name.
  If warnings under `xunit2` fail the test, set `junit_family` to `xunit1` in your existing pytest configuration.
- In Vitest 3.2 or later, take `{ annotate }` from the test context. For an older or unknown
  version, or when `{ annotate }` is unavailable (for example, a custom test wrapper), Node tests
  can use a project test command and the `TEMRAX_PROOF` file example below; in browser-sandboxed
  tests (such as Vitest browser mode) without Node file access, mark the criterion `open`.
- For the JavaScript file example (including Jest and Playwright), add
  `import * as fs from 'node:fs';` at the top of the file or `const fs = require('node:fs');` in CommonJS.
- With Go before 1.25, append a line per result to the file named by `TEMRAX_PROOF` when set.

Playwright with a project test command (`playwright.config.*`) can report values from Node test
code via `TEMRAX_PROOF` (browser-page code inside `page.evaluate` and Playwright with the simple
setup cannot report values yet).

<!-- prettier-ignore -->
| Tool | One line at the end of the test |
| --- | --- |
| Vitest 3.2+ (`async ({ annotate }) =>`) | `await annotate(String(x), 'balance-after');` |
| `node --test` (built-in adapter and project command; `async (t) =>`) | `await t.test('balance-after=' + x, () => {});` |
| pytest (built-in adapter and project command; fixture parameter `def test_...(record_property):`) | `record_property("balance-after", x)` |
| Go 1.25+ (`go-json`) | `t.Attr("balance-after", fmt.Sprint(x))` |
| JUnit 5 with Gradle 9.4+ (`TestReporter reporter`) | `reporter.publishEntry("balance-after", "" + x);` |
| Jest, Mocha, Bun, Node-side Vitest (older, unknown, or custom wrapper; project command) | `if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=' + x + '\n');` |
| Playwright (`playwright.config.*` project command, from Node test code) | `if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=' + x + '\n');` |
| Python `unittest` (without pytest) | `if p := os.environ.get("TEMRAX_PROOF"): f = open(p, "a", encoding="utf-8", newline="\n"); f.write(f"balance-after={x}\n"); f.close()` |
| Maven, older Gradle, JUnit 4, TestNG (Java) | `if (System.getenv("TEMRAX_PROOF") != null) Files.writeString(Path.of(System.getenv("TEMRAX_PROOF")), "balance-after=" + x + "\n", StandardOpenOption.CREATE, StandardOpenOption.APPEND);` |
| Maven, older Gradle, JUnit 4, TestNG (Kotlin) | `System.getenv("TEMRAX_PROOF")?.let { java.io.File(it).appendText("balance-after=$x\n") }` |
| .NET (C#) | `if (Environment.GetEnvironmentVariable("TEMRAX_PROOF") is string p) File.AppendAllText(p, $"balance-after={x}\n");` |
| Rust (`cargo-nextest`) | `if let Ok(p) = std::env::var("TEMRAX_PROOF") { use std::io::Write; writeln!(std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap(), "balance-after={x}").unwrap(); }` |
| C++ (CTest) | `if (const char* p = std::getenv("TEMRAX_PROOF")) { std::ofstream(p, std::ios::app) << "balance-after=" << x << '\n'; }` |
| C (CTest) | `const char *p = getenv("TEMRAX_PROOF"); if (p) { FILE *f = fopen(p, "ab"); if (f) { fprintf(f, "balance-after=%s\n", x); fclose(f); } }` |
| PHP (PHPUnit / Pest) | `if ($p = getenv('TEMRAX_PROOF')) { file_put_contents($p, "balance-after={$x}\n", FILE_APPEND | LOCK_EX); }` |
| Ruby (RSpec / Minitest) | `File.open(ENV["TEMRAX_PROOF"], "a:UTF-8") { |f| f.write("balance-after=#{x}\n") } if ENV["TEMRAX_PROOF"]` |
| Scala (sbt) | `sys.env.get("TEMRAX_PROOF").foreach(p => java.nio.file.Files.writeString(java.nio.file.Path.of(p), s"balance-after=$x\n", java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND))` |
| Swift (SwiftPM) | `if let p = ProcessInfo.processInfo.environment["TEMRAX_PROOF"], let f = fopen(p, "ab") { fputs("balance-after=\(x)\n", f); fclose(f) }` |
| Dart / Flutter | `if (Platform.environment['TEMRAX_PROOF'] case final p?) File(p).writeAsStringSync('balance-after=$x\n', mode: FileMode.append);` |
| Elixir (ExUnit) | `if p = System.get_env("TEMRAX_PROOF"), do: File.write!(p, "balance-after=#{x}\n", [:append, :utf8])` |

**`TEMRAX_PROOF` file rules:** when `TEMRAX_PROOF` is unset (outside Temrax), the line does
nothing. When Temrax sets it, append one UTF-8 line `<name>=<value>\n` (LF or CRLF ending, max
1 MiB total; empty lines are ignored). UTF-16 or any other non-empty line without `<name>=<value>`
makes the file unreadable, so no criterion is proven from test values of that run (file-line checks
stay independent), while any readable differing value still wins and stops delivery. Tests running inside a container that does not forward
`TEMRAX_PROOF` cannot use the file path.
