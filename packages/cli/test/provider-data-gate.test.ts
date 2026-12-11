// The interim between the project's data release and the gate, until M1.S1d: a job's view is built
// under the release of its provider, the gate's view of a record's pair under the global rules. A
// verdict from a provider whose release narrows the view (an exclusion of its own) therefore reads
// as `view_changed` at the gate's comparison: stale, never wrongly current. Its twin, a release with
// both sides and no exclusion of its own, builds the same view, and the verdict stays effective.
// This test starts the supervised Git job, so it runs in CI and not on a host that forbids helper
// starts. Repository, release and record are invented.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { releasedPaths, verdictValidity } from '@temrax/review';
import { routerLimits } from '@temrax/router';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import type { ProviderRelease } from '@temrax/schema/config';
import { baseConfiguration, type BaseConfiguration } from '@temrax/verify';
import { pairViews } from '../src/gate-views.ts';
import { readJobView } from '../src/job-run.ts';
import { placesOf } from '../src/places.ts';
import { projectText, verdict } from '../../gate/test/support/world.ts';
import { git } from './support/queue-run-world.ts';
import { gitPath, makeWorld } from './support/world.ts';

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const released = (fields: Partial<ProviderRelease> = {}): ProviderRelease => ({
  provider: 'openai',
  operations: ['review'],
  sides: ['base', 'candidate'],
  attachments: false,
  ...fields,
});

test("a narrowing release's verdict reads view_changed at the gate's comparison; a full release's stays effective", async (t) => {
  const world = makeWorld(t);
  const repository = join(world.root, 'work');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--initial-branch', 'main']);
  writeFiles(repository, {
    'src/a.ts': 'export const a = 1;\n',
    'docs/a.md': 'A document.\n',
    'temrax.config.json': projectText(),
  });
  git(repository, ['add', '--all']);
  git(repository, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Base']);
  const base = git(repository, ['rev-parse', 'HEAD']);
  writeFiles(repository, {
    'src/a.ts': 'export const a = 2;\n',
    'docs/a.md': 'A changed document.\n',
  });
  git(repository, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--all', '-m', 'Change']);
  const head = git(repository, ['rev-parse', 'HEAD']);
  const records = { repository, git: gitPath() };
  const { config } = await baseConfiguration(records, base);
  const places = placesOf(world.home);

  const validityUnder = async (release: ProviderRelease) => {
    const withRelease = {
      ...config,
      security: { ...config.security, providerData: [release] },
    } as EffectiveConfig;
    // The view the provider's job sent and its verdict is bound to.
    const read = await readJobView(
      world.host,
      places,
      { repository, base, candidate: head, git: gitPath() },
      withRelease,
      Date.now() + routerLimits(withRelease.router).limits.jobTimeoutMs,
      release.provider,
    );
    assert.ok(!('cause' in read), JSON.stringify(read));
    if ('cause' in read) throw new Error('no view');
    const record = verdict({ base, head });
    const bound = parseGovernanceRecord(
      canonicalGovernanceText({
        ...record,
        binding: {
          ...record.binding,
          view: { sha256: read.view.sha256, paths: releasedPaths(read.view) },
        },
      }),
      'verdict',
    );
    // The gate's view of the record's pair, as `temrax gate` builds it.
    const gateView = await pairViews(world.host, places, records, {
      config: withRelease,
    } as BaseConfiguration)({ base, head });
    return verdictValidity(bound, {
      head,
      base,
      view: { sha256: gateView.sha256, paths: [...gateView.paths] },
      baseChanges: [],
      headChanges: [],
    });
  };

  const narrowed = await validityUnder(released({ exclude: ['docs/**'] }));
  assert.equal(narrowed.status, 'stale');
  if (narrowed.status === 'stale')
    assert.deepEqual(
      narrowed.reasons.map((reason) => reason.code),
      ['view_changed'],
    );
  assert.deepEqual(await validityUnder(released()), { status: 'effective' });
});
