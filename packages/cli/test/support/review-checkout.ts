// A user's checkout for `temrax review` without options: a branch with one pull request on an
// invented GitHub, client sessions with records and marks in an invented home, and a reviewer that
// answers through the stub of the Responses API. No client and no helper is started.
import fs, {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { TestContext } from 'node:test';
import { run } from '../../src/cli.ts';
import type { Host } from '../../src/host.ts';
import { placesOf } from '../../src/places.ts';
import { markSession } from '../../src/session-mark.ts';
import {
  defaultBranchAnswer,
  ok,
  platform,
  pullAnswer,
} from '../../../vcs-github/test/support/world.ts';
import { git } from './gate-world.ts';
import { CONFIG, NAME, onPlatform, PULL } from './review-platform.ts';
import { makeHost, removeAll, type World } from './world.ts';

export const REVIEWED = {
  ...CONFIG,
  review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
};
export const ORDER = { title: 'Refuse an order above the stock', body: 'ORDER-MARK\n\nTwo lines.' };

const VARIABLES = {
  'claude-code': 'CLAUDE_CODE_SESSION_ID',
  codex: 'CODEX_THREAD_ID',
  antigravity: 'ANTIGRAVITY_CONVERSATION_ID',
} as const;
type Client = keyof typeof VARIABLES;
export interface Session {
  readonly client: Client;
  readonly id: string;
}

const line = (value: unknown) => JSON.stringify(value) + '\n';
let sessions = 0;

/** The path of a session's record in the home, as each client names it. */
export function recordPath(home: string, { client, id }: Session, helper?: string): string {
  if (client === 'antigravity')
    return join(
      ...[home, '.gemini', 'antigravity', 'brain', id],
      ...['.system_generated', 'logs', 'transcript.jsonl'],
    );
  if (client === 'codex')
    return join(
      home,
      '.codex',
      'sessions',
      '2026',
      '12',
      `rollout-2026-12-22T10-00-00-${id}.jsonl`,
    );
  const folder = join(home, '.claude', 'projects', 'started-elsewhere');
  return helper ? join(folder, id, 'subagents', `${helper}.jsonl`) : join(folder, `${id}.jsonl`);
}

/** The lines a client writes for one answer of each model. */
export const answersOf = (client: Client, models: readonly unknown[]) =>
  models
    .map((model) =>
      client === 'claude-code'
        ? line({ type: 'user', message: { content: 'text' } }) +
          line({ type: 'assistant', message: { id: 'm', model } })
        : client === 'codex'
          ? line({ type: 'turn_context', payload: { model } })
          : line({ type: 'PLANNER_RESPONSE', source: 'MODEL', model }),
    )
    .join('');

/** A whole record. Codex says in its first line where the thread began. */
export const recordOf = (client: Client, models: readonly unknown[]) =>
  (client === 'codex' ? line({ type: 'session_meta', payload: { source: 'cli' } }) : '') +
  answersOf(client, models);

export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The platform is invented, so a test needs no installed GitHub CLI. */
export function inventedGh(t: TestContext): void {
  const gh = process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh';
  const original = fs.realpathSync;
  fs.realpathSync = new Proxy(original, {
    apply: (fn, self, args) => (args[0] === gh ? process.execPath : Reflect.apply(fn, self, args)),
  });
  syncBuiltinESMExports();
  t.after(() => {
    fs.realpathSync = original;
    syncBuiltinESMExports();
  });
}

interface CheckoutTemplate {
  readonly dir: string;
  readonly base: string;
  readonly candidate: string;
  readonly head: string;
}

const templates = new Map<string, CheckoutTemplate>();
let cleanupRegistered = false;

function checkoutTemplate(config: object): CheckoutTemplate {
  const key = JSON.stringify(config);
  const existing = templates.get(key);
  if (existing) return existing;
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once('exit', () => {
      for (const { dir } of templates.values()) {
        try {
          removeAll(dir);
        } catch {
          // Best-effort cleanup of process-scoped template repositories.
        }
      }
      templates.clear();
    });
  }
  const dir = mkdtempSync(join(tmpdir(), 'temrax-review-tpl-'));
  const commit = (message: string) => {
    git(dir, ['add', '--all']);
    git(dir, ['-c', 'maintenance.auto=false', 'commit', '-q', '--allow-empty', '-m', message]);
    return git(dir, ['rev-parse', 'HEAD']);
  };
  git(dir, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(join(dir, 'temrax.config.json'), JSON.stringify(config, null, 2));
  writeFileSync(join(dir, 'example.ts'), 'export const example = 1;\n');
  const base = commit('invented base');
  writeFileSync(join(dir, 'example.ts'), 'export const example = 2;\n');
  const candidate = commit('invented candidate');
  git(dir, ['checkout', '-q', '-b', 'feature', base]);
  git(dir, ['branch', '-q', '-f', 'main', base]);
  git(dir, ['remote', 'add', 'origin', `https://github.com/${NAME}.git`]);
  writeFileSync(join(dir, 'example.ts'), 'export const example = 7;\n');
  const head = commit('Next');
  const built = { dir, base, candidate, head };
  templates.set(key, built);
  return built;
}

export function reviewCheckout(t: TestContext, config: object = REVIEWED) {
  const template = checkoutTemplate(config);
  const baseHost = makeHost(t);
  const { root } = baseHost;
  const work = join(root, 'repository');
  cpSync(template.dir, work, { recursive: true });
  const prebuilt: World = {
    ...baseHost,
    repository: work,
    base: template.base,
    candidate: template.candidate,
    file(name, content) {
      const path = join(root, name);
      writeFileSync(path, content);
      return path;
    },
    listing(folder) {
      const found: string[] = [];
      const walk = (current: string) => {
        for (const name of readdirSync(current)) {
          const path = join(current, name);
          found.push(relative(folder, path));
          if (statSync(path).isDirectory()) walk(path);
        }
      };
      walk(folder);
      return found.sort();
    },
  };
  const p = onPlatform(t, config, prebuilt);
  const { world, api } = p;
  const local = (...args: string[]) => git(work, args);
  const commit = (files: Readonly<Record<string, string>>, message = 'Next') => {
    for (const [path, text] of Object.entries(files)) write(join(work, path), text);
    local('add', '--all');
    local('commit', '-q', '--allow-empty', '-m', message);
    return local('rev-parse', 'HEAD');
  };
  const row = {
    number: PULL,
    source: NAME,
    target: NAME,
    branch: 'feature',
    state: 'open',
    draft: false,
    head: template.head,
    base: world.base,
    ref: 'main',
  };
  const github: { rows: unknown[]; order: unknown; calls: number; tip?: string } = {
    rows: [row],
    order: ORDER,
    calls: 0,
  };
  const service = platform({
    read: () => ok(pullAnswer({ headRefOid: row.head, baseRef: { target: { oid: row.base } } })),
    defaultBranch: () => ok(defaultBranchAnswer('main', github.tip ?? row.base, NAME)),
  });
  const host: Host = {
    ...p.host,
    github: () => ({
      run: async (args, input, limit) => {
        github.calls++;
        const answer = (value: unknown) => ({
          exit: 0,
          stdout: Buffer.from(JSON.stringify(value)),
        });
        const endpoint = args.find((arg) => arg.startsWith(`repos/${NAME}/`));
        if (endpoint?.startsWith(`repos/${NAME}/pulls?state=closed`)) return answer([]);
        if (endpoint?.startsWith(`repos/${NAME}/pulls?`)) return answer(github.rows);
        if (endpoint === `repos/${NAME}/pulls/${PULL}`)
          return github.order === null
            ? { exit: 1, stdout: Buffer.from('') }
            : answer(github.order);
        return service.runner.run(args, input, limit);
      },
    }),
  };
  inventedGh(t);
  let folder = work;
  t.mock.method(process, 'cwd', () => folder);

  const environmentOf = ({ client, id }: Session) => ({ [VARIABLES[client]]: id });
  const as = (session: Session | null): Host =>
    session === null
      ? host
      : { ...host, environment: { ...host.environment, ...environmentOf(session) } };
  const last = () => JSON.parse(world.lines.at(-1)!);
  return {
    ...p,
    world,
    api,
    host,
    row,
    github,
    work,
    local,
    commit,
    as,
    last,
    /** Moves the branch on and lets GitHub know. */
    push(files: Readonly<Record<string, string>>) {
      row.head = commit(files);
      return row.head;
    },
    from(path: string) {
      folder = path;
    },
    session(client: Client, ...models: unknown[]): Session {
      sessions++;
      const id = `0e1d2c3b-4a59-4687-9a5b-${sessions.toString(16).padStart(12, '0')}`;
      const session = { client, id };
      if (models.length > 0) write(recordPath(world.home, session), recordOf(client, models));
      return session;
    },
    /** What a command such as `temrax verify run` leaves where the session stands. */
    async mark(
      session: Session,
      named: { role?: string; pullRequest?: number; at?: Date; folder?: string } = {},
    ) {
      const { role = null, pullRequest = null, at, folder: where = work } = named;
      const own = { ...as(session), ...(at ? { now: () => at } : {}) };
      const kept = await markSession(own, where, { role, pullRequest });
      if (kept !== 'marked') throw new Error(kept);
    },
    async review(session: Session | null, ...args: string[]) {
      const exit = await run(['review', ...(args.length ? args : ['run'])], as(session));
      return { exit, line: last() };
    },
    /** Removes session marks, client transcripts and router results while keeping stored verdicts. */
    resetSessions() {
      const places = placesOf(world.home);
      for (const path of [
        places.sessionMarks,
        places.routerResults,
        join(world.home, '.claude'),
        join(world.home, '.codex'),
        join(world.home, '.gemini'),
      ])
        rmSync(path, { recursive: true, force: true });
    },
    /** Every file of the checkout with its bytes, ignored ones included. */
    files: () =>
      readdirSync(work, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && !join(entry.parentPath, entry.name).includes('.git'))
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((path) => [path, readFileSync(path, 'utf8')]),
  };
}
