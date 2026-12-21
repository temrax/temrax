// A stale second review must require a hidden new item even when another delta item is visible.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bindRequest, buildView, RouterRefusal } from '@temrax/router';
import type { ReviewView, ViewBinding } from '@temrax/router';
import { planRound, scopedPrompt, scopeBlock } from '../src/index.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';

const security = {
  exclude: [],
  secretPatterns: [],
  readProfile: { denyPaths: [], allowedTools: [] },
};
const hiddenName = 'sk-' + 'abcdefghijklmnop';
const unchangedName = 'sk-' + 'qrstuvwxyzabcdef';
const hiddenFile = `src/${hiddenName}.ts`;
const hiddenFolderFile = `src/${hiddenName}/x.ts`;
const unchangedFile = `src/${unchangedName}.ts`;
const fileLabel = 'candidate:src/[secret-like name aff526ad166da804]';
const folderLabel = 'candidate:src/[secret-like name 8e93bcd296f957e2]/';
const first = 'export const value = 1;\n';
const fixed = 'export const value = 2;\n';

async function pair(added: 'file' | 'folder' | 'none') {
  const objects = memoryObjects();
  const baseFiles = { 'src/a.ts': 'export const value = 0;\n', [unchangedFile]: 'held\n' };
  const head1Files = { ...baseFiles, 'src/a.ts': first };
  const extra: Record<string, string> =
    added === 'file'
      ? { [hiddenFile]: 'export const hidden = 1;\n' }
      : added === 'folder'
        ? { [hiddenFolderFile]: 'export const hidden = 1;\n' }
        : {};
  const imported =
    added === 'none'
      ? fixed
      : `void import('./sk-' + 'abcdefghijklmnop${added === 'folder' ? '/x' : ''}.js');\n${fixed}`;
  const head2Files = { ...head1Files, 'src/a.ts': imported, ...extra };
  const base = objects.commit(baseFiles);
  const head1 = objects.commit(head1Files);
  const head2 = objects.commit(head2Files);
  return {
    first: await buildView({ objects, base, candidate: head1, security }),
    second: await buildView({ objects, base, candidate: head2, security }),
  };
}

function secondPlan(view: ReviewView, delta: readonly string[]) {
  return planRound({
    newest: {
      round: 1,
      digest: 'd'.repeat(64),
      validity: { status: 'stale', delta: { paths: delta } },
    },
    view,
    rounds: 2,
    shortCheck: true,
  });
}

function bind(view: ReviewView, plan: ReturnType<typeof secondPlan>) {
  if (plan.status !== 'review') throw new Error('expected a review round');
  return bindRequest(view, {
    operation: 'review',
    prompt: scopedPrompt('Review the change.', scopeBlock('review', plan, 2)),
    required: plan.scope,
  });
}

for (const [name, addedPath, label] of [
  ['file', hiddenFile, fileLabel],
  ['folder', hiddenFolderFile, folderLabel],
] as const) {
  test(`round two refuses a hidden new ${name} beside a visible fix`, async () => {
    const views = await pair(name);
    assert.ok(
      bind(
        views.first,
        planRound({ newest: null, view: views.first, rounds: 2, shortCheck: true }),
      ),
    );
    assert.ok(views.second.files.candidate.some((file) => file.path === 'src/a.ts'));
    assert.ok(
      views.second.omissions.some((entry) => entry.item === label && entry.reason === 'redacted'),
    );
    const authorized = planRound({
      newest: null,
      view: views.second,
      rounds: 2,
      shortCheck: false,
      authorized: true,
      budget: {
        units: 3,
        history: ['first', 'second'],
        links: [],
        delta: [label.slice('candidate:'.length)],
      },
    });
    if (authorized.status !== 'review') throw new Error('expected the authorized delta');
    assert.deepEqual(authorized.scope, [label]);
    assert.throws(
      () => bind(views.second, authorized),
      (error: unknown) => error instanceof RouterRefusal && error.code === 'view_incomplete',
    );
    const plan = secondPlan(views.second, ['src/a.ts', addedPath]);
    if (plan.status !== 'review') throw new Error('expected a review round');
    assert.equal(plan.round, 2);
    assert.equal(plan.shortCheck, false);
    assert.throws(
      () => bind(views.second, plan),
      (error: unknown) => {
        if (!(error instanceof RouterRefusal) || error.code !== 'view_incomplete') return false;
        const binding = error.binding as ViewBinding;
        assert.ok(
          binding.omissions.some(
            (entry) =>
              entry.item === label && entry.reason === 'redacted' && entry.requiredForOperation,
          ),
        );
        return true;
      },
    );
  });
}

test('round two keeps a short check when only the visible fix changes', async () => {
  const views = await pair('none');
  const plan = secondPlan(views.second, ['src/a.ts']);
  assert.deepEqual(plan, {
    status: 'review',
    round: 2,
    scope: ['base:src/a.ts', 'candidate:src/a.ts'],
    delta: ['src/a.ts'],
    shortCheck: true,
  });
  const bound = bind(views.second, plan);
  assert.ok(
    bound.binding.omissions.some(
      (entry) => entry.reason === 'redacted' && !entry.requiredForOperation,
    ),
  );
});
