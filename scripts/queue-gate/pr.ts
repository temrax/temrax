// The required workflow runs this entry at its protected source, even for a draft.
// Read only Git objects from the proposed merge. The queue checks its own tree later.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { ENFORCING } from './v5/enforcing.ts';
import { isRecord, parseExactJson } from './v5/json.ts';
import { regularFileOf } from './v5/tree.ts';

// The clean runner has no installed packages. Resolve only the two workspace imports
// of the product classifier and configuration reader, from this source checkout.
async function product() {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === '@temrax/core/config' || name === '@temrax/schema/config') {
        const file = name === '@temrax/core/config' ? 'core' : 'schema';
        return {
          shortCircuit: true,
          url: new URL('../../packages/' + file + '/src/config.ts', import.meta.url).href,
        };
      }
      return next(name, context);
    },
  });
  try {
    const { classifyChange } = await import('../../packages/verify/src/guard.ts');
    const { resolveConfig } = await import('../../packages/core/src/config.ts');
    return { classifyChange, resolveConfig };
  } finally {
    hooks.deregister();
  }
}

const decode = (data: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
const commit = (value: unknown) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/u.test(value))
    throw new Error('Expected a full commit.');
  return value;
};

export async function scopeOf(
  env: NodeJS.ProcessEnv,
  eventText: string,
  read: (...args: string[]) => Uint8Array,
) {
  const git = (...args: string[]) => decode(read(...args));
  const event: unknown = JSON.parse(eventText);
  const pr = isRecord(event) ? event.pull_request : null;
  if (
    env.GITHUB_EVENT_NAME !== 'pull_request' ||
    !env.GITHUB_REPOSITORY ||
    env.GITHUB_WORKFLOW_REF !==
      env.GITHUB_REPOSITORY + '/.github/workflows/queue-gate.yml@refs/heads/main' ||
    !isRecord(pr) ||
    !isRecord(pr.base) ||
    !isRecord(pr.head) ||
    pr.base.ref !== 'main'
  )
    throw new Error('Expected a pull request to main and a workflow from main.');
  const source = commit(env.GITHUB_WORKFLOW_SHA);
  let base = commit(pr.base.sha);
  const head = commit(pr.head.sha),
    merge = commit(env.GITHUB_SHA);
  if (git('rev-parse', 'HEAD').trim() !== source) throw new Error('Wrong workflow checkout.');
  for (const sha of new Set([source, base]))
    git('merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main');
  const parents = git('rev-list', '--parents', '-1', merge).trim();
  if (parents !== [merge, base, head].join(' ')) {
    // GitHub can rebuild the merge on main before advancing the reported PR base.
    if (
      parents !== [merge, source, head].join(' ') ||
      !git('rev-list', '--first-parent', source).split('\n').includes(base)
    )
      throw new Error('Proposed merge does not bind a protected base and the event head.');
    base = source;
  }
  const path = 'temrax.config.json';
  const blob = regularFileOf(git('ls-tree', '-z', base, '--', path), path);
  if (!blob) throw new Error('Missing base configuration.');
  const project = git('cat-file', 'blob', blob);
  parseExactJson(project);
  const names = git(
    'diff',
    '--no-renames',
    '--no-ext-diff',
    '--ignore-submodules=none',
    '--name-only',
    '-z',
    base,
    merge,
    '--',
  ).split('\0');
  if (names.pop() !== '' || names.includes('')) throw new Error('Incomplete path set.');
  const { classifyChange, resolveConfig } = await product();
  const scope = classifyChange(names, resolveConfig({ project }), ENFORCING);
  return scope.kind === 'mixed'
    ? { exit: 1, reason: 'mixed_change', rules: scope.rule, product: scope.product }
    : { exit: 0, kind: scope.kind };
}

if (import.meta.main) {
  try {
    const result = await scopeOf(
      process.env,
      readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'),
      (...args) =>
        execFileSync('git', ['--no-replace-objects', ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
    );
    console.log(JSON.stringify(result));
    process.exitCode = result.exit;
  } catch {
    console.error('Cannot establish the trusted pull request scope.');
    process.exitCode = 1;
  }
}
