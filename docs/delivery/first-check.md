# When the first check stops

After `temrax init`, run `temrax verify check` to try the configured commands on the current checkout.
You can do this on the default branch before committing the setup files. If `temrax verify run`
stops with `no_change`, use the same check. It writes no delivery proof. Use `temrax verify run`
when you have a change to verify against the base.

Temrax usually answers in one JSON line. Read `message` or `hint` in it: the sentence names the
cause, and your agent can often act on it. None of these stops merges anything. The most common come
first.

A passing check can also name a file missing from the PHPUnit reports. This applies to a
single PHPUnit command set up at the project root with an explicit `<file>` in a tracked
suite configuration. Check the suite selection. A skipped case still names its file, and
a report can mention a file while leaving out individual tests. With `--command`, an
unknown source path or an incomplete check, there is no comparison.

The same advisory applies to Vitest JUnit reports: a complete, unselected `verify check`
compares tracked Vitest test files against the union of configured commands in the same
scope, and a complete `verify run` or `deliver` mentions only a test file that is new or
changed in this delivery and appears in no report. Helpers without tests, `.test-d.ts`
files, `describe.skip`-only files, Playwright `e2e/` folders, files excluded in
`vitest.config`, and uncertain or filtered configurations stay silent. Counts, exit code
and delivery verdict never change.

## 1. Something lies beside your commit

> The checkout holds what is neither committed nor ignored by a .gitignore in the project: ".vscode/".

Temrax tests exactly what you committed. Editor settings, a coverage report or a second lockfile are
not part of it. An ignore list that only you have does not count.

```sh
git status --short
git ls-files --others --directory --exclude-per-directory=.gitignore
```

The second command also shows what `git status` hides. Commit each file, or add it to the project's
`.gitignore` and commit that.

## 2. A test failed

> A test failed; its name stands under "failures" … Nothing was merged.
> A test failed; its name stands under "failed" … Nothing was merged.

This is what Temrax is for. Run your tests in the same folder, for example with `npm test`. If they
pass there, they may need a variable from your shell. Add its name to `evidence.stack.environment`
in `temrax.config.json` on the default branch.

## 3. The dependencies are not installed here

> A test command could not find its tool in this checkout …

A new worktree starts without them. With some tools the sentence begins with "A test command failed"
or "A test command ended without a result that counts". Run the line for your project:

```sh
npm ci
uv sync
composer install
dotnet restore
```

## 4. GitHub CLI is missing or signed out

> GitHub CLI is not signed in or its token is no longer accepted. Run "gh auth login".

Temrax uses `gh` to read your pull request even when you reserve the merge for yourself.
[Install it](https://cli.github.com), then:

```sh
gh auth login
```

## 5. Node.js is too old

> Temrax needs Node.js 24.12 or newer; this is 22.23.5.

Install a newer one from [nodejs.org](https://nodejs.org), or with nvm:

```sh
nvm install 24
```

## 6. Temrax does not know your test command

> Name the test command, for example: temrax init --test-command …

For a command of your own, Temrax reads a JUnit XML or TRX file. Some tools, such as those of Dart
and Elixir, need an extra package to write one. The message says which. See
[Project test commands](../design/test-commands.md) for the options and complete examples.

```sh
npx temrax init --test-command "<command>" --test-reports "<files>"
```

## 7. The setup is not on the default branch

> The base commit has no temrax.config.json.

Temrax judges a change by the setup on the default branch, not by the one in the change. Commit the
files that `init` named there and push them. If Git leaves the file out, this names the rule that
ignores it:

```sh
git check-ignore -v -- temrax.config.json
```

## 8. Your main branch is behind GitHub

> Branch "main" does not match the current main branch on origin.

`init` starts only from the newest default branch.

```sh
git switch main
git fetch origin
git pull --ff-only
```

## 9. The pull request is a draft

> Pull request #2 to main is still a draft.

`deliver` takes only a pull request that is ready. When its tests pass:

```sh
gh pr ready
```

## 10. Git is too old

> Temrax needs Git 2.38 or newer; this is 2.34.1 (/usr/bin/git).

Ubuntu 22.04 comes with such a Git (Windows needs Git 2.41 or newer). On Ubuntu 22.04:

```sh
sudo add-apt-repository ppa:git-core/ppa
sudo apt update && sudo apt install git
```

## Criteria and Verified

> Nothing was tested or merged yet. No commit of this branch names the results the user asked for …
> The tests are green, but a reported value differs from the expected one … Nothing was merged.

Follow the numbered steps in `next` for a one-time criteria stop, or fix the code, test, or expected
value when a reported value differs. For how a merged change reaches **Verified**, see
[Criteria and Verified](criteria.md).

## Another stop

`npx temrax doctor` checks the tools on your computer.
[When setup or delivery stops](when-it-stops.md) explains the codes under `reason` and `refusal`.
