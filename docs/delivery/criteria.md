# Criteria and Verified

To reach **Verified**, name the user's requested results on your branch before editing and let tests
report what they observed on the delivered commit. Temrax compares both as exact text (`107.7` is
not `107.70`) before merging.

## From request to Verified

Suppose an order of 100 with 7.7 % tax must total `107.70` and an empty order fail with
`Order is empty`:

1. **Name each result** in a branch commit—ideally a first empty commit before editing, one line per
   statement (two statements need two lines). Copy short measurable values—numbers, codes, or
   refusal messages rather than `refused` or sentences—from the user's request, not your code:

   ```text
   Criterion total-with-tax: an order of 100 with 7.7 % tax => 107.70
   Criterion empty-order: an order without items is refused with this message => Order is empty
   ```

2. **Report what each test measured**—never the expected text itself—under that name on its last
   line, after assertions (e.g. `node --test`:
   `await t.test('total-with-tax=' + total.toFixed(2), () => {});` and
   `await t.test('empty-order=' + error.message, () => {});`).
3. **Run `temrax deliver`:** Temrax runs checks, matches reported values, and merges as
   `Verified: 2 of 2 criteria, checked by tests.`

Temrax reads all commits on your branch not yet on the default branch; criteria named after editing
still count and are marked as named later. Planning is not editing: commits that change only the
files of `temrax-spec` and `temrax-define` (`PLAN.md`, `SOURCE.md`, `SOURCE-2.md`, `M1.md` and so on,
directly in `docs/plan/`) do not make a later criterion late. Any other file does, also in that
folder or in the same commit. For a criterion `in` one of these plan files, the plan is the edited
file and counts.

## Reporting values from tests

After assertions, add your tool's line (for refusals, report the observed message, e.g.
`error.message`, `str(error.value)`, or `err.Error()`). Temrax reads passed tests of a passing run
and withholds values over 200 characters, multi-line values, or secrets. Literal expected
values—including two literal lines in one write—leave a criterion open; if test input contains `'item-count=2'`, write
`'item-count=' + count + '\n'`.

The C# example uses invariant formatting so a decimal point stays a point on every machine.
In the C example, `%s` expects a null-terminated string. For an `int`, use `%d` instead.

<!-- prettier-ignore -->
| Tool | One line at the end of the test |
| --- | --- |
| Vitest 3.2+ (`async ({ annotate }) =>`; older/unknown or custom wrappers without `{ annotate }`: project command + Jest/Mocha/Bun row; browser-sandboxed tests e.g. Vitest browser mode without Node file access: mark `open`) | `await annotate(String(x), 'balance-after');` |
| `node --test` (built-in or project command; `async (t) =>`) | `await t.test('balance-after=' + x, () => {});` |
| pytest (built-in or project command; `def test_...(record_property):`, once per name; if `xunit2` warnings fail tests, set `junit_family` to `xunit1` in your existing pytest config) | `record_property("balance-after", x)` |
| Go 1.25+ (`go-json`; before 1.25, append `balance-after=<x>\n` to `TEMRAX_PROOF` when set) | `t.Attr("balance-after", fmt.Sprint(x))` |
| JUnit 5 with Gradle 9.4+ (`TestReporter reporter`) | `reporter.publishEntry("balance-after", "" + x);` |
| Jest, Mocha, Bun, Node-side Vitest (project command; top-level `import * as fs from 'node:fs';` or CommonJS `const fs = require('node:fs');`) | `if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=' + x + '\n');` |
| Playwright (`playwright.config.*` command, Node tests with `fs` import; `page.evaluate` and simple setup cannot report values yet) | `if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=' + x + '\n');` |
| Python `unittest` (without pytest) | `if p := os.environ.get("TEMRAX_PROOF"): f = open(p, "a", encoding="utf-8", newline="\n"); f.write(f"balance-after={x}\n"); f.close()` |
| Maven, older Gradle, JUnit 4, TestNG (Java 8+) | `if (System.getenv("TEMRAX_PROOF") != null) Files.write(Paths.get(System.getenv("TEMRAX_PROOF")), ("balance-after=" + x + "\n").getBytes(StandardCharsets.UTF_8), StandardOpenOption.CREATE, StandardOpenOption.APPEND);` |
| Maven, older Gradle, JUnit 4, TestNG (Kotlin) | `System.getenv("TEMRAX_PROOF")?.let { java.io.File(it).appendText("balance-after=$x\n") }` |
| .NET (C#) | `if (Environment.GetEnvironmentVariable("TEMRAX_PROOF") is string p) File.AppendAllText(p, FormattableString.Invariant($"balance-after={x}\n"));` |
| Rust (`cargo-nextest`) | `if let Ok(p) = std::env::var("TEMRAX_PROOF") { use std::io::Write; writeln!(std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap(), "balance-after={x}").unwrap(); }` |
| C++ (CTest) | `if (const char* p = std::getenv("TEMRAX_PROOF")) { std::ofstream(p, std::ios::app) << "balance-after=" << x << '\n'; }` |
| C (CTest) | `const char *p = getenv("TEMRAX_PROOF"); if (p) { FILE *f = fopen(p, "ab"); if (f) { fprintf(f, "balance-after=%s\n", x); fclose(f); } }` |
| PHP (PHPUnit / Pest) | `if ($p = getenv('TEMRAX_PROOF')) { file_put_contents($p, "balance-after={$x}\n", FILE_APPEND | LOCK_EX); }` |
| Ruby (RSpec / Minitest) | `File.open(ENV["TEMRAX_PROOF"], "a:UTF-8") { |f| f.write("balance-after=#{x}\n") } if ENV["TEMRAX_PROOF"]` |
| Scala (sbt) | `sys.env.get("TEMRAX_PROOF").foreach(p => java.nio.file.Files.writeString(java.nio.file.Path.of(p), s"balance-after=$x\n", java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND))` |
| Swift (SwiftPM) | `if let p = ProcessInfo.processInfo.environment["TEMRAX_PROOF"], let f = fopen(p, "ab") { fputs("balance-after=\(x)\n", f); fclose(f) }` |
| Dart / Flutter | `if (Platform.environment['TEMRAX_PROOF'] case final p?) File(p).writeAsStringSync('balance-after=$x\n', mode: FileMode.append);` |
| Elixir (ExUnit) | `if p = System.get_env("TEMRAX_PROOF"), do: File.write!(p, "balance-after=#{x}\n", [:append, :utf8])` |

**`TEMRAX_PROOF` file rules:** when unset outside Temrax, a no-op. When set, append UTF-8
`<name>=<value>\n` lines (LF/CRLF, max 1 MiB; empty lines ignored). UTF-16 or a non-empty line
without `<name>=<value>` makes the file unreadable, proving no test-value criteria for that run
(file-line checks stay independent), while any readable differing value still wins and stops
delivery. Containers not forwarding `TEMRAX_PROOF` cannot use it.

## Criterion forms and corrections

```text
Criterion <name>: <what is requested> => <expected value>
Criterion <name> in <file>: <what is requested> => <exact line>
Criterion <name> open: <reason>
Criterion <name> dropped: <reason>
Criterion none: <reason>
```

- **Names:** `[a-z][a-z0-9_-]{0,63}`, max 50 active per branch; `none` is reserved; configured test
  command names are reserved for mandatory checks.
- **Text, expected value, reason:** 1–200 characters, single line, UTF-8, no control characters,
  split at the first `" => "` (staying within 100 characters avoids commit-linter refusals).
  Keep expected values as plain single-line text without quotation marks or JSON when reporting
  via test names: XML/JSON test reporters encode quotes and leave the criterion `open` as
  `not_plain`, whereas literal proof lines accept them; plain values stay portable across all
  runners.
- **File lines (`in <file>`):** proven when the trimmed exact line is in the delivered commit and
  absent from the default branch.
- **Corrections without rewriting history:** later commits override earlier ones. Only unreadable
  lines get a generated id (e.g. `line-3f2a91c0`), cleared via
  `Criterion line-3f2a91c0 dropped: <reason>`. Drop misspelled valid names directly
  (`Criterion balnce-after dropped: typing error, now balance-after`). Conflicting expectations in
  one commit or merged branches stay open until settled or dropped.
- **`open` and `none`:** avoid stops, never reach **Verified** (even one open criterion makes
  delivery **Checks passed, proof open**).

## One-time stops and differing values

`temrax deliver` stops at most twice per branch on this computer—never repeating a shown gap and
never a third time (each stop shows all visible gaps and saves a note per gap; landing clears that
branch's notes):

- **Unnamed results (before tests — `Nothing was tested or merged yet.`):** once if nothing is named
  and base `AGENTS.md` contains `Criterion <name>: <request> => <value>`.
- **Named criteria and reporting (once per branch):** before tests (`Nothing was tested or merged
yet.` — unreadable line, conflicting duplicate, reserved command name, named criterion absent from
  commit files, non-new `in <file>` line, or literal expected value: `The test writes the expected
text itself for: <names>.`) or after green tests (`The tests passed. Nothing was merged yet.` —
  missing reported value, or default-branch refresh introduced a literal, stopping before push,
  gate, or paid image checks and showing your tool's line).

Follow the numbered steps, push, and re-run: naming without reporting triggers the criteria stop once; ignoring unnamed-results never repeats it; naming and reporting after the first stop
avoids a second. The next call skips shown gaps, runs or reuses checks (file-less commits like `open` or `dropped` reuse the green run without re-running tests), still
refuses other failures (red tests, differing values, missing reviews), and lands open gaps as
**Checks passed, proof open** with their reason. Shallow clones can miss criteria: the first stop
adds `git fetch --unshallow` with visible gaps (not a third stop); delivery stays **Checks passed,
proof open** until full history is fetched.

A **differing reported value** (`result_differs`, exit 1) is not a stop—it fails delivery like a red
test and merges nothing, even if every test passed.

## What `Verified` means

A landed change is **Verified** only when: (1) at least one criterion is active (not dropped),
(2) every active criterion is proven on the delivered commit, (3) no unreadable line stays open,
(4) every required test, check, and review passed on that exact head and tree (for single-user
required reviews, every counted review read `--request-file`), and (5) both local records (gate
decision and `delivery-proof`) were written.

Dropped criteria, changed expected values, and file-line proofs appear **in the same sentence as
`Verified`**:

- `Verified: 2 of 2 criteria, checked by tests; 1 dropped: balnce-after (typing error, now balance-after).`
- `Verified: 2 of 2 criteria, checked by tests; 1 expected value changed: units-after (first 3, now 2).`
- `Verified: 2 of 2 criteria, 1 checked by a test, 1 by a line in docs/setup.md.`
- `Verified: 1 of 1 criterion, checked by a line in docs/setup.md.`
- `Verified: 1 of 1 criterion, checked by a test and by <model>.`
- `Verified: 2 of 2 criteria, reviewed by <model>: 1 checked by a line in a.md, 1 by a line in b.md.`

Passing checks without full proof land as **Checks passed, proof open** (e.g. `Checks passed, proof
open: 1 of 2 criteria proven. No test reported a value for units-after.`). Deliveries before a
project's first `delivery-proof` stay visible separately under the earlier checks-only rule and do
not count in **Verified** totals. In squash-only repositories, a first empty commit makes a
two-commit branch so `temrax deliver` hands over the merge (`"outcome": "verified"`, `next.merge`);
run `next.collect` afterwards so the page shows **Verified**.

### Independent review (single-user projects)

When changed paths require review, save the user's request verbatim outside the checkout and run
`temrax review run --request-file <file>`. Temrax never commits or stores it and sends it under
project data-release rules. Exact lines of at least 20 characters after trimming ends are masked in
findings and reports, so shorter lines, paraphrases, or partial quotes can remain visible in output
and `refs/temrax/reports`—exclude anything the provider or your Git database must not hold. The
reviewer checks criteria and test code against those words; Temrax compares reported values itself
and never sends them to the reviewer. Changing any criterion invalidates earlier approval at the
gate; different request text triggers a fresh review; the gate does not read the file and cannot
detect unsubmitted edits. Without `--request-file`, review cannot establish completeness against the
user's words: delivery reports `The review did not see the user's own words.` and stays **Checks
passed, proof open**. CI and merge-queue workflows verifying reviews with criteria need
`fetch-depth: 0`, not a shallow clone.

## Limits

Temrax proves only that the delivered commit reported the stated results, not that the agent
reported honestly or stated every requirement. Source checks for hardcoded literals look for common
spellings and can miss a fixed value passed through a variable. With single-user `--request-file`
review, a second model checked criteria and test code against the request the agent provided.
