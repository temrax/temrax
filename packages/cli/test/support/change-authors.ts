import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { changeAuthors } from '../../src/change-authors.ts';
import { CliRefusal } from '../../src/outcome.ts';
import { reviewCheckout, type Session } from './review-checkout.ts';
import { API_MODEL, NAME, PULL } from './review-platform.ts';
import { gitPath, MODEL } from './world.ts';

export const GEMINI = 'gemini-4-neon';
export const profile = (family: string, provider: string, model: string) => ({
  id: `${family}-${model.replace(/[^a-z0-9]/gu, '-')}`,
  provider,
  family,
  model,
  effort: 'high',
});
export const FAMILIES = {
  models: [
    profile('claude', 'anthropic', MODEL),
    profile('gpt', 'openai', API_MODEL),
    profile('gemini', 'google', GEMINI),
  ],
} as unknown as EffectiveConfig;

/** Asks for the families of the branch as it stands, for the caller given. */
export function world(t: TestContext) {
  const c = reviewCheckout(t);
  const ask = async (caller: Session | null, config = FAMILIES) => {
    const change = {
      repo: { repository: c.work, git: gitPath() },
      name: NAME,
      number: PULL,
      branch: 'feature',
      head: c.local('rev-parse', 'HEAD'),
      base: c.row.base,
    };
    const { entries, planning, open } = await changeAuthors(c.as(caller), change, config);
    const families = [...new Set(entries.map(({ family }) => family))].sort();
    if (open === null) return { families, planning };
    assert.ok(open instanceof CliRefusal);
    assert.equal(open.code, 'authors_unknown');
    assert.match(open.message, /--author <family>.* knows claude, gemini, gpt\.$/u);
    assert.ok(!open.message.includes(c.world.home));
    return { asks: families };
  };
  /** A second worktree at this commit. A mark from there counts by its commit alone. */
  const linked = (name = 'linked') => {
    const folder = join(c.world.root, name);
    c.local('worktree', 'add', '-q', '--detach', folder, 'HEAD');
    return folder;
  };
  const claude = c.session('claude-code', MODEL);
  const codex = c.session('codex', API_MODEL);
  return { ...c, ask, linked, claude, codex };
}
export const wrote = (...families: string[]) => ({ families, planning: 0 });
/** It asks, and still names who is known to have written. */
export const asks = (...families: string[]) => ({ asks: families });
