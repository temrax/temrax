// The two read confinements of the Codex CLI as arguments, and the version a remembered
// qualification is bound to. Pure: no process, no file but the two sources read for their digest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AUDIT_VERSION } from '../src/launchers/script-audit.ts';
import {
  builderDigestOf,
  codexArgs,
  codexBuilderDigest,
  codexConfig,
  codexNonStrictConfig,
} from '../src/providers/codex-cli.ts';

const values = (args: readonly string[]) => args.filter((_, index) => args[index - 1] === '-c');
const permissions = (args: readonly string[]) =>
  values(args).find((value) => value.startsWith('permissions.'));

test('non-strict: the whole file system readable, the named credentials denied, no network, the same client switches', () => {
  const args = codexNonStrictConfig(['C:\\example\\keys.env', '/srv/example/auth.json']);
  assert.equal(
    permissions(args),
    'permissions.temrax_read_only={network={enabled=false},filesystem={":root"="read",' +
      '"C:\\\\example\\\\keys.env"="deny","/srv/example/auth.json"="deny"}}',
  );
  assert.ok(values(args).includes('default_permissions="temrax_read_only"'));
  const strict = codexConfig({ deny: ['/srv/denied'], denyNames: ['.git'] });
  // Everything but the profile is the same as under strict: login, backend, features, hidden profile.
  assert.deepEqual(
    values(args).filter((value) => !/^(?:permissions\.|default_permissions=)/u.test(value)),
    values(strict).filter((value) => !/^(?:permissions\.|default_permissions=)/u.test(value)),
  );
  assert.ok(values(strict).some((value) => value.includes('windows_sandbox_service=false')));
});

test('strict keeps its allow-list: no :root grant, the checkout and :minimal only', () => {
  const profile = permissions(codexConfig({ deny: [], denyNames: ['.git'] }))!;
  assert.ok(!profile.includes(':root'));
  assert.match(profile, /":minimal"="read"/u);
  assert.match(profile, /":workspace_roots"=\{"\."="read"/u);
});

test('the arguments of a call take the confinement they are given, nothing else of it', () => {
  const strict = codexArgs(
    '/work',
    'example-model',
    'high',
    codexConfig({ deny: [], denyNames: [] }),
  );
  const loose = codexArgs('/work', 'example-model', 'high', codexNonStrictConfig([]));
  assert.notDeepEqual(strict, loose);
  assert.equal(strict.length, loose.length);
  assert.ok(loose.includes('approval_policy="never"') && loose.includes('--strict-config'));
});

test('the builder digest changes with every argument of the strict confinement and with the audit version', () => {
  const args = codexArgs(
    '<checkout>',
    '<model>',
    '<effort>',
    codexConfig({ deny: ['<deny>'], denyNames: ['<name>'] }),
  );
  assert.equal(codexBuilderDigest(), builderDigestOf(args, AUDIT_VERSION));
  const digests = new Set([
    builderDigestOf(args, AUDIT_VERSION),
    builderDigestOf(args, AUDIT_VERSION + 1),
    ...args.map((_, index) =>
      builderDigestOf(
        args.map((value, at) => (at === index ? `${value}x` : value)),
        AUDIT_VERSION,
      ),
    ),
  ]);
  assert.equal(digests.size, args.length + 2);
});
test('the audit version is raised with every change of the audit: both sources are pinned here', () => {
  const digest = (file: string) =>
    createHash('sha256')
      .update(readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n'))
      .digest('hex');
  // A change of either file changes what a remembered qualification proved: raise AUDIT_VERSION in
  // script-audit.ts, then set both digests and the version here.
  assert.deepEqual(
    {
      version: AUDIT_VERSION,
      audit: digest('../src/launchers/script-audit.ts'),
      evidence: digest('../src/launchers/evidence.ts'),
    },
    {
      version: 4,
      audit: '46a71ad500d4a47965839ebb6d8b2177d47b8bb14ccec6d2fdf87b9e02e97f93',
      evidence: 'c7ca82ff940094c441ad0e43e8a2baafc3e6d379a58896d5b8706a2dd59702b5',
    },
  );
});

test('Minor 6: codexArgs places --json after --image pairs so - stays the stdin prompt', () => {
  const args = codexArgs(
    '/work',
    'example-model',
    'high',
    codexConfig({ deny: [], denyNames: [] }),
    ['/work/image-1.png', '/work/image-2.jpg'],
  );
  const lastImage = args.lastIndexOf('--image');
  const jsonIndex = args.indexOf('--json');
  assert.ok(lastImage > 0, JSON.stringify(args));
  assert.ok(jsonIndex > lastImage + 1, JSON.stringify(args));
  assert.equal(args[jsonIndex + 1], '-');
  assert.equal(args.at(-1), '-');
});
