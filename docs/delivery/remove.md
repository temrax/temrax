# Remove Temrax from a project

Temrax installs no Git hook, changes no Git setting, starts no service and pushes no refs of its
own. A delivery merges your pull request into the default branch on GitHub; those merges stay, like
any other merge. Removing Temrax means three things: the files of `temrax init` in the repository,
a few refs in your clone, and one folder in your home (plus, on Windows, the personal-host mark if
you set it).

The commands on this page were run on Linux (bash) and Windows (PowerShell and Git Bash). No
command here touches a file that Temrax did not write or extend.

## Setup is not committed yet

`temrax init` lists every file it wrote or extended under `changed`. Delete `temrax.config.json` and
the skill files that setup created fresh by exact file name (never delete whole folders recursively,
so any file of yours sharing a skill folder stays untouched):

```sh
rm -f temrax.config.json .claude/skills/temrax-spec/SKILL.md .claude/skills/temrax-spec/agents/openai.yaml .claude/skills/temrax-define/SKILL.md .claude/skills/temrax-define/agents/openai.yaml .claude/skills/temrax-ship/SKILL.md .claude/skills/temrax-ship/agents/openai.yaml .agents/skills/temrax-spec/SKILL.md .agents/skills/temrax-spec/agents/openai.yaml .agents/skills/temrax-define/SKILL.md .agents/skills/temrax-define/agents/openai.yaml .agents/skills/temrax-ship/SKILL.md .agents/skills/temrax-ship/agents/openai.yaml
```

In Windows PowerShell, `rm -f` fails because `rm` is an alias for `Remove-Item`. Use:

```powershell
'temrax.config.json','.claude/skills/temrax-spec/SKILL.md','.claude/skills/temrax-spec/agents/openai.yaml','.claude/skills/temrax-define/SKILL.md','.claude/skills/temrax-define/agents/openai.yaml','.claude/skills/temrax-ship/SKILL.md','.claude/skills/temrax-ship/agents/openai.yaml','.agents/skills/temrax-spec/SKILL.md','.agents/skills/temrax-spec/agents/openai.yaml','.agents/skills/temrax-define/SKILL.md','.agents/skills/temrax-define/agents/openai.yaml','.agents/skills/temrax-ship/SKILL.md','.agents/skills/temrax-ship/agents/openai.yaml' | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Remove-Item -Force
```

If `changed` also named a new helper file such as `.config/nextest.toml` or
`.cmake/temrax-ctest.cmake`, delete that file too.

Up to five files may have existed before; `GEMINI.md` is among them only where Gemini CLI is used.
Ask Git which ones did:

```sh
git status --short --untracked-files=all AGENTS.md CLAUDE.md GEMINI.md .claude/settings.json .gitignore
```

- A line that starts with `M` names a file of yours that setup extended. Take Temrax's part out
  with one command for that file, for example `git restore AGENTS.md`. This sets the one file back
  to its last commit. Setup only extends a file that has no uncommitted change, so nothing but
  Temrax's part goes, unless you wrote into that file after setup.
- A line that starts with `??` names a file that setup created. Delete it, for example
  `rm CLAUDE.md` (or `Remove-Item CLAUDE.md` in PowerShell).
- A file without a line was not touched.

Empty folders such as `.claude/skills`, `.agents/skills`, `.claude` or `.agents` may remain. Git
does not track them.

Do not use `git restore .` or `git clean` for this: both also take uncommitted work in other files,
and setup runs beside such work. `temrax init` creates nothing outside the repository.

## Setup is committed

### 1. The files in the repository

If the setup commit holds only the setup files and nobody changed them since, revert it:

```sh
git revert <setup commit>
```

After real use, `git revert` commonly reports a conflict — for example because `temrax.config.json`
changed later (via `temrax agents apply` or an upgrade from 1.0.0), or because `AGENTS.md` or
`.gitignore` was edited. Run `git revert --abort` and take the parts out by hand:

```sh
git rm --ignore-unmatch temrax.config.json .claude/skills/temrax-spec/SKILL.md .claude/skills/temrax-spec/agents/openai.yaml .claude/skills/temrax-define/SKILL.md .claude/skills/temrax-define/agents/openai.yaml .claude/skills/temrax-ship/SKILL.md .claude/skills/temrax-ship/agents/openai.yaml .agents/skills/temrax-spec/SKILL.md .agents/skills/temrax-spec/agents/openai.yaml .agents/skills/temrax-define/SKILL.md .agents/skills/temrax-define/agents/openai.yaml .agents/skills/temrax-ship/SKILL.md .agents/skills/temrax-ship/agents/openai.yaml
```

Naming the exact files instead of `git rm -r` keeps any file of yours that shares a skill folder,
and `--ignore-unmatch` keeps the command working when `.claude/skills` or `.agents/skills` is a
symlink to the other or when a 1.0.0 project never had skill files. The command works as written in
bash, Git Bash and PowerShell.

Three to five files remain that Temrax extended or created.

- **`AGENTS.md`**: delete everything from `<!-- temrax:start -->` to `<!-- temrax:end -->`, and the
  blank line before it. If nothing else (or only a leading licence comment that setup copied into a
  new file) is left, delete the file.
- **`CLAUDE.md`**: delete the standalone line `@AGENTS.md` and the blank line before it. If nothing
  else (or only a copied leading licence comment) is left, delete the file. Keep the line if your
  own `AGENTS.md` stays and Claude Code should read it.
- **`GEMINI.md`**, where setup wrote it: the same with its standalone line `@./AGENTS.md`.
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

This script does the instruction files and changes no other file. It skips symlinks (such as
`CLAUDE.md -> AGENTS.md`), leaves prose mentions of `@AGENTS.md` untouched, preserves CRLF line
endings, and deletes a file only after removing a Temrax section or import when nothing except
blank lines or a single leading licence comment remains. Save it as `remove-temrax-sections.cjs` in
the repository root, run `node remove-temrax-sections.cjs`, then delete it:

```js
const fs = require('node:fs');
const licence = /^(?:\uFEFF)?\s*<!--(?:(?!-->)[\s\S])*-->\s*$/u;
const notice = /\b(?:licen[cs](?:e|ed|ing)|copyright|spdx-license-identifier)\b|©/iu;
for (const [file, body] of [
  ['AGENTS.md', '<!-- temrax:start -->[ \\t]*\\r?\\n[\\s\\S]*?^<!-- temrax:end -->'],
  ['CLAUDE.md', '@(?:\\.\\/)?AGENTS\\.md'],
  ['GEMINI.md', '@(?:\\.\\/)?AGENTS\\.md'],
]) {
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
- For some projects setup writes one more helper file (or one per subproject): `.config/nextest.toml`
  for Rust with `cargo nextest`, or `.cmake/temrax-ctest.cmake` for C/C++ with CMake. The answer of
  `temrax init` named every file under `changed`. Delete `.cmake/temrax-ctest.cmake` with `git rm`,
  and delete `.config/nextest.toml` too if setup created it and you do not use nextest.

After `git rm`, empty folders such as `.claude/`, `.agents/`, `.config/` or `.cmake/` may stay on
disk until you remove them; Git does not track empty folders.

Commit the removal and land it the way your project lands changes without Temrax. Open pull requests
stay ordinary pull requests.

### 2. The refs in your clone

Verification and delivery keep their records in refs below `refs/temrax/`. They exist only in the
clone that ran Temrax and are never pushed. Linked worktrees share these refs, so running the
command once clears them for all worktrees. See them, then delete them (bash, Git Bash or
PowerShell). The second command deletes these refs and no other:

```sh
git for-each-ref refs/temrax
git for-each-ref --format="delete %(refname)" refs/temrax | git update-ref --stdin
```

Worktrees that an agent made for its deliveries are ordinary worktrees. `git worktree list` shows
them.

### 3. The folder in your home

`<home>/.temrax` holds the process helper, the records of verifications, the output of failed test
commands, the cost journal and, if you created it, the key file `keys.env`. The output of test
commands can contain private data of your project. Nothing runs in the background: after a delivery
a collection runs for a few seconds and ends by itself.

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
