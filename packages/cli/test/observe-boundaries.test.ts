import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileDestination, streamLayout } from '@temrax/observer';
import { intervention } from '../../observer/test/support/world.ts';
import { run } from '../src/cli.ts';
import { rememberDefaultBranch } from '../src/observe-root.ts';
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
  const unrelated = join(w.repository, 'store');
  mkdirSync(unrelated);
  // Without a root the data stands outside the checkout, so nothing in it can supply the fact.
  assert.equal(await run(['observe', ...base], w.host), 0);
  assert.deepEqual(w.listing(repository), before);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), event);
  const [own] = readdirSync(join(w.home, '.temrax', 'state', 'observation'));
  const journal = await lines(join(w.home, '.temrax', 'state', 'observation', own!));
  assert.ok(!journal.some((line) => JSON.parse(line).event.eventId === event.eventId));
  for (const root of [
    ['--root', repository],
    ['--root', join(repository, '.temrax')],
    ['--root', unrelated],
  ]) {
    assert.equal(await run(['observe', ...base, ...root], w.host), 3);
    assert.equal(JSON.parse(w.lines.at(-1)!).refusal, 'root_inside_checkout');
    assert.deepEqual(w.listing(repository), before);
    assert.equal(refs(), initial);
    assert.deepEqual(readdirSync(unrelated), []);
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
  assert.equal(
    await run(
      [
        'observe',
        'emit',
        '--repository',
        repository,
        '--main',
        MAIN,
        '--root',
        store,
        '--kind',
        'intervention',
        '--class',
        'correction',
        '--count',
        '1',
        '--delivery',
        'TOY.1',
      ],
      w.host,
    ),
    0,
  );
  assert.equal(w.output.stderr, 'observe emit: config_refused\n');
  assert.deepEqual(w.listing(store), before);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).payload.note, 'uncommitted note');
});

test('observe resolves origin/HEAD, prefers origin/main when both exist unless a default branch was remembered', async (t) => {
  const w = makeWorld(t);
  const { repository, store } = observed(w, config({ namespace: 'main-watch' }));
  const branch = 'refs/remotes/origin/release/2.x';
  const emit = async (...more: string[]) => {
    const kind = ['--kind', 'intervention', '--class', 'correction', '--count', '1'];
    const target = ['--repository', repository, '--root', store, ...more];
    const exit = await run(['observe', 'emit', ...target, ...kind], w.host);
    return [exit, w.output.stderr.split('\n').at(-2) ?? ''] as const;
  };
  const inbox = join(store, '.temrax', 'main-watch', 'operational', 'inbox');
  const events = () => (existsSync(inbox) ? readdirSync(inbox).length : 0);
  // Without `origin/HEAD` the ref is `origin/main`, which this repository does not have.
  const before = await emit();
  assert.equal(events(), 0, before.join(' '));
  git(repository, null, 'update-ref', branch, MAIN);
  git(repository, null, 'symbolic-ref', 'refs/remotes/origin/HEAD', branch);
  assert.equal((await emit())[0], 0);
  assert.equal(events(), 1);
  // A record that leads out of `origin` is not taken, and a named ref still wins.
  git(repository, null, 'symbolic-ref', 'refs/remotes/origin/HEAD', MAIN);
  await emit();
  assert.equal(events(), 1);
  assert.equal((await emit('--main', branch))[0], 0);
  assert.equal(events(), 2);

  // When both `origin/main` and a stale `origin/HEAD` (e.g. `origin/master`) exist,
  // standalone `observe` prefers `origin/main` and reports the choice on stderr.
  const master = 'refs/remotes/origin/master';
  git(repository, null, 'update-ref', master, MAIN);
  git(repository, null, 'symbolic-ref', 'refs/remotes/origin/HEAD', master);
  const mainCommit = git(repository, null, 'rev-parse', MAIN);
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify(config({ namespace: 'main-preferred' })),
  );
  git(repository, '2030-01-07T00:00:00Z', 'commit', '-qam', 'Rename default to main');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repository, null, 'checkout', '--quiet', mainCommit);
  const obsRoot = join(w.root, 'main-preferred-store');
  mkdirSync(obsRoot);
  assert.equal(await run(['observe', '--repository', repository, '--root', obsRoot], w.host), 0);
  assert.equal(existsSync(join(obsRoot, '.temrax', 'main-preferred')), true);
  assert.match(
    w.output.stderr,
    /^Using refs\/remotes\/origin\/main instead of origin\/HEAD \(refs\/remotes\/origin\/master\)\. Pass --main refs\/remotes\/origin\/master if another branch is the default\.$/mu,
  );
  assert.doesNotMatch(w.output.stderr, /remembers GitHub's default branch/u);

  // Git-flow: once `deliver` remembers GitHub's default branch (`develop`), standalone `observe`
  // (and `ui` via `observeBase`) uses `origin/develop` even when `origin/main` also exists.
  const devBranch = 'refs/remotes/origin/develop';
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify(config({ namespace: 'develop-remembered' })),
  );
  git(repository, '2030-01-08T00:00:00Z', 'commit', '-qam', 'Develop config');
  git(repository, null, 'update-ref', devBranch, 'HEAD');
  git(repository, null, 'checkout', '--quiet', mainCommit);
  rememberDefaultBranch(w.host, repository, devBranch);
  const rememberedStore = join(w.root, 'develop-remembered-store');
  mkdirSync(rememberedStore);
  assert.equal(
    await run(['observe', '--repository', repository, '--root', rememberedStore], w.host),
    0,
  );
  assert.equal(existsSync(join(rememberedStore, '.temrax', 'develop-remembered')), true);
});

test('emit uses the default main ref and never writes below a checkout', async (t) => {
  const w = makeWorld(t);
  const { repository, store } = observed(w, config({ namespace: 'main-watch' }));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', MAIN);
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify(config({ namespace: 'local-watch' })),
  );
  git(repository, '2030-01-06T00:00:00Z', 'commit', '-qam', 'Change local namespace');
  assert.notEqual(
    git(repository, null, 'rev-parse', 'HEAD'),
    git(repository, null, 'rev-parse', 'refs/remotes/origin/main'),
  );
  const emit = (root?: string) =>
    run(
      [
        'observe',
        'emit',
        '--repository',
        repository,
        ...(root ? ['--root', root] : []),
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
  assert.equal(await emit(), 0);
  assert.equal(w.output.stderr, 'observe emit: root_inside_checkout\n'.repeat(2));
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

for (const issue of ['missing-ref', 'invalid-config'] as const) {
  test('observation never falls back to working files: ' + issue, async (t) => {
    const w = makeWorld(t);
    const { repository, store } = observed(w, config({ namespace: 'checkout-watch' }));
    const main = issue === 'missing-ref' ? 'refs/heads/missing' : MAIN;
    const file = join(repository, 'temrax.config.json');
    if (issue === 'invalid-config') {
      writeFileSync(file, '{');
      git(repository, '2030-01-06T00:00:00Z', 'commit', '-qam', 'Broken settings');
      writeFileSync(file, JSON.stringify(config({ namespace: 'checkout-watch' })));
    }
    const args = ['--repository', repository, '--main', main, '--root', store];
    const refusal = issue === 'missing-ref' ? 'repository_unreadable' : 'config_refused';
    assert.equal(await run(['observe', ...args], w.host), 3);
    assert.equal(JSON.parse(w.lines.at(-1)!).refusal, refusal);
    assert.equal(
      await run(
        [
          'observe',
          'emit',
          ...args,
          '--kind',
          'intervention',
          '--class',
          'correction',
          '--count',
          '1',
          '--delivery',
          'TOY.1',
        ],
        w.host,
      ),
      0,
    );
    assert.equal(w.output.stderr, 'observe emit: ' + refusal + '\n');
    assert.deepEqual(readdirSync(store), []);
  });
}

test('an explicit installation names its own observation namespace', async (t) => {
  const w = makeWorld(t);
  const { repository, store } = observed(w, config({ namespace: 'main-watch' }));
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify(config({ namespace: 'checkout-watch' })),
  );
  writeFileSync(
    join(store, 'temrax.config.json'),
    JSON.stringify(config({ namespace: 'other-watch' })),
  );
  assert.equal(
    await run(
      [
        'observe',
        '--repository',
        repository,
        '--main',
        MAIN,
        '--config-dir',
        store,
        '--root',
        store,
      ],
      w.host,
    ),
    0,
  );
  assert.deepEqual(readdirSync(join(store, '.temrax')), ['other-watch']);
});

test('V1.38: observe --main and observer ref validation accept 234- and 255-character remote branch names and refuse 256', async (t) => {
  const { refName } = await import('../../observer/src/local-git.ts');
  const w = makeWorld(t);
  const { repository, store } = observed(w, config({}));
  for (const length of [234, 240, 255]) {
    // Use two components (`topic/` + `b`...) so Git's loose `.lock` stays within ext4 NAME_MAX (255).
    const ref = `refs/remotes/origin/topic/${'b'.repeat(length - 6)}`;
    assert.equal(refName.test(ref), true, `refName length=${length}`);
    if (process.platform !== 'win32') {
      git(repository, null, 'update-ref', ref, 'HEAD');
      assert.equal(
        await run(['observe', '--repository', repository, '--main', ref, '--root', store], w.host),
        0,
        `length=${length}`,
      );
    } else {
      // Windows NTFS MAX_PATH (260) prevents creating a 234+ char loose ref file under %TEMP%,
      // so verify observe and observer both accept the ref past option/ref validation (exit 3
      // repository_unreadable, never exit 2 invalid_option).
      const exit = await run(
        ['observe', '--repository', repository, '--main', ref, '--root', store],
        w.host,
      );
      assert.equal(exit, 3, `length=${length}`);
      assert.equal(
        JSON.parse(w.lines.at(-1)!).refusal,
        'repository_unreadable',
        `length=${length}`,
      );
    }
  }
  const tooLong = `refs/remotes/origin/topic/${'b'.repeat(250)}`;
  assert.equal(refName.test(tooLong), false);
  assert.equal(
    await run(['observe', '--repository', repository, '--main', tooLong, '--root', store], w.host),
    3,
  );
  assert.equal(JSON.parse(w.lines.at(-1)!).refusal, 'invalid_option');
});
