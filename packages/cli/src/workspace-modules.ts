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

const moduleName = (source: string | null) => /^\s*module\s+"?([^\s"]+)/mu.exec(source ?? '')?.[1];

// Collect possible local folders and line numbers, never decide which version is active.
function* directives(file: string, base = dirname(file)) {
  const text = reader(dirname(file))(basename(file));
  let block = '';
  for (const [index, raw] of (text ?? '').split(/\r?\n/u).entries()) {
    const line = raw.replace(/(?:^|\s)\/\/.*$/u, '').trim();
    if (line === ')') {
      block = '';
      continue;
    }
    const start = /^(use|replace)\s*\($/u.exec(line);
    if (start) {
      block = start[1]!;
      continue;
    }
    const entry = block ? block + ' ' + line : line;
    const match = /^(?:use|replace\s+"?([^"\s]+)"?(?:\s+\S+)?\s+=>)\s+("[^"]+"|\S+)$/u.exec(entry);
    if (!match) continue;
    const path = match[2]!.replace(/^"|"$/gu, '');
    const folder = resolve(base, path);
    const target = real(folder);
    if (!target) continue;
    const name = match[1] ?? moduleName(reader(target)('go.mod'));
    if (name) yield { name, target, file, line: index + 1, use: !match[1], folder };
  }
}

function* sources(work: string | null, cwd: string, alternate: string | null) {
  if (!work) {
    const mod = enclosing(cwd, 'go.mod');
    if (mod) yield* directives(alternate ?? mod, dirname(mod));
    return;
  }
  for (const source of directives(work)) {
    yield source;
    if (source.use) yield* directives(join(source.folder, 'go.mod'));
  }
}

// Leave vendor selection to Go. A missing module must not hide the other answers.
// If the offline question fails, leave the diagnosis to the actual test command.
function listed(root: string, cwd: string, env: Environment, names: string[], flags: string[]) {
  const go = programOnPath(process.platform, env['PATH'], 'go', root);
  if (!go) return [];
  try {
    return execFileSync(
      go.found,
      ['list', '-m', '-e', ...flags, '-f', '{{.Path}}|{{.Dir}}', '--', ...names],
      {
        cwd,
        // Go may switch to a newer toolchain on PATH or in the module cache.
        // Cached toolchains still require checksum verification. Permit cached
        // answers, with a local file URL so a cache miss cannot contact a server.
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
      },
    ).split(/\r?\n/u);
  } catch {
    return [];
  }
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
  const exists = real(join(root, 'go.work'));
  const next = exists
    ? 'Use the go.work in this checkout with its own module folders.'
    : `${set}From the root of this checkout run "${init}".${add}`;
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
  const all = [...sources(work, cwd, alternate)];
  const external = all.filter(({ target }) => !here(root, target));
  if (!external.length) return;
  const read = reader(root);
  const local = new Map<string, string>();
  const members = new Set<string>();
  const module = enclosing(cwd, 'go.mod');
  for (const file of tracked()) {
    if (posix.basename(file) !== 'go.mod') continue;
    const name = moduleName(read(file));
    if (
      name &&
      (resolve(root, file) === module || all.some((entry) => entry.use && entry.name === name))
    )
      members.add(posix.dirname(file));
    if (name && external.some((source) => source.name === name))
      local.set(name, posix.dirname(file));
  }
  if (!local.size) return;
  for (const row of listed(root, cwd, env, [...local.keys()], flags)) {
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
    if (origin && !here(root, dirname(origin))) {
      const advice =
        source.file === alternate
          ? 'Remove the external -modfile override and run "temrax verify check".'
          : ownWorkspace(root, new Set([...members, local.get(name)!]));
      throw new CliRefusal(
        'workspace_outside_checkout',
        `${problem} The file ${JSON.stringify(basename(source.file))} at line ${source.line} is outside this checkout. Leave it unchanged. ${advice}`,
      );
    }
    const file = relative(root, source.file);
    throw new CliRefusal(
      'workspace_outside_checkout',
      `${problem} In ${JSON.stringify(file)} at line ${source.line} select ${JSON.stringify(local.get(name))} from this checkout and run "temrax verify check".`,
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
        ? "Point the path repository and its lock entry at this checkout's package. "
        : '';
    throw new CliRefusal(
      'workspace_outside_checkout',
      `Composer package ${JSON.stringify(name)} comes from folder ${JSON.stringify(basename(foreign))} outside this checkout. ${fix}In ${JSON.stringify(folder)} run "composer reinstall ${name}".`,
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
