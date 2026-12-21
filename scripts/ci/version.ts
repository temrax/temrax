import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { versionDiff } from '../../packages/verify/src/version-diff.ts';
import { CONFIG_FILE, queueRunsLinux } from './queue-rules.ts';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function git(args: string[]) {
  return decoder.decode(
    execFileSync('git', ['--no-replace-objects', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }),
  );
}

export async function versionOnly(base: string, head: string) {
  if (process.env.GITHUB_REPOSITORY !== 'temrax/temrax' || !/^[a-f0-9]{40}$/.test(base))
    return false;
  try {
    const config = git(['show', base + ':' + CONFIG_FILE]);
    return (
      JSON.parse(config)?.operation?.mode === 'single-user' &&
      queueRunsLinux(config, ['packages/cli/package.json']) &&
      (await versionDiff(async (args) => git(args), base, head)) !== null
    );
  } catch {
    return false;
  }
}

// The separate candidate workflow must keep its disposable build on every other tooling PR.
if (import.meta.main) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'));
  const skip =
    process.env.GITHUB_EVENT_NAME === 'pull_request' &&
    (await versionOnly(event.pull_request?.base?.sha, process.env.GITHUB_SHA!));
  appendFileSync(process.env.GITHUB_OUTPUT!, 'version-only=' + skip + '\n');
}
