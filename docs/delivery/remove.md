# Remove Temrax from a project

Temrax installs no Git hook, changes no Git setting and pushes no refs of its own. If `temrax ui`
is still running, press Ctrl+C in its terminal before removing Temrax. It leaves no permanent service.
Existing merges stay on the default branch, whether you or Temrax made them. To remove Temrax,
clean up the files of `temrax init` in the repository, a few refs in your clone and local data in
your home folder. Windows also keeps a personal-host mark if you set it.

Check the original `temrax init` result or the setup diff before removing files. Setup leaves
existing imports alone. If you cannot tell who added an import, keep it.

## Setup is not committed yet

`temrax init` lists every file it wrote or extended under `changed`. Delete `temrax.config.json` and
the skill files that setup created fresh by exact file name (never delete whole folders recursively,
so any file of yours sharing a skill folder stays untouched):

```sh
rm -f temrax.config.json .claude/skills/temrax-spec/SKILL.md .claude/skills/temrax-define/SKILL.md .claude/skills/temrax-ship/SKILL.md .agents/skills/temrax-spec/SKILL.md .agents/skills/temrax-spec/agents/openai.yaml .agents/skills/temrax-define/SKILL.md .agents/skills/temrax-define/agents/openai.yaml .agents/skills/temrax-ship/SKILL.md .agents/skills/temrax-ship/agents/openai.yaml
```

In Windows PowerShell, `rm -f` fails because `rm` is an alias for `Remove-Item`. Use:

```powershell
'temrax.config.json','.claude/skills/temrax-spec/SKILL.md','.claude/skills/temrax-define/SKILL.md','.claude/skills/temrax-ship/SKILL.md','.agents/skills/temrax-spec/SKILL.md','.agents/skills/temrax-spec/agents/openai.yaml','.agents/skills/temrax-define/SKILL.md','.agents/skills/temrax-define/agents/openai.yaml','.agents/skills/temrax-ship/SKILL.md','.agents/skills/temrax-ship/agents/openai.yaml' | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Remove-Item -Force
```

If `changed` also named a new helper file such as `.config/nextest.toml`,
`.cmake/temrax-ctest.cmake`, or `.config/temrax-unittest.py`, delete that file too.

For the following files, consider only paths in `changed`. Check them against `extended` and
your working tree before undoing setup.

```sh
git status --short --untracked-files=all AGENTS.md CLAUDE.md GEMINI.md .claude/settings.json .gitignore
```

- For a file listed in `extended`, check its changes first. For example, if `git diff -- AGENTS.md`
  shows only the setup changes, undo them with `git restore AGENTS.md`.
- Delete an untracked file (`??`) only if setup created it and you have added nothing since.

Empty folders such as `.claude/skills`, `.agents/skills`, `.claude` or `.agents` may remain. Git
does not track them.

Do not use `git restore .` or `git clean` for this: both also take uncommitted work in other files,
and setup runs beside such work. Plain `temrax init` leaves nothing persistent outside the
repository (`temrax init --team` also writes ruleset templates under
`~/.temrax/state/team-rulesets/`).

## Setup is committed

### 1. The files in the repository

If the setup commit holds only the setup files and nobody changed them since, revert it:

```sh
git revert <setup commit>
```

After real use, `git revert` commonly reports a conflict — for example because `temrax.config.json`
changed later (via `temrax agents apply`, `temrax agents review`, `temrax agents set`, or an upgrade from 1.0.0), or because `AGENTS.md` or
`.gitignore` was edited. Run `git revert --abort` and take the parts out by hand.

Check `git show --name-status <setup commit>` first. The example covers both locations for
projects with linked skill folders. Keep only paths that setup added and that you have not
changed since. In particular, omit any `agents/openai.yaml` file that belongs to your project.
Run the edited command with `--dry-run` first and check the list before removing the files.

```sh
git rm --ignore-unmatch temrax.config.json .claude/skills/temrax-spec/SKILL.md .claude/skills/temrax-spec/agents/openai.yaml .claude/skills/temrax-define/SKILL.md .claude/skills/temrax-define/agents/openai.yaml .claude/skills/temrax-ship/SKILL.md .claude/skills/temrax-ship/agents/openai.yaml .agents/skills/temrax-spec/SKILL.md .agents/skills/temrax-spec/agents/openai.yaml .agents/skills/temrax-define/SKILL.md .agents/skills/temrax-define/agents/openai.yaml .agents/skills/temrax-ship/SKILL.md .agents/skills/temrax-ship/agents/openai.yaml
```

Naming the exact files instead of `git rm -r` keeps any file of yours that shares a skill folder,
and `--ignore-unmatch` keeps the command working when `.claude/skills` or `.agents/skills` is a
symlink to the other or when a 1.0.0 project never had skill files. The command works as written in
bash, Git Bash and PowerShell.

Check `git show <setup commit> -- AGENTS.md CLAUDE.md GEMINI.md` for the lines setup added.

- **`AGENTS.md`**: delete everything from `<!-- temrax:start -->` to `<!-- temrax:end -->`, and the
  blank line before it. If nothing else (or only a leading licence comment that setup copied into a
  new file) is left, delete the file.
- In **`CLAUDE.md`** and **`GEMINI.md`**, remove a standalone `@AGENTS.md` or `@./AGENTS.md` only if
  setup added that line and you no longer want the client to read `AGENTS.md`. Delete the file
  only if setup created it and no content of yours remains.
- **`.claude/settings.json`**: Temrax added twelve entries to `permissions.deny`
  (`Read(./.env*)`, `Read(**/.env*)`, `Read(**/*.pem)`, `Read(**/*.key)`, `Read(**/*.p12)`,
  `Read(**/*.pfx)`, `Read(**/id_rsa*)`, `Read(**/id_ecdsa*)`, `Read(**/id_ed25519*)`,
  `Read(**/auth.json)`, `Read(./.local/**)`, `Read(**/.local/**)`). They keep Claude Code from
  reading secrets and do no harm without Temrax. Keep them, or delete them by hand. If the file
  holds nothing else, Temrax created it and you can delete it with `git rm .claude/settings.json`.
- **`.gitignore`**, where setup created or extended it: `gitignore` in the answer of `temrax init`
  named the lines it added, such as `**/.claude/settings.local.json` or tool cache folders like
  `.husky/_/` or `.pytest_cache/`. They ignore local tool files and do no harm without Temrax. Keep
  them, delete those lines by hand, or delete `.gitignore` if setup created it with nothing else in
  it.

Save this script as `remove-temrax-sections.cjs` in the repository root. By default,
`node remove-temrax-sections.cjs` removes only the marked section in `AGENTS.md`.
Pass `CLAUDE.md` or `GEMINI.md` as an argument only after confirming that setup added its import.
The script skips symlinks and preserves CRLF and prose. After removing a section or import it
deletes a file if only whitespace or a licence comment remains. If that content was yours, edit
the file by hand instead. Delete the script when done.

```js
const fs = require('node:fs');
const licence = /^(?:\uFEFF)?\s*<!--(?:(?!-->)[\s\S])*-->\s*$/u;
const notice = /\b(?:licen[cs](?:e|ed|ing)|copyright|spdx-license-identifier)\b|©/iu;
for (const [file, body] of [
  ['AGENTS.md', '<!-- temrax:start -->[ \\t]*\\r?\\n[\\s\\S]*?^<!-- temrax:end -->'],
  ['CLAUDE.md', '@(?:\\.\\/)?AGENTS\\.md'],
  ['GEMINI.md', '@(?:\\.\\/)?AGENTS\\.md'],
]) {
  if (file !== 'AGENTS.md' && !process.argv.slice(2).includes(file)) continue;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) continue;
  const text = fs.readFileSync(file, 'utf8');
  const pattern = new RegExp(
    `(?:(?:\\r?\\n){1,2}^${body}[ \\t]*(?=\\r?\\n|$)|^(?:\\uFEFF)?${body}[ \\t]*(?:(?:\\r?\\n)+|$))`,
    'mu',
  );
  const next = text.replace(pattern, '');
  if (next === text) continue;
  const empty = next.trim() === '' || (licence.test(next) && notice.test(next));
  if (empty) fs.rmSync(file);
  else fs.writeFileSync(file, next);
}
```

A plain `sed '/temrax:start/,/temrax:end/d'` leaves the blank line behind, and a Markdown formatter
or linter may then complain about the file.

Other files are yours to decide:

- `docs/plan/` holds plans that an agent wrote with `/temrax-spec` or `/temrax-define`. They are
  your project's documents.
- Some projects have extra files. Look under `changed` in the answer from `temrax init` for each
  subproject. Use `git rm` to remove the helpers that setup created, including
  `.cmake/temrax-ctest.cmake` for C/C++ with CMake and `.config/temrax-unittest.py` for Python
  with `unittest` in uv or Poetry. Remove `.config/nextest.toml` only if setup created it and
  you no longer use `cargo nextest`.

After `git rm`, empty folders such as `.claude/`, `.agents/`, `.config/` or `.cmake/` may stay on
disk until you remove them. Git does not track empty folders.

Commit the removal and land it the way your project lands changes without Temrax. Open pull requests
stay ordinary pull requests.

### 2. The refs in your clone

Verification and delivery keep their records in refs below `refs/temrax/`. They exist only in the
clone that ran Temrax and are never pushed, except for [shared results](configuration-contract.md#share-the-results-of-landed-changes).
Linked worktrees share these refs, so running the
command once clears them for all worktrees. See them, then delete them (bash, Git Bash or
PowerShell). The second command deletes these refs and no other:

```sh
git for-each-ref refs/temrax
git for-each-ref --format="delete %(refname)" refs/temrax | git update-ref --stdin
```

If the project shared results, delete them on the server too with
`git push origin --delete refs/temrax/shared`.

Worktrees that an agent made for its deliveries are ordinary worktrees. `git worktree list` shows
them.

### 3. The folder in your home

`<home>/.temrax` holds the process helper, the records of verifications, the output of failed test
commands, the cost journal, saved model lists, the `temrax ui` pages and, if you created it, the
key file `keys.env`. The output of test commands can contain private data of your project. After a
GitHub delivery a background collection can run briefly and end by itself. The live page runs in
the foreground. Press Ctrl+C in its terminal and let any pending write finish before cleanup.

To remove just one stored key, run `temrax keys remove openai` (or use `anthropic` or `google`)
or choose **Remove from key file** in **Smart API Router** on the live page. Removing the active
key also clears its saved model list in `~/.temrax/state/models/`. If the shell supplies the
active key, its list stays in place. The removed key stays valid at the vendor until you revoke it.

At the rate of our sample of 250 deliveries and 400 sessions per project each quarter, five
projects would add about 470 MiB of journal data in a year, before reports and verification
evidence. A successful `temrax observe` or file collection adds one Markdown report and one JSON
report. The live page saves the same pair for the first successful collection. On normal shutdown
it saves one more pair for the last successful update, if there was one.

On Linux and macOS (or Git Bash on Windows):

```sh
rm -rf ~/.temrax
```

On Windows PowerShell:

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.temrax"
```

This takes the records of every project on this computer, and `keys.env` with them. Delete the
folder only when no other project uses Temrax, and move `keys.env` away first if you want to keep
the keys you put there.

On Linux, if your default browser is a snap, `temrax ui` can also save a private copy of the
project page in `~/snap/<browser>/common/temrax/`. Removing `~/.temrax` leaves that copy in place.
Check the filenames and remove only the pages you no longer need.

On Windows, the [places](../../packages/cli/README.md#places) of the command keep one more file
outside `.temrax`: the personal-host mark of `temrax host`, which exists only if you ran
`temrax host mark-personal`. Run `temrax host unmark` before uninstalling, or delete its folder in
PowerShell:

```powershell
Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Temrax"
```

If you installed Temrax with npm, uninstall it the way you installed it (for example
`npm uninstall -g temrax`). If you ran it with `npx`, npm keeps a cached copy under `~/.npm/_npx`
on Linux and macOS or `%LOCALAPPDATA%\npm-cache\_npx` on Windows; remove that folder or run
`npm cache clean --force` if you want no cached package copy left either.

## Check

```sh
git status --short
git for-each-ref refs/temrax
```

Both print nothing. Then run your tests and your formatter once.

## Colleagues

A colleague's clone holds no refs and no settings of Temrax. They pull the removal commit and are
done. If they ran Temrax themselves, steps 2 and 3 apply to their computer.

## Coming back

`temrax init` in the same project sets it up again. Nothing of the removal stands in its way.

## Remove a required team workflow (`init --team`)

If you used `temrax init --team`, also delete `.github/workflows/temrax.yml` and any
Temrax-generated `.github/CODEOWNERS` entries, remove `teamCheck` from `temrax.config.json`, and
delete the generated ruleset templates under `~/.temrax/state/team-rulesets/`.
