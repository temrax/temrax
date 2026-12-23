# Remove Temrax from a project

Temrax installs no Git hook, changes no Git setting, starts no service and pushes nothing but your
own branch to GitHub. Removing it means three things: the files of `temrax init` in the repository,
a few refs in your clone, and one folder in your home.

The commands on this page were run on Linux with bash. Where a step was not run, the text says so.

## Setup is not committed yet

`temrax init` lists every file it wrote or extended under `changed`. To get back:

```sh
git restore .
```

This takes Temrax's part out of the files that existed before (`AGENTS.md`, `CLAUDE.md`,
`.claude/settings.json`). The new files are untracked. Delete them by name:

```sh
rm -r temrax.config.json .claude/skills/temrax-spec .claude/skills/temrax-define .claude/skills/temrax-ship \
  .agents/skills/temrax-spec .agents/skills/temrax-define .agents/skills/temrax-ship
```

If `AGENTS.md`, `CLAUDE.md` or `.claude/settings.json` did not exist before, they are new files as
well. `git clean -fd` removes all new files, together with every other untracked file you have. Use
it only when `git status` shows nothing of your own. `temrax init` creates nothing outside the
repository.

## Setup is committed

### 1. The files in the repository

If the setup commit holds only the setup files and nobody changed them since, revert it:

```sh
git revert <setup commit>
```

When Git reports a conflict, for example because a line next to the Temrax section in `AGENTS.md`
changed, run `git revert --abort` and take the parts out by hand:

```sh
git rm -r temrax.config.json .claude/skills/temrax-spec .claude/skills/temrax-define .claude/skills/temrax-ship \
  .agents/skills/temrax-spec .agents/skills/temrax-define .agents/skills/temrax-ship
```

Three files remain that Temrax extended or created.

- **`AGENTS.md`**: delete everything from `<!-- temrax:start -->` to `<!-- temrax:end -->`, and the
  blank line before it. If nothing else is left, delete the file.
- **`CLAUDE.md`**: delete the line `@AGENTS.md` and the blank line before it. If nothing else is
  left, delete the file. Keep the line if your own `AGENTS.md` stays and Claude Code should read it.
- **`.claude/settings.json`**: Temrax added twelve entries to `permissions.deny`
  (`Read(./.env*)`, `Read(**/.env*)`, `Read(**/*.pem)`, `Read(**/*.key)`, `Read(**/*.p12)`,
  `Read(**/*.pfx)`, `Read(**/id_rsa*)`, `Read(**/id_ecdsa*)`, `Read(**/id_ed25519*)`,
  `Read(**/auth.json)`, `Read(./.local/**)`, `Read(**/.local/**)`). They keep Claude Code from
  reading secrets and do no harm without Temrax. Keep them, or delete them by hand. If the file
  holds nothing else, Temrax created it and you can delete it.

This script does the first two. Save it as `remove-temrax-sections.cjs` in the repository root, run
`node remove-temrax-sections.cjs`, then delete it:

```js
const fs = require('node:fs');
for (const [file, pattern] of [
  ['AGENTS.md', /(?:\r?\n){0,2}<!-- temrax:start -->[\s\S]*?<!-- temrax:end -->(?=\r?\n|$)/u],
  ['CLAUDE.md', /(?:\r?\n){0,2}@AGENTS\.md(?=\r?\n|$)/u],
]) {
  if (!fs.existsSync(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  const next = text.replace(pattern, '');
  if (next.trim() === '') fs.rmSync(file);
  else if (next !== text) fs.writeFileSync(file, next);
}
```

A plain `sed '/temrax:start/,/temrax:end/d'` leaves the blank line behind, and a Markdown formatter
or linter may then complain about the file.

Other files are yours to decide:

- `docs/plan/` holds plans that an agent wrote with `/temrax-spec` or `/temrax-define`. They are
  your project's documents.
- For some projects setup writes one more file, such as a nextest profile for Rust. The answer of
  `temrax init` named every file under `changed`. This page was not run with such a project.

Commit the removal and land it the way your project lands changes without Temrax. Open pull requests
stay ordinary pull requests.

### 2. The refs in your clone

Verification and delivery keep their records in refs below `refs/temrax/`. They exist only in the
clone that ran Temrax and are never pushed. See them, then delete them (bash or Git Bash):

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

```sh
rm -rf ~/.temrax
```

The folder serves all projects on this computer. Delete it only when no other project uses Temrax.

On Windows the folder is `.temrax` in your user profile. The [places](../../packages/cli/README.md#places)
of the command name one more file on Windows, the personal-host mark of `temrax host`, which exists
only if you set it. The removal was not run on Windows.

If you installed Temrax with npm instead of running it with `npx`, uninstall it the way you
installed it.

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
