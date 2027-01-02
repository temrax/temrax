// Only a checkout's own modules can be mistaken for a different copy.
// A path dependency without a local counterpart is ordinary shared code.
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { GitRepository } from '@temrax/verify';
import { programOnPath } from './commands/profile.ts';
import { indexedEntries } from './commands/run-command.ts';
import { CliRefusal } from './outcome.ts';
import { isRecord, readManifest } from './presets/javascript-project.ts';
import { inCheckout, reader } from './workspace-sources.ts';

type Environment = Readonly<Record<string, string>>;
type Tracked = () => readonly string[];

function real(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function enclosing(folder: string, file: string): string | null {
  for (let dir = folder; ; dir = dirname(dir)) {
    const path = join(dir, file);
    if (real(path)) return path;
    if (dirname(dir) === dir) return null;
  }
}

function here(root: string, target: string) {
  return target === root || inCheckout(root, target);
}

// All three questions use the same executable, working directory and toolchain
// selection as the test. On failure the test itself will give Go's diagnosis.
function goQueries(root: string, cwd: string, env: Environment) {
  const go = programOnPath(process.platform, env['PATH'], 'go', root);
  function ask(args: string[]) {
    if (!go) return null;
    try {
      return execFileSync(go.found, args, {
        cwd,
        // Cached toolchains require checksum verification. Permit cached
        // answers without contacting a server on a cache miss.
        env: {
          ...env,
          GOPROXY: 'off',
          GONOPROXY: 'none',
          GOSUMDB: env['GOSUMDB'] === 'off' ? 'off' : 'sum.golang.org file:///dev/null',
        },
        windowsHide: true,
        timeout: 5_000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  }
  const parsed = new Map<string, ReturnType<typeof readManifest>>();
  function edit(file: string, kind: 'mod' | 'work' = 'mod') {
    if (!parsed.has(file))
      parsed.set(
        file,
        readManifest(() => ask([kind, 'edit', '-json', file]), file),
      );
    return parsed.get(file);
  }
  function name(file: string) {
    const module = edit(file)?.['Module'];
    if (isRecord(module) && typeof module['Path'] === 'string') return module['Path'];
    return null;
  }
  function listed(names: string[], flags: string[]) {
    // Preserve automatic vendor mode. A missing dependency must not hide
    // the other answers.
    return (
      ask(['list', '-m', '-e', ...flags, '-f', '{{.Path}}|{{.Dir}}', '--', ...names])?.split(
        /\r?\n/u,
      ) ?? []
    );
  }
  return { edit, name, listed };
}

function goText(file: string) {
  const source = real(file);
  return source ? reader(dirname(source))(basename(source)) : null;
}

// Only Go interprets directives. The original text saves a process for files
// without local directives and gives a line number when the path is unique.
function lineOf(text: string, path: string) {
  const lines = text
    .split('\n')
    .flatMap((line, i) =>
      line.includes(path) || line.includes(JSON.stringify(path)) ? [i + 1] : [],
    );
  return lines.length === 1 ? ' at line ' + lines[0] : '';
}

function sources(
  go: ReturnType<typeof goQueries>,
  root: string,
  work: string | null,
  cwd: string,
  alternate: string | null,
) {
  const external: { file: string; target: string; name: string; line: string; use: boolean }[] = [];
  const members = new Set<string>();
  const mod = enclosing(cwd, 'go.mod');
  if (mod) members.add(dirname(mod));
  function replacements(file: string, base = dirname(file)) {
    const text = goText(file);
    if (!text?.includes('replace')) return;
    const rows = go.edit(file, file === work ? 'work' : 'mod')?.['Replace'];
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!isRecord(row) || !isRecord(row['Old']) || !isRecord(row['New'])) continue;
      const name = row['Old']['Path'],
        path = row['New']['Path'];
      if (typeof name !== 'string' || typeof path !== 'string' || row['New']['Version']) continue;
      const target = real(resolve(base, path));
      if (target && !here(root, target))
        external.push({ name, target, file, line: lineOf(text, path), use: false });
    }
  }
  if (!work) {
    if (mod) replacements(alternate ?? mod, dirname(mod));
    return { external, members };
  }
  replacements(work);
  const text = goText(work);
  if (!text?.includes('use')) return { external, members };
  const uses = go.edit(work, 'work')?.['Use'];
  if (Array.isArray(uses))
    for (const entry of uses) {
      if (!isRecord(entry) || typeof entry['DiskPath'] !== 'string') continue;
      const path = entry['DiskPath'];
      // Relative paths belong to the directory of the link, even if go.work
      // or go.mod is itself a symbolic link.
      const folder = resolve(dirname(work), path),
        target = real(folder);
      if (!target) continue;
      const file = join(folder, 'go.mod');
      if (here(root, target)) members.add(target);
      else {
        const name = go.name(file);
        if (name) external.push({ name, target, file: work, line: lineOf(text, path), use: true });
      }
      replacements(file);
    }
  return { external, members };
}

// The Go command resolves relative replacements from the module root,
// even when -modfile names a file elsewhere.
function goSettings(cwd: string, env: Environment, args: readonly string[]) {
  const config = env['GOENV'];
  const settings = config && isAbsolute(config) ? reader(dirname(config))(basename(config)) : null;
  const named = env['GOWORK'] || /^GOWORK=(.+)$/mu.exec(settings ?? '')?.[1];
  const work =
    named === 'off' ? null : named && isAbsolute(named) ? named : enclosing(cwd, 'go.work');
  const defaults = env['GOFLAGS'] || /^GOFLAGS=(.+)$/mu.exec(settings ?? '')?.[1] || '';
  const options = [...defaults.split(/\s+/u), ...args];
  let modfile, mode;
  for (let index = 0; index < options.length; index++) {
    const flag = options[index]!;
    if (flag === '-args' || flag === '--') break;
    const match = /^--?(modfile|mod)(?:=(.*))?$/u.exec(flag);
    if (!match) continue;
    const value = match[2] ?? options[++index];
    if (match[1] === 'modfile') modfile = value;
    else mode = value;
  }
  const flags = [];
  if (modfile) flags.push('-modfile=' + modfile);
  if (mode) flags.push('-mod=' + (mode === 'mod' ? 'readonly' : mode));
  return { work, alternate: modfile ? resolve(cwd, modfile) : null, flags };
}

function ownWorkspace(root: string, modules: Set<string>) {
  const folders = [...modules].sort().map((dir) => (dir === '.' ? '.' : './' + dir));
  // A repository can give a module folder a name that is unsafe in a shell.
  const plain = folders.every((dir) => /^[a-zA-Z0-9_./@+-]+$/u.test(dir));
  const args = plain && folders.length ? ' ' + folders.join(' ') : '';
  const add = plain ? '' : ' Add the local module folders as use entries.';
  const command = 'go work init' + args;
  const init = process.platform === 'win32' ? command : 'GOWORK=off ' + command;
  const set = process.platform === 'win32' ? 'Set GOWORK=off for this command only. ' : '';
  const existing = real(join(root, 'go.work'));
  const unlink =
    existing && !here(root, dirname(existing))
      ? 'Remove only the go.work link in this checkout. '
      : '';
  const next =
    existing && !unlink
      ? 'Use the go.work in this checkout with its own module folders.'
      : `${unlink}${set}From the root of this checkout run "${init}".${add}`;
  return `${next} Clear any GOWORK override before running "temrax verify check".`;
}

function checkGo(
  root: string,
  cwd: string,
  env: Environment,
  tracked: Tracked,
  seen: Set<string>,
  args: readonly string[],
) {
  const { work, alternate, flags } = goSettings(cwd, env, args);
  const key = JSON.stringify([work ?? cwd, flags]);
  if (seen.has(key)) return;
  seen.add(key);
  const go = goQueries(root, cwd, env);
  const { external, members } = sources(go, root, work, cwd, alternate);
  if (!external.length) return;
  const local = new Map<string, string[]>();
  const folders = new Set<string>();
  for (const file of tracked()) {
    if (posix.basename(file) !== 'go.mod') continue;
    const path = join(root, file);
    const folder = posix.dirname(file);
    if (members.has(dirname(path))) folders.add(folder);
    const text = goText(path);
    if (!text || !external.some(({ name }) => text.includes(name) || text.includes('\\'))) continue;
    const name = go.name(path);
    if (!name || !external.some((entry) => entry.name === name)) continue;
    if (external.some((entry) => entry.use && entry.name === name)) folders.add(folder);
    const choices = local.get(name) ?? [];
    choices.push(folder);
    local.set(name, choices);
  }
  if (!local.size) return;
  for (const row of go.listed([...local.keys()], flags)) {
    const bar = row.indexOf('|');
    const name = row.slice(0, bar),
      path = row.slice(bar + 1);
    if (!local.has(name) || !isAbsolute(path)) continue;
    const actual = real(path);
    const matches = external.filter((entry) => entry.name === name && entry.target === actual);
    // Both a member and the workspace can name the very same folder.
    // Fixing the member's replacement cannot change a workspace selection.
    const source =
      matches.find((entry) => entry.use) ??
      matches.find((entry) => entry.file === work) ??
      matches[0];
    if (!source) continue;
    const problem = `Go module ${JSON.stringify(name)} resolves to folder ${JSON.stringify(basename(source.target))} outside this checkout.`;
    const origin = real(source.file);
    const outside = origin && !here(root, dirname(origin));
    const file = outside ? basename(source.file) : relative(root, source.file);
    const where = `The file ${JSON.stringify(file)}${source.line} is outside this checkout. Leave it unchanged.`;
    const choices = local.get(name)!;
    const copies = outside
      ? [...local].find(([, dirs]) => dirs.length > 1)
      : choices.length > 1
        ? ([name, choices] as const)
        : undefined;
    if (copies) {
      const [module, dirs] = copies;
      throw new CliRefusal(
        'workspace_outside_checkout',
        `${problem} ${outside ? where + ' ' : ''}Folders ${dirs.map((dir) => JSON.stringify(dir)).join(', ')} declare ${JSON.stringify(module)}. Choose only one for this checkout's workspace.`,
      );
    }
    if (outside) {
      const advice =
        source.file === alternate
          ? 'Remove the external -modfile override and run "temrax verify check".'
          : ownWorkspace(root, new Set([...folders, ...choices]));
      throw new CliRefusal('workspace_outside_checkout', `${problem} ${where} ${advice}`);
    }
    throw new CliRefusal(
      'workspace_outside_checkout',
      `${problem} In ${JSON.stringify(file)}${source.line} select ${JSON.stringify(choices[0])} from this checkout and run "temrax verify check".`,
    );
  }
}

function checkComposer(root: string, folder: string, tracked: Tracked) {
  const project = join(root, folder);
  const manifest = readManifest(reader(project), 'composer.json');
  if (!manifest) return;
  const config = manifest['config'];
  const dir =
    isRecord(config) && typeof config['vendor-dir'] === 'string' ? config['vendor-dir'] : 'vendor';
  const vendor = real(resolve(project, dir));
  if (!vendor || !real(join(vendor, 'autoload.php'))) return;
  const shared = !here(root, vendor);
  function refuseSharedVendor(vendor: string): never {
    const location = resolve(project, dir);
    const parent = real(dirname(location));
    const linked =
      parent &&
      here(root, parent) &&
      lstatSync(location, { throwIfNoEntry: false })?.isSymbolicLink();
    const fix = linked
      ? `Remove only the link ${JSON.stringify(basename(location))} in this checkout. Leave its target untouched.`
      : 'In composer.json set config.vendor-dir to "vendor" inside this checkout.';
    throw new CliRefusal(
      'workspace_outside_checkout',
      `Composer in ${JSON.stringify(folder)} uses vendor from folder ${JSON.stringify(basename(dirname(vendor)))} outside this checkout. ${fix} Then run "composer install" in ${JSON.stringify(folder)}.`,
    );
  }
  if (
    shared &&
    ['autoload', 'autoload-dev'].some(
      (field) => isRecord(manifest[field]) && Object.keys(manifest[field]).length,
    )
  )
    refuseSharedVendor(vendor);

  // Composer records paths relative to vendor/composer. A path repository may
  // be mirrored here or linked to a different worktree with the same lock file.
  const installed = readManifest(reader(vendor), 'composer/installed.json')?.['packages'];
  if (!Array.isArray(installed)) return;
  const read = reader(root);
  let names: Set<string> | undefined;
  for (const entry of installed) {
    if (!isRecord(entry)) continue;
    const { name, dist } = entry;
    const path = entry['install-path'];
    if (
      typeof name !== 'string' ||
      typeof path !== 'string' ||
      !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/iu.test(name)
    )
      continue;
    const target = real(resolve(vendor, 'composer', path));
    if (!target) continue;
    const outside = !here(root, target);
    const url =
      isRecord(dist) && dist['type'] === 'path' && typeof dist['url'] === 'string'
        ? dist['url']
        : null;
    if (!outside && !url) continue;
    const source = url ? real(resolve(project, url)) : null;
    // The origin of a mirror matters, not whether the copy is up to date.
    const foreign = outside ? target : source && !here(root, source) ? source : null;
    if (!foreign) continue;
    names ??= new Set(
      tracked()
        .filter((file) => posix.basename(file) === 'composer.json')
        .map((file) => readManifest(read, file)?.['name'])
        .filter((value) => typeof value === 'string'),
    );
    if (!names.has(name)) continue;
    if (shared) refuseSharedVendor(vendor);
    const fix =
      source && !here(root, source)
        ? `Correct the path repository in composer.json and run "composer update ${name}". Remove only ${JSON.stringify(posix.join(dir, name))} in this checkout, leaving any link target untouched. Then run "composer install".`
        : `Run "composer reinstall ${name}".`;
    throw new CliRefusal(
      'workspace_outside_checkout',
      `Composer package ${JSON.stringify(name)} comes from folder ${JSON.stringify(basename(foreign))} outside this checkout. Work in ${JSON.stringify(folder)}. ${fix}`,
    );
  }
}

export function checkLocalModules(
  { repository, git }: GitRepository,
  commands: readonly TestCommandConfig[],
  env: Environment,
) {
  let files: string[] | undefined;
  const tracked: Tracked = () => {
    try {
      files ??= indexedEntries(repository, git)
        // Git records a pinned submodule as one directory.
        .flatMap(({ mode, path }) =>
          mode === '160000' ? [path + '/go.mod', path + '/composer.json'] : [path],
        )
        .filter((path) => !/(^|\/)(vendor|testdata|node_modules)\//u.test(path));
    } catch {
      return [];
    }
    return files;
  };
  const checked = new Set<string>();
  for (const { tool, cwd = '.', args = [] } of commands) {
    if (tool !== 'go' && tool !== 'composer' && tool !== 'php') continue;
    const root = realpathSync.native(repository);
    if (tool === 'go') {
      // The preset runs go -C <module> test from the repository root.
      const change = args[0] === '-C' ? args[1] : args[0]?.match(/^--?C=(.+)$/u)?.[1];
      const dir = real(resolve(root, cwd, change ?? '.'));
      if (dir && here(root, dir)) checkGo(root, dir, env, tracked, checked, args);
    } else checkComposer(root, cwd, tracked);
  }
}
