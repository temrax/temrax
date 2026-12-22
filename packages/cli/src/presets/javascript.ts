// JavaScript and TypeScript (`docs/technologies/javascript.md`): runs project test scripts via
// their package manager (npm, pnpm, Yarn Classic/Berry node-modules, Bun) and appends only report
// flags. Config-only setups and plain npm/pnpm projects keep direct commands and the version 7
// Node adapter byte for byte. Unhandled runners, scripts, or filters are refused by name.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { commandWords } from '../commands/command-line.ts';
import { UNSAFE_FOR_SCRIPTS } from '../commands/run-command.ts';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'JavaScript';
export const markers = ['package.json', 'bun.lock', 'bun.lockb', 'bunfig.toml'];

type PM = 'npm' | 'pnpm' | 'yarn1' | 'yarn4' | 'bun';
type Runner = 'jest' | 'vitest' | 'playwright' | 'bun' | 'node';
type Manifest = Readonly<Record<string, unknown>>;
type Filter = { neg: boolean; expr: string };
type TaskSpec = { tool: string; tasks: string[]; filters: Filter[]; pass: string[]; bad?: string };
type Member = {
  folder: string;
  name: string | null;
  manifest: Manifest;
  deps: Set<string>;
  cfgs: [string?, string?, string?];
};
type Target = {
  runner: Runner;
  scope: string;
  key?: string;
  args?: readonly string[];
  pass?: readonly string[];
  addRun?: boolean;
  nodePos?: boolean;
  wrapped?: boolean;
  coverage?: boolean;
  config?: string;
  projects?: readonly string[];
};
type Ctx = {
  members: Member[];
  rootScripts: Record<string, string>;
  turboRoot: Set<string>;
  paths: readonly string[];
};

const MAX_CMD = 32;
const EXAMPLE =
  'Name its test command, for example --test-command "npx --no-install jest --ci --no-cache --no-watchman --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".';
const refuse = (m: string) => `${m} ${EXAMPLE}`;
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isReal = (s: string | undefined): s is string => Boolean(s) && !/no test specified/u.test(s!);
const mp = (sc: string) => (sc === '.' ? 'package.json' : `${sc}/package.json`);
const eq = (a: string): [string, string | undefined] => {
  const i = a.indexOf('=');
  return i === -1 ? [a, undefined] : [a.slice(0, i), a.slice(i + 1)];
};

const IGNORED =
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs)(?:\/|$)/u;
const JEST_CFG = /^jest\.config\.(?:[cm]?[jt]s|json)$/u;
const VITEST_CFG = /^vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/u;
const PW_CFG = /^playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;
const JS_TEST = /(?:^|\/)(?:.+[._](?:test|spec)|__tests__\/[^/]+)\.[cm]?[jt]sx?$/u;
const RUNNER_RE =
  /\b(?:jest|vitest|playwright|mocha|ava|cypress|karma|jasmine|tap|uvu|tape|qunit|nightwatch|testcafe|codeceptjs|bun\s+test|node\s+[^\n]*--test)\b/u;
const NON_TEST =
  /^(?:build|compile|bundle|typecheck|type-check|check-types|types|lint|format|fmt|prettier|eslint|biome|oxlint|clean|codegen|generate|prisma:generate|db:generate)(?:[:_-].*)?$|^test:(?:typecheck|types|lint|code|other|format|check|style)$/u;
const CHECK_TOOL =
  /^(?:tsc|vue-tsc|svelte-check|eslint|prettier|biome|oxlint|stylelint|knip|sherif|publint|attw|depcheck|markdownlint|tsup|tsdown|esbuild|rollup|webpack|parcel|swc|babel|rimraf|graphql-codegen|size-limit)$/u;
const UNSUPPORTED =
  'mocha ava karma jasmine tap cypress webdriverio @wdio/cli uvu tape qunit @web/test-runner nightwatch testcafe codeceptjs @cucumber/cucumber @hapi/lab'.split(
    ' ',
  );
const BUILTINS = new Set([
  ...'jest vitest playwright node bun test run exec x dlx turbo lage nx cross-env dotenv npm-run-all npm-run-all2 run-s run-p'.split(
    ' ',
  ),
  ...UNSUPPORTED,
]);
const CONFLICTS: Record<Runner, RegExp> = {
  node: /^--(?:watch|test-reporter(?:-destination)?(?:=.*)?)$/u,
  bun: /^(?:--watch|-u|--update-snapshots|--reporter(?:-outfile)?(?:=.*)?)$/u,
  jest: /^(?:--watch|--watchAll|-u|--updateSnapshot|--outputFile(?:=.*)?|--testResultsProcessor(?:=.*)?)$/u,
  vitest:
    /^(?:--watch(?:=true)?|--watchAll|--ui|--open|-u|--update(?:=.*)?|--updateSnapshot|--outputFile(?:=.*)?)$/u,
  playwright:
    /^(?:--ui|--headed|--debug|--watch|-u|--last-failed|--output(?:=.*)?|--reporter(?:=.*)?|--update-snapshots(?:=(?!none$).*)?)$/u,
};
const DEV_FLAG =
  /^(?:watch|--watch|--watchAll|--ui|--open|--headed|--debug|-u|--update(?:=.*)?|--updateSnapshot|--update-snapshots(?:=.*)?)$/u;
const JEST_FLAGS = ['--ci', '--no-cache', '--no-watchman', '--json'];
const PW_FLAGS = ['--reporter=junit', '--retries=0', '--forbid-only', '--update-snapshots=none'];
const TASK_BOOL =
  /^-(?:s|A|R|p|i|v|W)$|^--(?:continue|parallel|no-cache|force|no-daemon|all|skip-nx-cache|if-present|silent|recursive|no-bail|stream|interlaced|topological|topological-dev|worktree|no-private)$/u;
const TASK_VAL = /^-j$|^--(?:concurrency|maxParallel|output-logs|log-order|ui|env-mode|jobs)$/u;
const FILTER_FL =
  /^-(?:F|p|w)$|^--(?:filter|scope|to|ignore|projects|exclude|include|from|workspace)$/u;
const NODE_VAL =
  /^-(?:r|C)$|^--(?:import|require|loader|conditions|test-(?:global-setup|name-pattern|skip-pattern|concurrency|timeout|shard|isolation))$/u;

function readJson(read: PresetProject['read'], p: string): Manifest | null {
  try {
    const t = read(p);
    const v: unknown = t === null ? null : JSON.parse(t);
    return isRec(v) ? v : null;
  } catch {
    return null;
  }
}

const depsOf = (m: Manifest | null) =>
  new Set(
    ['dependencies', 'devDependencies'].flatMap((f) => (isRec(m?.[f]) ? Object.keys(m[f]) : [])),
  );

function scriptsOf(m: Manifest | null) {
  const out: Record<string, string> = {};
  if (isRec(m?.['scripts']))
    for (const [k, v] of Object.entries(m['scripts'])) if (typeof v === 'string') out[k] = v.trim();
  return out;
}

function findCfg(paths: readonly string[], dir: string, re: RegExp) {
  const pre = dir === '.' ? '' : `${dir}/`;
  return paths
    .find(
      (p) =>
        p.startsWith(pre) && !p.slice(pre.length).includes('/') && re.test(p.slice(pre.length)),
    )
    ?.slice(pre.length);
}

const hasKey = (t: string | null, k: string) =>
  t !== null && new RegExp(`(?:^|[{,\\s])['"]?(?:${k})['"]?\\s*:`, 'mu').test(t);

const findTest = (paths: readonly string[], pre = '') =>
  paths.find((p) => p.startsWith(pre) && !/(?:^|\/)node_modules\//u.test(p) && JS_TEST.test(p));

function cfgArg(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const [f, v] = eq(args[i]!);
    if ((f === '--config' || f === '-c') && (v ?? args[i + 1]))
      return (v ?? args[i + 1]!).replace(/^\.\//u, '');
  }
  return null;
}

function globRe(pat: string) {
  const segs = pat.replace(/^\.\/|\/+$/gu, '').split('/');
  const body = segs.map((s, i) => {
    const end = i === segs.length - 1;
    if (s === '**') return end ? '.*' : '(?:.+/)?';
    return s.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&').replace(/\*/gu, '[^/]*') + (end ? '' : '/');
  });
  return new RegExp(`^${body.join('')}$`, 'u');
}

function workspaceFolders(
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
) {
  const raw: string[] = [];
  const yaml = read('pnpm-workspace.yaml');
  if (yaml !== null) {
    let on = false;
    for (const line of yaml.split(/\r?\n/u)) {
      const c = line.replace(/\s+#.*$/u, '').trimEnd();
      if (!c.trim() || c.trimStart().startsWith('#')) continue;
      if (!/^\s/u.test(c)) on = /^packages\s*:\s*$/u.test(c);
      else if (on) {
        const v = /^\s+-\s+(.+)$/u
          .exec(c)?.[1]
          ?.trim()
          .replace(/^(['"])(.*)\1$/u, '$2');
        if (v) raw.push(v);
      }
    }
  } else {
    const ws = root?.['workspaces'];
    const arr = Array.isArray(ws)
      ? ws
      : isRec(ws) && Array.isArray(ws['packages'])
        ? ws['packages']
        : [];
    for (const e of arr) if (typeof e === 'string') raw.push(e);
  }
  if (!raw.length) return [];
  const inc = raw.filter((p) => !p.startsWith('!')).map(globRe);
  const exc = raw.filter((p) => p.startsWith('!')).map((p) => globRe(p.slice(1)));
  const ok = (d: string) =>
    d !== '.' && !IGNORED.test(d) && inc.some((r) => r.test(d)) && !exc.some((r) => r.test(d));
  const dirs = paths
    .filter((p) => posix.basename(p) === 'package.json')
    .map((p) => posix.dirname(p));
  return [...new Set(dirs)].filter(ok).sort();
}

function classifyPM(
  paths: readonly string[],
  read: PresetProject['read'],
  root: Manifest | null,
  members: readonly string[],
): { pm: PM } | string {
  const has = (p: string) => paths.includes(p);
  const locks = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
  const rLocks = locks.filter(has);
  if (rLocks.length > 1) return refuse(`Competing lockfiles found (${rLocks.join(', ')}).`);
  if (has('package-lock.json') && (has('npm-shrinkwrap.json') || has('pnpm-workspace.yaml')))
    return refuse('Competing lockfiles or package manager files found.');
  for (const m of members) {
    const f = locks.find((n) => n !== rLocks[0] && has(`${m}/${n}`));
    if (f) return refuse(`Competing lockfile "${m}/${f}" found in workspace.`);
  }
  const pnp = (w: string) => refuse(`${w} Set "nodeLinker: node-modules" in .yarnrc.yml.`);
  if (has('.pnp.cjs') || has('.pnp.mjs')) return pnp("Yarn Plug'n'Play is not supported.");
  const decl = typeof root?.['packageManager'] === 'string' ? root['packageManager'] : '';
  if (rLocks[0] === 'yarn.lock' || /^yarn@/u.test(decl)) {
    if (has('.yarnrc.yml')) {
      const lk =
        /^\s*nodeLinker\s*:\s*['"]?([A-Za-z0-9_-]+)['"]?/mu.exec(read('.yarnrc.yml') ?? '')?.[1] ??
        'pnp';
      return lk === 'node-modules'
        ? { pm: 'yarn4' }
        : pnp(`Yarn Berry with nodeLinker "${lk}" is not supported.`);
    }
    const berry =
      (has('yarn.lock') && /^__metadata:\s*$/mu.test(read('yarn.lock') ?? '')) ||
      /^yarn@(?:[2-9]|[1-9]\d+)\./u.test(decl) ||
      paths.some((p) => p.startsWith('.yarn/releases/') || p.startsWith('.yarn/cache/'));
    return berry
      ? pnp("Yarn Berry defaults to Plug'n'Play, which is not supported.")
      : { pm: 'yarn1' };
  }
  if (rLocks[0]?.startsWith('bun.') || has('bunfig.toml') || /^bun@/u.test(decl))
    return { pm: 'bun' };
  if (rLocks[0] === 'pnpm-lock.yaml' || has('pnpm-workspace.yaml') || /^pnpm@/u.test(decl))
    return { pm: 'pnpm' };
  return { pm: 'npm' };
}

function nestedProblem(
  paths: readonly string[],
  read: PresetProject['read'],
  members: readonly string[],
) {
  const mSet = new Set(members);
  const nested = new Set<string>();
  for (const p of paths) {
    if (IGNORED.test(posix.dirname(p))) continue;
    if (/(?:^|\/)deno\.jsonc?$/u.test(p) && !/(?:^|\/)(?:tests?|__tests__)\//u.test(p))
      return `Found Deno configuration (${p}). Temrax has no preset for Deno yet. Name its test command, for example --test-command "deno test --junit-path={reports}/deno.xml" --test-reports "{reports}/deno.xml".`;
    if (posix.basename(p) === 'package.json') {
      const d = posix.dirname(p);
      if (d !== '.' && !mSet.has(d)) nested.add(d);
    }
  }
  const runners = ['jest', 'vitest', '@playwright/test', ...UNSUPPORTED];
  for (const d of [...nested].sort()) {
    const inTest = /(?:^|\/)(?:tests?|__tests__)\//u.test(`${d}/`);
    const m = readJson(read, `${d}/package.json`);
    if (!m) {
      if (!inTest) return refuse(`Its ${d}/package.json is unreadable.`);
      continue;
    }
    const ts = scriptsOf(m)['test'];
    if (inTest) {
      if (isReal(ts)) return refuse(`Found a nested JavaScript project with tests in "${d}".`);
      continue;
    }
    const deps = depsOf(m);
    const hasCfg =
      findCfg(paths, d, JEST_CFG) || findCfg(paths, d, VITEST_CFG) || findCfg(paths, d, PW_CFG);
    if (
      isReal(ts) ||
      runners.some((n) => deps.has(n)) ||
      hasCfg ||
      paths.includes(`${d}/bunfig.toml`) ||
      findTest(paths, `${d}/`)
    )
      return refuse(`Found a nested JavaScript project with tests in "${d}" outside workspaces.`);
  }
  return null;
}

// --- Script, wrapper, chain, and task-runner parsing ---

function splitAnd(script: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let q: '"' | "'" | null = null;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    if (q) {
      if (q === '"' && (ch === '$' || ch === '`')) return null;
      cur += ch;
      if (ch === q) q = null;
    } else if (ch === "'" || ch === '"') {
      q = ch;
      cur += ch;
    } else if (ch === '&' && script[i + 1] === '&') {
      if (!cur.trim()) return null;
      out.push(cur.trim());
      cur = '';
      i += 1;
    } else if (/[|&;<>$`()\r\n]/u.test(ch)) return null;
    else cur += ch;
  }
  return q === null && cur.trim() ? [...out, cur.trim()] : null;
}

function stripExec(w: readonly string[]): readonly string[] {
  if (w[0] === 'bun' && w[1] === 'x') return w.slice(2);
  if (!['npx', 'yarn', 'pnpm', 'bunx'].includes(w[0] ?? '')) return w;
  let i = 1;
  while (i < w.length && ['--no-install', 'exec', '-s', '--silent'].includes(w[i]!)) i += 1;
  return w.slice(i);
}

function unwrap(words: readonly string[]) {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[i]!)) i += 1;
  let wrapped = i > 0;
  let rest = words.slice(i);
  for (let n = 0; n < 3; n += 1) {
    const u = stripExec(rest);
    if (u[0] === 'cross-env-shell') return { rest: [] as string[], wrapped: true, shell: true };
    if (u[0] === 'cross-env') {
      let j = 1;
      while (j < u.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(u[j]!)) j += 1;
      rest = u.slice(u[j] === '--' ? j + 1 : j);
      wrapped = true;
    } else if (u[0] === 'dotenv' || u[0] === 'dotenv-cli') {
      const sep = u.indexOf('--');
      if (sep === -1) return { rest: [] as string[], wrapped: true, shell: false };
      rest = u.slice(sep + 1);
      wrapped = true;
    } else break;
  }
  return { rest, wrapped, shell: false };
}

function scriptHop(link: string, self: string, scripts: Readonly<Record<string, string>>) {
  const w = commandWords(link);
  if (!w || w.length < 2) return null;
  const [a, b, c] = w;
  const isRun =
    (a === 'node' && b === '--run') || (/^(?:npm|pnpm|yarn|bun)$/u.test(a!) && b === 'run');
  const key = isRun
    ? c
    : b === 'test' && /^(?:npm|pnpm|yarn)$/u.test(a!)
      ? 'test'
      : /^(?:pnpm|yarn|bun)$/u.test(a!)
        ? b
        : undefined;
  if (
    !key ||
    key.startsWith('-') ||
    key === self ||
    (key !== 'test' && BUILTINS.has(key)) ||
    !Object.hasOwn(scripts, key)
  )
    return null;
  const rest = w.slice(isRun ? 3 : 2);
  if (
    rest.some((x) =>
      /^-(?:ws|w|r|F|C)$|^--(?:workspaces|workspace|recursive|filter|prefix|dir)(?:=|$)/u.test(x),
    )
  )
    return null;
  return { key, value: scripts[key]!, extra: rest[0] === '--' ? rest.slice(1) : rest };
}

const mkFilter = (raw: string, neg = false): Filter =>
  neg
    ? { neg: true, expr: raw }
    : raw.startsWith('!')
      ? { neg: true, expr: raw.slice(1) }
      : { neg: false, expr: raw };

function parseTask(rest: readonly string[]): TaskSpec | null {
  const sep = rest.indexOf('--');
  const raw = sep === -1 ? rest : rest.slice(0, sep);
  const pass = sep === -1 ? [] : [...rest.slice(sep + 1)];
  const toks = /^(?:pnpm|npm|yarn)$/u.test(raw[0] ?? '') ? raw : stripExec(raw);
  const tool = toks[0] ?? '';
  if (tool === 'nx' && toks[1] === 'affected')
    return { tool, tasks: [], filters: [], pass, bad: 'affected' };
  const yarnFor = tool === 'yarn' && toks[1] === 'workspaces' && toks[2] === 'foreach';
  const isRunner = tool === 'turbo' || tool === 'lage' || (tool === 'nx' && toks[1] === 'run-many');
  if (!isRunner && tool !== 'pnpm' && tool !== 'npm' && !yarnFor) return null;

  let i = yarnFor
    ? 3
    : tool === 'nx' || ((tool === 'turbo' || tool === 'lage') && toks[1] === 'run')
      ? 2
      : 1;
  const tasks: string[] = [];
  const filters: Filter[] = [];
  const pos: string[] = [];
  let allWs = false;
  let bad: string | undefined;
  let afterRun = false;
  for (; i < toks.length; i += 1) {
    const a = toks[i]!;
    if (yarnFor && (afterRun || a === 'run')) {
      if (afterRun) pos.push(a);
      else afterRun = true;
      continue;
    }
    const [fl, eqv] = eq(a);
    const vals = (multi: boolean) => {
      const xs = eqv ? (multi ? eqv.split(',') : [eqv]) : [];
      if (multi)
        while (!eqv && toks[i + 1] && !toks[i + 1]!.startsWith('-'))
          xs.push(...toks[++i]!.split(','));
      else if (!eqv && toks[i + 1]) xs.push(toks[++i]!);
      return xs.filter(Boolean);
    };
    if (fl === '--affected' || fl === '--since') {
      bad = a;
      break;
    }
    if (
      (tool === 'pnpm' && (fl === '-r' || fl === '--recursive')) ||
      (tool === 'npm' && (fl === '--workspaces' || fl === '-ws'))
    )
      allWs = true;
    else if (tool === 'nx' && /^-(?:t|-targets?)$/u.test(fl)) {
      const xs = vals(true);
      if (!xs.length) return null;
      tasks.push(...xs);
    } else if (FILTER_FL.test(fl)) {
      const xs = vals(tool === 'nx');
      if (!xs.length) return null;
      filters.push(...xs.map((x) => mkFilter(x, fl === '--ignore' || fl === '--exclude')));
    } else if (fl === '--parallel') {
      if (!eqv && /^\d+$/u.test(toks[i + 1] ?? '')) i += 1;
    } else if (TASK_BOOL.test(fl)) continue;
    else if (TASK_VAL.test(fl)) {
      if (!eqv) i += 1;
    } else if (a.startsWith('-') || tool === 'nx') {
      bad = a;
      break;
    } else (isRunner ? tasks : pos).push(a);
  }
  if (isRunner) return tasks.length || bad ? { tool, tasks, filters, pass, bad } : null;
  if (yarnFor)
    return pos[0] || bad
      ? { tool, tasks: pos[0] ? [pos[0]] : [], filters, pass: [...pos.slice(1), ...pass], bad }
      : null;
  if (!allWs && !filters.length) return null;
  const ti = pos[0] === 'run' ? 1 : 0;
  const task =
    tool === 'pnpm' ? pos[ti] : pos[0] === 'test' ? 'test' : pos[0] === 'run' ? pos[1] : undefined;
  return task && task !== 'exec' && task !== 'dlx'
    ? {
        tool,
        tasks: [task],
        filters,
        pass: tool === 'pnpm' ? [...pos.slice(ti + 1), ...pass] : pass,
        bad,
      }
    : null;
}

function expandRunAll(
  rest: readonly string[],
  self: string,
  scripts: Readonly<Record<string, string>>,
) {
  const u = stripExec(rest);
  const keys = Object.keys(scripts).sort();
  const out: string[] = [];
  for (let i = 1; i < u.length && u[i] !== '--'; i += 1) {
    if (/^--(?:max-parallel|npm-path|node-path)$/u.test(u[i]!)) {
      i += 1;
      continue;
    }
    if (u[i]!.startsWith('-')) continue;
    const p = u[i]!;
    const re = p.includes('*')
      ? new RegExp(`^${p.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&').replace(/\*/gu, '.*')}$`, 'u')
      : null;
    const hits = re
      ? keys.filter((k) => k !== self && re.test(k))
      : p !== self && Object.hasOwn(scripts, p)
        ? [p]
        : [];
    if (!hits.length) return null;
    for (const h of hits) if (!out.includes(h)) out.push(h);
  }
  return out.length ? out : null;
}

function filterMembers(members: readonly Member[], filters: readonly Filter[]): string[] | string {
  for (const f of filters)
    if (f.expr.includes('...') || /[\^[\]]/u.test(f.expr)) return (f.neg ? '!' : '') + f.expr;
  const hit = (m: Member, e: string) => {
    if (!/[/*]/u.test(e) && !e.startsWith('./'))
      return m.name === e || m.folder === e || posix.basename(m.folder) === e;
    const n = e.replace(/^\.\/|\/+$/gu, '');
    return n.endsWith('/**')
      ? m.folder === n.slice(0, -3) || m.folder.startsWith(`${n.slice(0, -3)}/`)
      : globRe(e).test(m.folder);
  };
  const pos = filters.filter((f) => !f.neg);
  const neg = filters.filter((f) => f.neg);
  return members
    .filter(
      (m) => (!pos.length || pos.some((f) => hit(m, f.expr))) && !neg.some((f) => hit(m, f.expr)),
    )
    .map((m) => m.folder);
}

function isCheck(w: readonly string[]) {
  const u = stripExec(w);
  const h = u[0] ?? '';
  return (
    CHECK_TOOL.test(h) ||
    (/^(?:vite|next|nuxt|astro)$/u.test(h) && /^(?:build|typegen|check)$/u.test(u[1] ?? '')) ||
    (h === 'prisma' && u[1] === 'generate') ||
    (/^(?:npm|pnpm|yarn|bun)$/u.test(w[0]!) &&
      NON_TEST.test((w[1] === 'run' ? w[2] : w[1]) ?? '')) ||
    (w[0] === 'node' && w[1] === '--run' && NON_TEST.test(w[2] ?? ''))
  );
}

function inspectLink(link: string) {
  const words = commandWords(link);
  if (words === null) return { kind: 'shell' as const };
  const { rest, wrapped, shell } = unwrap(words);
  if (shell) return { kind: 'shell' as const };
  if (!rest.length) return { kind: 'unknown' as const };
  const u = stripExec(rest);
  if (/^(?:npm-run-all2?|run-[sp])$/u.test(u[0] ?? '')) return { kind: 'run-all' as const, rest };
  const tr = parseTask(rest);
  if (tr)
    return !tr.bad &&
      tr.tasks.length &&
      tr.tasks.every((t) => NON_TEST.test(t.replace(/^\/\/#/u, '')))
      ? { kind: 'check' as const, label: rest.join(' ') }
      : { kind: 'task' as const, tr };
  const hit = (
    runner: Runner,
    args: readonly string[],
    extra?: { addRun?: boolean; nodePos?: boolean; coverage?: boolean },
  ) => ({
    kind: 'runner' as const,
    runner,
    args,
    conflict: args.find((a) => CONFLICTS[runner].test(a)) ?? null,
    wrapped,
    ...extra,
  });
  if (rest[0] === 'node') {
    const args = rest.slice(1);
    if (!args.includes('--test'))
      return isCheck(rest)
        ? { kind: 'check' as const, label: rest.join(' ') }
        : { kind: 'unknown' as const };
    const nodePos = args.some(
      (a, i) => !a.startsWith('-') && !(i > 0 && NODE_VAL.test(args[i - 1]!)),
    );
    return hit('node', args, { nodePos });
  }
  if (rest[0] === 'bun' && rest[1] === 'test') return hit('bun', rest.slice(2));
  const tool = u[0] ?? '';
  if (UNSUPPORTED.includes(tool)) return { kind: 'unsupported' as const, runner: tool };
  const args = u.slice(1);
  if (tool === 'jest') return hit('jest', args, { coverage: args.includes('--coverage') });
  if (tool === 'vitest') {
    if (args[0] && /^(?:bench|typecheck|list|init|related|dev)$/u.test(args[0]))
      return { kind: 'unknown' as const };
    if (args[0] === 'watch')
      return {
        kind: 'runner' as const,
        runner: 'vitest' as const,
        args: args.slice(1),
        conflict: 'watch',
        wrapped,
      };
    const ra = args[0] === 'run' ? args.slice(1) : args;
    return hit('vitest', ra, {
      addRun: !(args[0] === 'run' || args.includes('--run') || args.includes('--watch=false')),
      coverage: ra.some((a) => a === '--coverage' || a === '--coverage=true'),
    });
  }
  if (tool === 'playwright' && args[0] === 'test') return hit('playwright', args.slice(1));
  return isCheck(rest)
    ? { kind: 'check' as const, label: rest.join(' ') }
    : { kind: 'unknown' as const };
}

function expandTask(
  ctx: Ctx,
  sc: string,
  key: string,
  tr: TaskSpec,
  depth: number,
  pass: readonly string[],
): Target[] | string {
  const file = mp(sc);
  if (tr.bad) return refuse(`Script "${key}" in ${file} uses "${tr.tool}" with "${tr.bad}".`);
  const matched = filterMembers(ctx.members, tr.filters);
  if (typeof matched === 'string')
    return refuse(`Script "${key}" in ${file} uses dynamic filter "${matched}".`);
  const out: Target[] = [];
  const next = [...tr.pass, ...pass];
  for (const raw of tr.tasks) {
    const rootOnly = raw.startsWith('//#');
    const task = rootOnly ? raw.slice(3) : raw;
    const isRoot =
      rootOnly ||
      (tr.tool === 'turbo' &&
        (ctx.turboRoot.has(task) || (task !== 'test' && Object.hasOwn(ctx.rootScripts, task))));
    if (isRoot && Object.hasOwn(ctx.rootScripts, task) && task !== key) {
      const sub = resolveScript(
        ctx,
        '.',
        task,
        ctx.rootScripts[task],
        ctx.rootScripts,
        depth + 1,
        next,
      );
      if (typeof sub === 'string') return sub;
      if (!sub) return refuse(`Task "${task}" in package.json is not a recognized test runner.`);
      out.push(...sub);
      if (rootOnly) continue;
    }
    for (const m of ctx.members) {
      if (!matched.includes(m.folder)) continue;
      const ms = scriptsOf(m.manifest);
      if (isReal(ms[task])) {
        const sub = resolveScript(ctx, m.folder, task, ms[task], ms, depth + 1, next);
        if (typeof sub === 'string') return sub;
        if (!sub)
          return refuse(`Script "${task}" in ${mp(m.folder)} is not a recognized test runner.`);
        out.push(...sub);
      } else if (tr.tool === 'nx' && ctx.paths.includes(`${m.folder}/project.json`)) {
        return refuse(`Task "${task}" in ${m.folder}/project.json has no package.json script.`);
      }
    }
  }
  return out.length
    ? out
    : refuse(
        `Task runner "${tr.tool}" in ${file} (${tr.tasks.join(', ')}) matched no member test script.`,
      );
}

function resolveLink(
  ctx: Ctx,
  sc: string,
  key: string,
  text: string,
  scripts: Readonly<Record<string, string>>,
  depth: number,
  pass: readonly string[],
  linkKey: string | undefined,
  chained: boolean,
): Target[] | string | null {
  const fail = (why: string) => refuse(`Script "${key}" in ${mp(sc)} ${why}`);
  const p = inspectLink(text);
  if (p.kind === 'shell') return fail('uses shell syntax.');
  if (p.kind === 'unsupported') return refuse(`Temrax has no preset for ${p.runner} yet.`);
  if (p.kind === 'check') return fail(`includes build or check step "${p.label}".`);
  if (p.kind === 'task') return expandTask(ctx, sc, key, p.tr, depth, pass);
  if (p.kind === 'run-all') {
    if (depth >= 2) return fail('nests script runners too deeply.');
    const names = expandRunAll(p.rest, key, scripts);
    if (!names) return fail(`references unexpanded pattern "${text}".`);
    const out: Target[] = [];
    for (const n of names) {
      const sub = resolveScript(ctx, sc, n, scripts[n], scripts, depth + 1, pass);
      if (typeof sub === 'string') return sub;
      if (!sub) return refuse(`Script "${n}" in ${mp(sc)} is not a recognized test runner.`);
      out.push(...sub);
    }
    return out;
  }
  if (p.kind === 'runner') {
    if (p.conflict) return fail(`uses "${p.conflict}", which contradicts a single run.`);
    const addRun = Boolean(p.addRun && !pass.includes('--run') && !pass.includes('--watch=false'));
    const t: Target = {
      runner: p.runner,
      scope: sc,
      args: [...p.args, ...pass],
      pass,
      addRun,
      nodePos: p.nodePos,
      wrapped: p.wrapped,
      coverage: p.coverage,
    };
    if (linkKey) t.key = linkKey;
    return [t];
  }
  return chained ? fail(`includes "${text}", which is not a recognized test runner.`) : null;
}

function resolveScript(
  ctx: Ctx,
  sc: string,
  key: string,
  val: string | undefined,
  scripts: Readonly<Record<string, string>>,
  depth = 0,
  pass: readonly string[] = [],
  allowPrep = false,
): Target[] | string | null {
  if (!isReal(val)) return [];
  const fail = (why: string) => refuse(`Script "${key}" in ${mp(sc)} ${why}`);
  const hop = scriptHop(val, key, scripts);
  if (hop) {
    if (depth >= 2) return fail('nests script runners too deeply.');
    return resolveScript(
      ctx,
      sc,
      hop.key,
      hop.value,
      scripts,
      depth + 1,
      [...hop.extra, ...pass],
      allowPrep,
    );
  }
  const links = splitAnd(val);
  if (!links) return fail('uses shell syntax.');
  if (links.length === 1)
    return resolveLink(ctx, sc, key, links[0]!, scripts, depth, pass, key, false);
  const parts = links.map((raw) => {
    const lh = scriptHop(raw, key, scripts);
    const res = lh
      ? resolveScript(ctx, sc, lh.key, lh.value, scripts, depth + 1, [...lh.extra, ...pass])
      : resolveLink(ctx, sc, key, raw, scripts, depth, pass, undefined, true);
    return { raw, res };
  });
  if (parts.every((p) => Array.isArray(p.res) && p.res.length > 0))
    return parts.flatMap((p) => p.res as Target[]);
  const last = parts.at(-1)!;
  const lastTarget = Array.isArray(last.res) && last.res.length === 1 ? last.res[0]! : null;
  if (
    allowPrep &&
    lastTarget &&
    lastTarget.runner !== 'playwright' &&
    !lastTarget.nodePos &&
    parts.slice(0, -1).every((p) => inspectLink(p.raw).kind === 'unknown' && !RUNNER_RE.test(p.raw))
  )
    return [{ ...lastTarget, key, wrapped: true }];
  if (
    parts.slice(0, -1).some((p) => Array.isArray(p.res) && p.res.length > 0) &&
    !Array.isArray(last.res)
  )
    return fail(`runs a test runner followed by "${last.raw}".`);
  const bad = parts.find((p) => typeof p.res === 'string');
  return typeof bad?.res === 'string' ? bad.res : fail(`includes "${links.join(' && ')}".`);
}

function uniqueName(base: string, detail: string | null, used: Set<string>) {
  let c = (detail ? `${base}-${detail}` : base)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (!/^[a-z]/u.test(c)) c = `js-${c}`;
  c = c.slice(0, 28).replace(/-+$/u, '');
  if (/^(?:|con|prn|aux|nul|com[0-9]|lpt[0-9])$/u.test(c)) c = `${base}-tests`.slice(0, 28);
  let name = c;
  for (let i = 2; used.has(name); i += 1)
    name = `${c.slice(0, 31 - String(i).length).replace(/-+$/u, '')}-${i}`;
  used.add(name);
  return name;
}

function scopeNodeArgs(member: string, args: readonly string[]): string[] | string {
  const out: string[] = [];
  for (const a of args) {
    if (!a.startsWith('-')) {
      const joined =
        a.startsWith('/') || /^[A-Za-z]:/u.test(a) ? '..' : posix.normalize(`${member}/${a}`);
      if (joined === '..' || joined.startsWith('../')) return a;
      out.push(joined);
    } else if (/^-(?:r)$|^--(?:import|require|loader|test-global-setup)(?:=|$)/u.test(a)) return a;
    else out.push(a);
  }
  return out;
}

function reportFlags(t: Target, file: string, name: string) {
  const pass = (t.pass ?? []).filter((a) => !(t.runner === 'vitest' && a === '--run' && !t.addRun));
  if (t.runner === 'vitest')
    return [...pass, ...(t.addRun ? ['--run'] : []), '--reporter=junit', `--outputFile=${file}`];
  if (t.runner === 'jest') return [...pass, ...JEST_FLAGS, `--outputFile=${file}`];
  if (t.runner === 'playwright') return [...pass, ...PW_FLAGS, `--output={reports}/${name}`];
  if (t.runner === 'bun') return [...pass, '--reporter=junit', `--reporter-outfile=${file}`];
  return [...pass, '--test-reporter=junit', `--test-reporter-destination=${file}`];
}

function emitTarget(
  t: Target,
  pm: PM,
  m: Member | undefined,
  pnpmWs: boolean,
  used: Set<string>,
  singleLegacy: boolean,
  totalPw: number,
): PresetCommand | string {
  const isRoot = t.scope === '.';
  const pwSolo = t.runner === 'playwright' && totalPw === 1;
  const detail = isRoot
    ? t.key && t.key !== 'test' && t.key !== 'test:root' && !pwSolo
      ? t.key
      : null
    : t.key && t.key !== 'test'
      ? `${t.scope}-${t.key}`
      : pwSolo
        ? null
        : t.scope;
  const name = uniqueName(isRoot && singleLegacy ? 'javascript' : t.runner, detail, used);
  const direct =
    (t.runner === 'node' && Boolean(t.nodePos)) ||
    (pm === 'yarn1' && !isRoot && t.runner === 'playwright');
  if (t.key && direct && t.wrapped)
    return refuse(`Script "${t.key}" in ${mp(t.scope)} cannot forward flags after a wrapper.`);

  const ext = t.runner === 'jest' ? 'json' : 'xml';
  const file =
    isRoot && (name === 'javascript' || name === t.runner)
      ? `{reports}/${t.runner}.${ext}`
      : `{reports}/${name}.${ext}`;
  const mk = (tool: string, args: readonly string[]): PresetCommand => ({
    name,
    tool,
    args,
    format: t.runner === 'jest' ? 'jest-json' : 'junit-xml',
    reports: t.runner === 'playwright' ? 'stdout' : [{ files: file }],
  });

  if (t.key && !direct) {
    const flags = reportFlags(t, file, name);
    if (
      UNSAFE_FOR_SCRIPTS.test(t.key) ||
      /\s/u.test(t.key) ||
      flags.some((a) => UNSAFE_FOR_SCRIPTS.test(a))
    )
      return refuse(`Script "${t.key}" has characters unsafe on Windows.`);
    if (isRoot) {
      if (pm === 'npm') return mk('npm', ['--silent', 'run', t.key, '--', ...flags]);
      return mk(pm === 'yarn1' || pm === 'yarn4' ? 'yarn' : pm, [
        ...(pm === 'yarn4' ? [] : ['--silent']),
        'run',
        t.key,
        ...flags,
      ]);
    }
    if (pm === 'npm')
      return mk('npm', ['--silent', `--workspace=${t.scope}`, 'run', t.key, '--', ...flags]);
    if (pm === 'pnpm')
      return mk('pnpm', [
        '--silent',
        ...(pnpmWs ? ['--filter', `./${t.scope}`] : ['--dir', t.scope]),
        'run',
        t.key,
        ...flags,
      ]);
    if (pm === 'bun') return mk('bun', ['--silent', '--cwd', t.scope, 'run', t.key, ...flags]);
    if (!m?.name || UNSAFE_FOR_SCRIPTS.test(m.name) || /\s/u.test(m.name))
      return refuse(`Workspace member "${t.scope}/package.json" must declare a valid "name".`);
    return mk('yarn', ['workspace', m.name, 'run', t.key, ...flags]);
  }
  const args = t.args ?? [];
  if (t.runner === 'node') {
    const sc = isRoot ? args : scopeNodeArgs(t.scope, args);
    return typeof sc === 'string'
      ? refuse(`Found unsupported path argument "${sc}" in "${t.scope}/package.json".`)
      : mk('node', ['--test-reporter=junit', `--test-reporter-destination=${file}`, ...sc]);
  }
  if (t.runner === 'vitest') {
    const cfg = !isRoot ? (t.config ?? m?.cfgs[1]) : undefined;
    const sc = !isRoot ? ['--root', t.scope, ...(cfg ? ['--config', cfg] : [])] : [];
    return mk('npx', [
      '--no-install',
      'vitest',
      'run',
      ...sc,
      ...args,
      '--reporter=junit',
      `--outputFile=${file}`,
    ]);
  }
  if (t.runner === 'jest')
    return mk('npx', [
      '--no-install',
      'jest',
      ...JEST_FLAGS,
      `--outputFile=${file}`,
      ...(t.projects ? ['--projects', ...t.projects] : []),
      ...args,
    ]);
  if (t.runner === 'bun')
    return mk('bun', ['test', '--reporter=junit', `--reporter-outfile=${file}`, ...args]);
  const pwCfg = t.config ?? (m?.cfgs[2] ? `${t.scope}/${m.cfgs[2]}` : undefined);
  const hasCfg = args.some((a) => a === '--config' || a === '-c' || a.startsWith('--config='));
  if (!isRoot && !pwCfg && !hasCfg)
    return refuse(`Found @playwright/test in "${t.scope}" without a playwright.config file.`);
  return mk('npx', [
    '--no-install',
    'playwright',
    'test',
    ...(!isRoot && pwCfg && !hasCfg ? [`--config=${pwCfg}`] : []),
    ...args,
    ...PW_FLAGS,
    `--output={reports}/${name}`,
  ]);
}

function scanExtras(
  ctx: Ctx,
  planned: Target[],
  allCoveredBy: Set<Runner>,
  read: PresetProject['read'],
  root: Manifest | null,
  memberMap: Map<string, Member>,
): boolean | string {
  let added = false;
  const hasThresh = (sc: string, r: Runner, args: readonly string[]) => {
    const man = sc === '.' ? root : (memberMap.get(sc)?.manifest ?? null);
    if (r === 'jest' && isRec(man?.['jest']) && 'coverageThreshold' in man['jest']) return true;
    if (r !== 'vitest' && r !== 'jest') return false;
    const f =
      cfgArg(args) ??
      findCfg(
        ctx.paths,
        sc,
        r === 'vitest' ? /^(?:vitest\.(?:config|workspace)|vite\.config)\.[cm]?[jt]s$/u : JEST_CFG,
      );
    return Boolean(
      f &&
      hasKey(
        read(sc === '.' ? f : posix.normalize(`${sc}/${f}`)),
        r === 'vitest' ? 'thresholds' : 'coverageThreshold',
      ),
    );
  };
  const isCov = (r: Runner, sc: string, args: readonly string[], cov: boolean) => {
    if (cov && hasThresh(sc, r, args)) return false;
    const cfg = cfgArg(args);
    const diff = args.some((a) =>
      /^-(?:r|-root|-projects|-env|-environment|-mode|-rootDir)$/u.test(eq(a)[0]),
    );
    return planned.some((p) => {
      if (p.runner !== r || (p.scope !== sc && !(sc !== '.' && allCoveredBy.has(r)))) return false;
      const pCfg = p.config ?? cfgArg(p.args ?? []);
      return cfg ? pCfg === cfg || pCfg === `${sc}/${cfg}` : !diff && !cfgArg(p.args ?? []);
    });
  };
  const scopes: readonly [string, Manifest | null][] = [
    ['.', root],
    ...ctx.members.map((m) => [m.folder, m.manifest] as [string, Manifest]),
  ];
  for (const [sc, man] of scopes) {
    const scripts = scriptsOf(man);
    for (const key of Object.keys(scripts).sort()) {
      if (!/^test[:_-]/u.test(key) || !isReal(scripts[key]) || NON_TEST.test(key)) continue;
      if (planned.some((p) => p.scope === sc && p.key === key)) continue;
      const base = /^(.+)[:_-]local$/u.exec(key)?.[1];
      if (
        base &&
        planned.some(
          (p) =>
            p.scope === sc &&
            (p.key === base || (base === 'test:e2e' && p.runner === 'playwright')),
        )
      )
        continue;
      const val = scripts[key]!;
      const res = resolveScript(ctx, sc, key, val, scripts, 0, [], true);
      if (Array.isArray(res)) {
        for (const t of res) {
          if (isCov(t.runner, t.scope, t.args ?? [], Boolean(t.coverage))) continue;
          const idx = t.coverage
            ? planned.findIndex(
                (p) =>
                  p.scope === t.scope &&
                  p.runner === t.runner &&
                  cfgArg(p.args ?? []) === cfgArg(t.args ?? []),
              )
            : -1;
          if (idx >= 0) planned[idx] = t;
          else planned.push(t);
          added = true;
        }
        continue;
      }
      const links = splitAnd(val);
      if (!links) {
        if (RUNNER_RE.test(val))
          return refuse(`Found test script "${key}" in ${mp(sc)} using shell syntax.`);
        continue;
      }
      for (const raw of links) {
        const lh = scriptHop(raw, key, scripts);
        const eff = lh?.value ?? raw;
        const p = inspectLink(eff);
        const effLinks = lh && !RUNNER_RE.test(eff) ? splitAnd(eff) : null;
        if (
          effLinks?.every((s) => {
            const k = inspectLink(s).kind;
            return k === 'check' || k === 'unknown';
          })
        )
          continue;
        if (p.kind === 'check' || (p.kind === 'unknown' && !RUNNER_RE.test(eff))) continue;
        if (p.kind === 'unsupported')
          return refuse(`Found test script "${key}" in ${mp(sc)} using ${p.runner}.`);
        const sub = lh
          ? resolveScript(ctx, sc, lh.key, lh.value, scripts, 1, lh.extra)
          : p.kind === 'task' && p.tr.tasks.length && /^--(?:affected|since)/u.test(p.tr.bad ?? '')
            ? resolveScript(
                ctx,
                sc,
                key,
                eff.replace(/\s+--(?:affected|since(?:=\S+)?)/gu, ''),
                scripts,
              )
            : null;
        if (
          Array.isArray(sub) &&
          sub.every((t) => isCov(t.runner, t.scope, t.args ?? [], Boolean(t.coverage)))
        )
          continue;
        if (
          p.kind === 'runner' &&
          p.conflict &&
          DEV_FLAG.test(p.conflict) &&
          (!p.coverage ||
            planned.some((x) => x.scope === sc && x.runner === p.runner && x.coverage)) &&
          isCov(
            p.runner,
            sc,
            p.args.filter((a) => a !== p.conflict),
            false,
          )
        )
          continue;
        return typeof res === 'string'
          ? res
          : refuse(`Found test script "${key}" in ${mp(sc)} that Temrax does not run.`);
      }
    }
  }
  return added;
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const has = (p: string) => paths.includes(p);
  const root = has('package.json') ? readJson(read, 'package.json') : null;
  if (has('package.json') && !root) return refuse('Its package.json is unreadable.');
  const members = workspaceFolders(paths, read, root);
  const pmRes = classifyPM(paths, read, root, members);
  if (typeof pmRes === 'string') return pmRes;
  const { pm } = pmRes;

  const memberMap = new Map<string, Member>();
  const rootDeps = depsOf(root);
  const allDeps = new Set(rootDeps);
  for (const folder of members) {
    const manifest = readJson(read, `${folder}/package.json`);
    if (!manifest) return refuse(`Its ${folder}/package.json is unreadable.`);
    const deps = depsOf(manifest);
    for (const d of deps) allDeps.add(d);
    memberMap.set(folder, {
      folder,
      name: typeof manifest['name'] === 'string' ? manifest['name'] : null,
      manifest,
      deps,
      cfgs: [
        findCfg(paths, folder, JEST_CFG),
        findCfg(paths, folder, VITEST_CFG),
        findCfg(paths, folder, PW_CFG),
      ],
    });
  }
  const memberList = [...memberMap.values()];
  const nested = nestedProblem(paths, read, members);
  if (nested) return nested;
  const badDep = UNSUPPORTED.find((n) => allDeps.has(n));
  if (badDep) return refuse(`Temrax has no preset for ${badDep} yet.`);

  const rootScripts = scriptsOf(root);
  const rawTest = rootScripts['test'];
  const tj = has('turbo.json') ? readJson(read, 'turbo.json') : null;
  const tSec = tj?.['tasks'] ?? tj?.['pipeline'];
  const turboRoot = new Set(
    isRec(tSec)
      ? Object.keys(tSec)
          .filter((k) => k.startsWith('//#'))
          .map((k) => k.slice(3))
      : [],
  );
  const ctx: Ctx = { members: memberList, rootScripts, turboRoot, paths };

  const rootRes = resolveScript(ctx, '.', 'test', rawTest, rootScripts);
  if (typeof rootRes === 'string') return rootRes;
  const rootTargets = rootRes ?? [];
  const rootExpanded =
    rootTargets.length > 1 || rootTargets.some((t) => t.scope !== '.' || t.key !== 'test');
  const singleRoot = !rootExpanded && rootTargets.length === 1 ? rootTargets[0]! : null;

  const memberOwn = new Map<string, Target[]>();
  const rootMSet = new Set(rootTargets.filter((t) => t.scope !== '.').map((t) => t.scope));
  for (const m of memberList) {
    if (rootMSet.has(m.folder)) continue;
    const ms = scriptsOf(m.manifest);
    if (!isReal(ms['test'])) continue;
    const r = resolveScript(ctx, m.folder, 'test', ms['test'], ms);
    if (typeof r === 'string') return r;
    if (r === null)
      return refuse(`Found a test script in "${m.folder}/package.json" that Temrax does not run.`);
    memberOwn.set(m.folder, r);
  }

  const rJest = findCfg(paths, '.', JEST_CFG);
  const rHasJest = Boolean(rJest || root?.['jest'] !== undefined);
  const rJestProj =
    (isRec(root?.['jest']) && 'projects' in root['jest']) ||
    hasKey(rJest ? read(rJest) : null, 'projects');
  const rVitest = findCfg(paths, '.', VITEST_CFG);
  const rVitestCov = Boolean(
    rVitest &&
    (/^vitest\.workspace\./u.test(rVitest) || hasKey(read(rVitest), 'projects|workspace')),
  );
  const rPw = findCfg(paths, '.', PW_CFG);
  const mHas = (m: Member, r: Runner) =>
    Boolean(memberOwn.get(m.folder)?.some((t) => t.runner === r));
  const jestM = memberList.filter(
    (m) => m.cfgs[0] || m.manifest['jest'] !== undefined || m.deps.has('jest') || mHas(m, 'jest'),
  );
  const vitestM = memberList.filter((m) => m.cfgs[1] || m.deps.has('vitest') || mHas(m, 'vitest'));
  const pwM = memberList.filter(
    (m) => m.cfgs[2] || m.deps.has('@playwright/test') || mHas(m, 'playwright'),
  );

  if (!rootExpanded && rHasJest && !rJestProj) {
    const f = jestM.find(
      (m) => (m.cfgs[0] || m.manifest['jest'] !== undefined) && !memberOwn.has(m.folder),
    );
    if (f)
      return refuse(
        `Found member Jest config in "${f.cfgs[0] ? `${f.folder}/${f.cfgs[0]}` : mp(f.folder)}", but root Jest config lacks "projects".`,
      );
  }
  if (!rootExpanded && rVitest && !rVitestCov) {
    const f = vitestM.find((m) => m.cfgs[1] && !memberOwn.has(m.folder));
    if (f)
      return refuse(
        `Found member Vitest config in "${f.folder}/${f.cfgs[1]}", but root ${rVitest} lacks "projects" or "workspace".`,
      );
  }

  const planned: Target[] = [...rootTargets];
  const allCoveredBy = new Set<Runner>();
  const bunfig = has('bunfig.toml') ? read('bunfig.toml') : null;
  const hasPlan = (r: Runner, sc?: string) =>
    planned.some((t) => t.runner === r && (sc === undefined || t.scope === sc));
  const rootSelects =
    singleRoot?.runner === 'jest' &&
    (singleRoot.args ?? []).some((a) =>
      /^-(?:c|-config|-projects|-selectProjects)$/u.test(eq(a)[0]),
    );
  let jestProjects = false;

  if (!rootExpanded) {
    const useMV =
      (!rVitest && singleRoot?.runner !== 'vitest' && vitestM.some((m) => m.cfgs[1])) ||
      (vitestM.length > 0 && !rVitestCov && vitestM.some((m) => memberOwn.has(m.folder)));
    if (
      !hasPlan('vitest', '.') &&
      (rVitest || (rootDeps.has('vitest') && !vitestM.length && !memberOwn.size))
    )
      planned.push({ runner: 'vitest', scope: '.', ...(rVitest ? { config: rVitest } : {}) });
    if (hasPlan('vitest', '.') && !useMV && !singleRoot?.args?.length) allCoveredBy.add('vitest');
    if (useMV)
      for (const m of vitestM) {
        const own = memberOwn.get(m.folder)?.filter((t) => t.runner === 'vitest') ?? [];
        planned.push(
          ...(own.length
            ? own
            : [
                {
                  runner: 'vitest' as const,
                  scope: m.folder,
                  ...(m.cfgs[1] ? { config: m.cfgs[1] } : {}),
                },
              ]),
        );
      }
    if (rHasJest || rootDeps.has('jest') || jestM.length > 0 || singleRoot?.runner === 'jest') {
      jestProjects = !hasPlan('jest', '.') && !rHasJest && jestM.length > 0 && !rootSelects;
      if (jestProjects)
        planned.push({ runner: 'jest', scope: '.', projects: jestM.map((m) => m.folder) });
      else if (!hasPlan('jest', '.')) planned.push({ runner: 'jest', scope: '.' });
      if (!jestProjects && !rootSelects) allCoveredBy.add('jest');
    }
    if (
      pm === 'bun' &&
      !planned.length &&
      !memberOwn.size &&
      (allDeps.has('@types/bun') ||
        allDeps.has('bun-types') ||
        Boolean(bunfig && /^\s*\[test(?:\.|\])/mu.test(bunfig)) ||
        Boolean(findTest(paths)))
    )
      planned.push({ runner: 'bun', scope: '.' });
    if (hasPlan('bun', '.') && !singleRoot?.args?.length) allCoveredBy.add('bun');
    if (
      hasPlan('bun') &&
      bunfig &&
      /\[test\.reporter\][\s\S]*?^\s*junit\s*=|\[test\][\s\S]*?^\s*reporter\.junit\s*=/mu.test(
        bunfig,
      )
    )
      return 'Its bunfig.toml configures [test.reporter] junit, which overrides --reporter-outfile in Bun. Remove that setting, or pass --test-command "bun test" --test-reports "<path>".';
  }

  if (!hasPlan('playwright', '.') && (rPw || (rootDeps.has('@playwright/test') && !pwM.length))) {
    const p = isReal(rootScripts['test:e2e']) ? inspectLink(rootScripts['test:e2e']) : null;
    const useE2e =
      p?.kind === 'runner' && p.runner === 'playwright' && !p.conflict && (!rPw || !cfgArg(p.args));
    planned.push(
      useE2e
        ? { runner: 'playwright', scope: '.', key: 'test:e2e', args: p.args, wrapped: p.wrapped }
        : { runner: 'playwright', scope: '.', ...(rPw ? { config: rPw } : {}) },
    );
  }
  const pwExp = singleRoot?.runner === 'playwright' ? cfgArg(singleRoot.args ?? []) : null;
  for (const m of pwM) {
    if ((m.cfgs[2] && pwExp === `${m.folder}/${m.cfgs[2]}`) || hasPlan('playwright', m.folder))
      continue;
    const ownPw = memberOwn.get(m.folder)?.find((t) => t.runner === 'playwright');
    if (ownPw) planned.push(ownPw);
    else if (m.cfgs[2])
      planned.push({ runner: 'playwright', scope: m.folder, config: `${m.folder}/${m.cfgs[2]}` });
    else if (!rootExpanded)
      return refuse(`Found @playwright/test in "${m.folder}" without a playwright.config file.`);
  }
  for (const [folder, list] of memberOwn) {
    for (const t of list) {
      if (
        !hasPlan(t.runner, folder) &&
        !(
          !t.wrapped &&
          !t.args?.length &&
          allCoveredBy.has(t.runner) &&
          !(t.runner === 'vitest' && rVitest && !rVitestCov)
        )
      )
        planned.push(t);
    }
  }

  const coveredM = new Set(planned.filter((t) => t.scope !== '.').map((t) => t.scope));
  if (jestProjects) for (const m of jestM) coveredM.add(m.folder);
  if (pwExp)
    for (const m of pwM)
      if (m.cfgs[2] && pwExp === `${m.folder}/${m.cfgs[2]}`) coveredM.add(m.folder);

  let addedExtra = false;
  if (planned.length) {
    const ex = scanExtras(ctx, planned, allCoveredBy, read, root, memberMap);
    if (typeof ex === 'string') return ex;
    addedExtra = ex;
  }

  const result: PresetCommand[] = [];
  const environment: string[] = [];
  const used = new Set<string>();
  const seen = new Set<string>();
  const singleLegacy =
    planned.length === 1 &&
    planned[0]!.scope === '.' &&
    (planned[0]!.runner === 'node' || planned[0]!.runner === 'vitest');
  const totalPw = planned.filter((t) => t.runner === 'playwright').length;
  const pnpmWs = has('pnpm-workspace.yaml');
  for (const t of planned) {
    const dk = `${t.runner}\0${t.scope}\0${t.key ?? ''}\0${(t.args ?? []).join('\0')}`;
    if (seen.has(dk)) continue;
    seen.add(dk);
    const cmd = emitTarget(
      t,
      pm,
      t.scope === '.' ? undefined : memberMap.get(t.scope),
      pnpmWs,
      used,
      singleLegacy,
      totalPw,
    );
    if (typeof cmd === 'string') return cmd;
    result.push(cmd);
    if (cmd.reports === 'stdout' && !environment.includes('PLAYWRIGHT_BROWSERS_PATH'))
      environment.push('PLAYWRIGHT_BROWSERS_PATH');
  }

  if (result.length > MAX_CMD)
    return refuse(
      `Found ${result.length} JavaScript test commands, and Temrax runs at most ${MAX_CMD}.`,
    );
  if (!result.length) {
    if (!isReal(rawTest)) {
      const f = findTest(paths);
      return f
        ? refuse(
            `Found JavaScript or TypeScript tests (${f}), but no recognized test runner or script in package.json.`,
          )
        : { commands: [], environment: [], keepAdapter: pm === 'npm' || pm === 'pnpm' };
    }
    return refuse('Temrax does not know the test script of its package.json.');
  }
  if (isReal(rawTest) && rootRes === null)
    return refuse('Its package.json test script does not match the detected test runner.');
  if (members.length && !allCoveredBy.size && !rootSelects) {
    for (const m of members) {
      if (coveredM.has(m)) continue;
      const f = findTest(paths, `${m}/`);
      if (f)
        return refuse(
          `Found test files in workspace member "${m}" (${f}), but no test script or runner configuration covers it.`,
        );
    }
  }
  if (jestProjects && !allCoveredBy.size && planned.every((t) => t.runner === 'jest')) {
    const rt = paths.find(
      (p) => !members.some((m) => p.startsWith(`${m}/`)) && !IGNORED.test(p) && JS_TEST.test(p),
    );
    if (rt)
      return refuse(
        `Found root test file "${rt}" outside the Jest workspace members (${jestM.map((m) => m.folder).join(', ')}).`,
      );
  }

  const fitsLegacy =
    !rootExpanded &&
    !addedExtra &&
    planned.every(
      (t) =>
        t.scope === '.' &&
        /^(?:node|vitest|playwright)$/u.test(t.runner) &&
        !t.wrapped &&
        (t.runner === 'node' || (!t.args?.length && !t.addRun)),
    );
  return {
    commands: result,
    environment,
    keepAdapter: (pm === 'npm' || pm === 'pnpm') && fitsLegacy,
  };
}

/** One-line `temrax init` note when JavaScript test scripts expect `.env` or local services. */
export function javascriptExternalNote(
  configured: readonly TestCommandConfig[],
  paths: readonly string[],
  read: (path: string) => string | null,
): string | null {
  if (!configured.some((c) => /^(?:npm|pnpm|yarn|bun)$/u.test(c.tool))) return null;
  const hasDotenv = paths.some(
    (p) =>
      posix.basename(p) === 'package.json' &&
      !IGNORED.test(posix.dirname(p)) &&
      Object.values(scriptsOf(readJson(read, p))).some((v) => /\bdotenv(?:-cli)?\b/u.test(v)),
  );
  const hasService = paths.some((p) =>
    /(?:^|\/)(?:(?:docker-)?compose\.ya?ml|prisma\/schema\.prisma|drizzle\.config\.[cm]?[jt]s)$/u.test(
      p,
    ),
  );
  return hasDotenv || hasService
    ? 'Some JavaScript test scripts expect an untracked .env file or local database/services and will fail loudly without them.'
    : null;
}
