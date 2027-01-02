import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { makeRepository } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const config = 'temrax.config.json';
const nodeProject = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
  'cart.test.cjs': "require('node:test')('fee', () => {});\n",
};

for (const command of [['init'], ['verify', 'check']]) {
  for (const syscall of ['open', 'read'])
    test(
      command.join(' ') +
        ' names only the held settings file and works again when released: ' +
        syscall,
      async (t) => {
        const { host, root, lines } = makeHost(t);
        const repository = makeRepository(root, nodeProject);
        const args = ['--repository', repository];
        assert.equal(await run(['init', ...args], host), EXIT.passed, lines.at(-1));
        const file = join(repository, config);
        const saved = readFileSync(file);
        const read = fs.readFileSync;
        const held = t.mock.method(
          fs,
          'readFileSync',
          new Proxy(read, {
            apply(fn, self, argv) {
              if (argv[0] === file)
                throw Object.assign(new Error('private'), {
                  code: 'EBUSY',
                  syscall,
                  ...(syscall === 'open' ? { path: file } : {}),
                });
              return Reflect.apply(fn, self, argv);
            },
          }),
        );
        syncBuiltinESMExports();
        try {
          assert.equal(await run([...command, ...args], host), EXIT.refused, lines.at(-1));
          const answer = JSON.parse(lines.at(-1)!);
          assert.equal(answer.refusal, 'configuration_refused');
          assert.match(answer.message, /another program.*temrax\.config\.json.*close.*try again/iu);
          assert.ok(answer.message.includes(command.join(' ') + '" and the same options'));
          assert.ok(!lines.at(-1)!.includes('private'));
          assert.ok(!answer.message.includes(root));
        } finally {
          held.mock.restore();
          syncBuiltinESMExports();
        }
        assert.deepEqual(readFileSync(file), saved);
        assert.equal(await run([...command, ...args], host), EXIT.passed, lines.at(-1));
        assert.doesNotMatch(lines.at(-1)!, /another program/iu);
      },
    );
}

for (const mapped of [false, true]) {
  test(
    'an unreadable HEAD needs Git’s ownership diagnosis before setup or checks (' +
      (mapped ? 'mapped' : 'foreign') +
      ')',
    async (t) => {
      const { host, root, lines } = makeHost(t);
      const repository = join(root, 'shop');
      mkdirSync(repository);
      git(repository, ['init', '--quiet', '-b', 'main']);
      git(repository, ['remote', 'add', 'origin', 'https://example.invalid/shop.git']);
      fs.writeFileSync(join(repository, 'package.json'), nodeProject['package.json']);
      // An unborn HEAD gives discovery the same absent revision. Only the isolated Git
      // diagnosis distinguishes an ownership refusal from a usable new project.
      const spawn = childProcess.spawnSync;
      const diagnosis = t.mock.method(
        childProcess,
        'spawnSync',
        new Proxy(spawn, {
          apply(fn, self, argv) {
            if (argv[1]?.includes('--git-dir'))
              return {
                status: 128,
                stderr:
                  "fatal: detected dubious ownership in repository at 'private'\n" +
                  (mapped ? "'private' may refer to a non-local directory\n" : ''),
              };
            return Reflect.apply(fn, self, argv);
          },
        }),
      );
      syncBuiltinESMExports();
      const args = ['--repository', repository];
      try {
        for (const command of [['verify', 'check'], ['init']]) {
          assert.equal(await run([...command, ...args], host), EXIT.refused, lines.at(-1));
          const answer = JSON.parse(lines.at(-1)!);
          assert.equal(answer.refusal, 'checkout_refused');
          assert.match(
            answer.message,
            mapped ? /network drive.*local disk/u : /confirm that your account owns/u,
          );
          assert.match(answer.message, /safe\.directory/u);
          assert.doesNotMatch(answer.message, /private|no conventional test file/u);
          assert.ok(!existsSync(join(repository, config)));
        }
      } finally {
        diagnosis.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(await run(['init', ...args], host), EXIT.passed, lines.at(-1));
      assert.doesNotMatch(lines.at(-1)!, /safe\.directory/u);
    },
  );
}
