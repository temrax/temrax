# Criteria and Verified

To reach **Verified**, a change names the results the user asked for before editing, and the tests
report the values they observed on the delivered commit. Temrax compares both values as exact text
(`107.7` is not `107.70`) before merging.

## What a criterion is

Write one line per requested result into a commit message on your branch—ideally in the first,
empty commit before changing code. Take the expected value from the user's request, not from your
code. Then let the test that checks that result report the value it measured, under the same name,
as its last line after its assertions.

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
  the first `=>`.
- **File lines (`in <file>`):** proven when the exact line (ignoring leading and trailing spaces)
  is present in the delivered version and was not yet present on the default branch.
- **Fixing mistakes without rewriting history:** a later commit on the branch overrides an earlier
  one. An unreadable line gets a fixed hash name (such as `line-3f2a91c0`) that you clear with
  `Criterion line-3f2a91c0 dropped: <reason>`. A typo in a name is cleared the same way. If two
  lines in the same commit or on merged branches give different expectations for the same name,
  the criterion stays open until a later commit settles or drops it.
- **`open` and `none`:** both avoid the one-time stop, but never reach **Verified** (even one open
  criterion beside ten proven ones makes the delivery **Checks passed, proof open**).

## The one stop

When `temrax deliver` runs on a branch, it checks criteria before running tests and stops at most
once per branch on this computer if:

- a criterion line is unreadable, named twice with conflicting results, or uses a test command's name;
- a named criterion does not appear in any file of the commit (or an `in <file>` line is not new); or
- no criterion is named at all and `AGENTS.md` on the base branch already contains
  `Criterion <name>: <request> => <value>`.

Follow the numbered steps in the message, push, and run `temrax deliver` again. On the second run,
tests always run; any remaining gap lands as **Checks passed, proof open** with its exact reason.
A shallow clone that holds only part of the branch's history can miss criteria: `temrax deliver`
stops once and names `git fetch --unshallow`, and until the full history is fetched the delivery
stays **Checks passed, proof open**.

A **differing reported value** (`result_differs`, exit 1) is not a stop—it fails delivery like a
red test and merges nothing, even if every test passed.

## What `Verified` means

A landed change is **Verified** only when:

1. at least one criterion was named and not dropped,
2. every active criterion was proven on the delivered commit,
3. no unreadable criterion line remains open,
4. every required test, check, and review passed on that exact head and tree, and
5. both local records (gate decision and `delivery-proof`) were written.

Whenever a **Verified** delivery has a **dropped criterion**, a **changed expected value**, or a
**result proven by a line in a file** instead of a test, that fact always appears **in the same
sentence as the word `Verified`**:

- `Verified: 2 of 2 criteria, checked by tests.`
- `Verified: 2 of 2 criteria, checked by tests; 1 dropped: balnce-after (typing error, now balance-after).`
- `Verified: 2 of 2 criteria, checked by tests; 1 expected value changed: units-after (first 3, now 2).`
- `Verified: 2 of 2 criteria, 1 checked by a test, 1 by a line in docs/setup.md.`
- `Verified: 1 of 1 criterion, checked by a line in docs/setup.md.`

Deliveries whose checks passed without full proof land as **Checks passed, proof open** (for
example `Checks passed, proof open: 1 of 2 criteria proven. No test reported a value for units-after.`).
Deliveries recorded before a project's first `delivery-proof` record stay visible separately under
the earlier checks-only rule and do not count in new **Verified** totals. In a repository that
allows only squash merges, adding the first, empty commit makes a two-commit branch, so
`temrax deliver` hands the merge over (`"outcome": "verified"`, `next.merge`); run `next.collect`
after merging so the landed change shows as **Verified** on the page.

**Independent review.** When the project requires a review for the changed paths, write the user's
request word for word into a file outside the checkout and pass it with
`temrax review run --request-file <file>`. The file is never committed or stored by Temrax and
goes to the reviewer's provider under the project's data release rules. Changing any criterion or
the request invalidates an earlier approval. If a review runs without `--request-file`, delivery
reports `The review did not see the user's own words.` and stays **Checks passed, proof open**.
CI and merge-queue workflows that verify reviews with criteria must fetch full Git history
(`fetch-depth: 0`), not a shallow clone.

**Limit.** Temrax proves that the delivered version reported the stated result, not that the agent
reported honestly or stated every requirement. With review enabled, a second model compared the
criteria and reported results against the request the agent provided.

## Reporting values from tests

Put the line for your tool as the last line of the test, after its assertions, using the same name
as the `Criterion` line in your commit. Temrax reads only passed tests of a passing run, compares
values as exact text (`107.7` is not `107.70`), and withholds values over 200 characters,
multi-line values, or secrets.

Playwright with the simple setup cannot report values yet.

<!-- prettier-ignore -->
| Tool | One line at the end of the test |
| --- | --- |
| Vitest | `await annotate(String(x), 'balance-after');` |
| `node --test` (built-in adapter and project command) | `await t.test('balance-after=' + x, () => {});` |
| pytest (built-in adapter and project command) | `record_property("balance-after", x)` |
| Go 1.25+ (`go-json`) | `t.Attr("balance-after", fmt.Sprint(x))` |
| JUnit 5 with Gradle 9.4+ (`TestReporter reporter`) | `reporter.publishEntry("balance-after", "" + x);` |
| Jest, Mocha, Bun | `if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=' + x + '\n');` |
| Maven, older Gradle, JUnit 4, TestNG (Java / Kotlin) | `if (System.getenv("TEMRAX_PROOF") != null) Files.writeString(Path.of(System.getenv("TEMRAX_PROOF")), "balance-after=" + x + "\n", StandardOpenOption.CREATE, StandardOpenOption.APPEND);` |
| .NET (C#) | `if (Environment.GetEnvironmentVariable("TEMRAX_PROOF") is string p) File.AppendAllText(p, $"balance-after={x}\n");` |
| Rust (`cargo-nextest`) | `if let Ok(p) = std::env::var("TEMRAX_PROOF") { use std::io::Write; writeln!(std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap(), "balance-after={x}").unwrap(); }` |
| C / C++ (CTest) | `if (const char* p = std::getenv("TEMRAX_PROOF")) { std::ofstream(p, std::ios::app) << "balance-after=" << x << '\n'; }` |
| PHP (PHPUnit / Pest) | `if ($p = getenv('TEMRAX_PROOF')) { file_put_contents($p, "balance-after={$x}\n", FILE_APPEND | LOCK_EX); }` |
| Ruby (RSpec / Minitest) | `File.open(ENV["TEMRAX_PROOF"], "a:UTF-8") { |f| f.write("balance-after=#{x}\n") } if ENV["TEMRAX_PROOF"]` |
| Scala (sbt) | `sys.env.get("TEMRAX_PROOF").foreach(p => java.nio.file.Files.writeString(java.nio.file.Path.of(p), s"balance-after=$x\n", java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND))` |
| Swift (SwiftPM) | `if let p = ProcessInfo.processInfo.environment["TEMRAX_PROOF"], let f = fopen(p, "ab") { fputs("balance-after=\(x)\n", f); fclose(f) }` |
| Dart / Flutter | `if (Platform.environment['TEMRAX_PROOF'] case final p?) File(p).writeAsStringSync('balance-after=$x\n', mode: FileMode.append);` |
| Elixir (ExUnit) | `if p = System.get_env("TEMRAX_PROOF"), do: File.write!(p, "balance-after=#{x}\n", [:append, :utf8])` |

**`TEMRAX_PROOF` file rules:** when `TEMRAX_PROOF` is unset (outside Temrax), the line does
nothing. When Temrax sets it, append one UTF-8 line `<name>=<value>\n` (LF or CRLF ending, max
1 MiB total; UTF-16 or any line without `<name>=<value>` makes the file unreadable and leaves all
criteria of the run open). Tests running inside a container that does not forward `TEMRAX_PROOF`
cannot use the file path.
