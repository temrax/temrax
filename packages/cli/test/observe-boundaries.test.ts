import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileDestination, streamLayout } from '@temrax/observer';
import { intervention } from '../../observer/test/support/world.ts';
import { run } from '../src/cli.ts';
import { insideCheckout } from '../src/observe-root.ts';
import { INBOX_NAME, STREAM } from './support/claim-7.ts';
import { git, MAIN, observed, verificationFact } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

function seed(root: string, event: unknown) {
  const folder = join(root, ...STREAM, 'inbox');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, INBOX_NAME(1));
  writeFileSync(file, JSON.stringify(event) + '\n');
  return file;
}

const lines = async (root: string) =>
  Array.fromAsync(
    fileDestination(streamLayout(root, { namespace: 'observation' }, 'operational')).lines(),
  );

test('checkout roots include linked worktrees, unrelated checkouts and Git metadata', (t) => {
  const world = makeWorld(t);
  const { repository, worktree, store } = observed(world, { schemaVersion: 2 });
  for (const root of [repository, worktree, world.repository]) {
    const child = join(root, 'folder');
    mkdirSync(child);
    assert.equal(insideCheckout(root), true);
    assert.equal(insideCheckout(child), true);
  }
  assert.equal(insideCheckout(join(repository, '.git')), true);
  assert.equal(insideCheckout(store), false);
  assert.equal(insideCheckout(world.root), false);
});

test('a checkout cannot supply a verification fact', async (t) => {
  const w = makeWorld(t);
  const { repository, store } = observed(w, { schemaVersion: 2 });
  const base = ['--repository', repository, '--main', MAIN];
  const event = verificationFact();
  const file = seed(repository, event);
  const before = w.listing(repository);
  const refs = () => git(repository, null, 'for-each-ref', 'refs/temrax/');
  const initial = refs();
  for (const root of [[], ['--root', repository], ['--root', join(repository, '.temrax')]]) {
    assert.equal(await run(['observe', ...base, ...root], w.host), 3);
    assert.equal(JSON.parse(w.lines.at(-1)!).refusal, 'root_inside_checkout');
    assert.deepEqual(w.listing(repository), before);
    assert.equal(refs(), initial);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), event);
  }
  seed(store, event);
  assert.equal(await run(['observe', ...base, '--root', store], w.host), 0);
  assert.ok((await lines(store)).some((line) => JSON.parse(line).event.eventId === event.eventId));
  assert.deepEqual(w.listing(repository), before);
  assert.equal(refs(), initial);
});

const privateSettings = { freeText: false, paths: 'pseudonymize' };
const shortened = { freeText: true, paths: 'shorten' };
const masked = { freeText: true, paths: 'pseudonymize' };
const config = (observation: object) => ({ schemaVersion: 2, observation });
for (const [settings, local, expected] of [
  [privateSettings, shortened, 'absent'],
  [shortened, privateSettings, 'short'],
  [masked, shortened, 'masked'],
] as const) {
  test('collection takes the selected commit policy: ' + expected, async (t) => {
    const w = makeWorld(t);
    const { repository } = observed(w, config(settings));
    git(repository, null, 'switch', '-qc', 'candidate');
    writeFileSync(join(repository, 'temrax.config.json'), JSON.stringify(config(local)));
    git(repository, '2030-01-06T00:00:00Z', 'commit', '-qam', 'Change local settings');
    const marker = 'verification note';
    const event = intervention({ note: marker + ' /example/plan.txt' });
    const collect = async (name: string, explicit?: object) => {
      const root = join(w.root, name);
      seed(root, event);
      const args = ['observe', '--repository', repository, '--main', MAIN, '--root', root];
      if (explicit) {
        writeFileSync(join(root, 'temrax.config.json'), JSON.stringify(config(explicit)));
        args.push('--config-dir', root);
      }
      assert.equal(await run(args, w.host), 0, w.lines.at(-1));
      const journal = await lines(root);
      const entry = journal.find((line) => JSON.parse(line).event.eventId === event.eventId);
      assert.ok(entry);
      return {
        entry: JSON.stringify(JSON.parse(entry).event),
        note: JSON.parse(entry).event.payload.note,
      };
    };
    const current = await collect('from-main');
    if (expected === 'masked') assert.match(current.note, /^verification note path-[0-9a-f]{12}$/u);
    else
      assert.equal(
        current.note,
        expected === 'absent' ? undefined : 'verification note …/plan.txt',
      );
    assert.equal(current.entry, (await collect('equivalent', settings)).entry);
    assert.equal(
      (await collect('override', local)).note,
      local.freeText ? 'verification note …/plan.txt' : undefined,
    );
  });
}

test('an absent configuration on main cannot enable a working-tree note', async (t) => {
  const w = makeWorld(t);
  const { repository, store } = observed(w, config(shortened));
  git(repository, null, 'rm', '-q', 'temrax.config.json');
  git(repository, '2030-01-06T00:00:00Z', 'commit', '-qm', 'Remove configuration');
  writeFileSync(join(repository, 'temrax.config.json'), JSON.stringify(config(shortened)));
  const file = seed(store, intervention({ note: 'uncommitted note' }));
  const before = w.listing(store);
  assert.equal(
    await run(['observe', '--repository', repository, '--main', MAIN, '--root', store], w.host),
    3,
  );
  assert.equal(JSON.parse(w.lines.at(-1)!).refusal, 'config_refused');
  assert.deepEqual(w.listing(store), before);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).payload.note, 'uncommitted note');
});

test('emit uses the default main ref and never writes below a checkout', async (t) => {
  const w = makeWorld(t);
  const { repository, store } = observed(w, config({ namespace: 'main-watch' }));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', MAIN);
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify(config({ namespace: 'local-watch' })),
  );
  const emit = (root: string) =>
    run(
      [
        'observe',
        'emit',
        '--repository',
        repository,
        '--root',
        root,
        '--kind',
        'intervention',
        '--class',
        'correction',
        '--count',
        '2',
        '--delivery',
        'TOY.1',
      ],
      w.host,
    );
  const inbox = (root: string) => join(root, '.temrax', 'main-watch', 'operational', 'inbox');
  mkdirSync(inbox(repository), { recursive: true });
  const before = w.listing(repository);
  assert.equal(await emit(repository), 0);
  assert.equal(w.output.stderr, 'observe emit: root_inside_checkout\n');
  assert.deepEqual(w.listing(repository), before);
  assert.equal(await emit(store), 0);
  assert.equal(existsSync(join(store, '.temrax', 'local-watch')), false);
  const files = readdirSync(inbox(store));
  assert.equal(files.length, 1);
  const event = JSON.parse(readFileSync(join(inbox(store), files[0]!), 'utf8'));
  assert.equal(event.kind, 'intervention');
  assert.deepEqual(event.payload, { class: 'correction', count: 2 });
  assert.deepEqual(event.context, { delivery: 'TOY.1' });
});
