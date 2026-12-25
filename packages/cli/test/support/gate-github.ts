import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Host } from '../../src/host.ts';
import { placesOf } from '../../src/places.ts';
import { gateWorld, git, type GateWorld } from './gate-world.ts';
import { ok, platform, pullAnswer } from '../../../vcs-github/test/support/world.ts';

export const DECISIONS = 'refs/temrax/decisions';

/** The world with `main` moved by another delivery's change, and GitHub answering for PR 7. */
export async function onGitHub(
  t: TestContext,
  options: Parameters<typeof gateWorld>[1] & { readonly mainFiles?: Record<string, string> } = {},
) {
  const world = await gateWorld(t, options);
  const moved = world.commitOn(
    world.base,
    options.mainFiles ?? { 'docs/other.md': 'another delivery\n' },
    'Another delivery',
  );
  git(world.bare, ['update-ref', 'refs/heads/main', moved]);
  const github = platform({
    read: () => ok(pullAnswer({ headRefOid: world.head, baseRef: { target: { oid: moved } } })),
  });
  return { world, moved, github, host: hostWith(world, () => github.runner) };
}

export function hostWith(world: GateWorld, runner: Host['github']): Host {
  return { ...world.host, github: runner };
}

/** The gate's arguments on GitHub: no checkout, the adapter and a `gh` path the seam replaces. */
export function githubArgs(world: GateWorld, extra: readonly string[] = []): string[] {
  const args = world.gateArgs();
  args.splice(args.indexOf('--checkout'), 2);
  return [...args, '--vcs', 'github', '--gh', join(world.world.root, 'gh-stand-in'), ...extra];
}

export function checkoutsLeft(world: GateWorld): string[] {
  const folder = join(placesOf(world.world.host.home).state, 'gate', 'checkouts');
  return existsSync(folder) ? readdirSync(folder) : [];
}
