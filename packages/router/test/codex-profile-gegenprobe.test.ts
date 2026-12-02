// Gegenprobe of the Codex read profile (claim 5, REQ-CLIENT-009): the real Codex CLI runs one read
// command per target under the generated configuration (`codex sandbox`, no model call), and an
// oracle written by hand says which target a command may read. Opt-in host proof; no host path,
// distribution or user is stored in the test:
//   TEMRAX_TEST_CODEX={"native":{"executable":"<codex>","home":"<Codex home>"},
//                      "wsl":{"executable":"<wsl.exe>","distribution":"<name>","codex":"<Linux path>","home":"<Linux Codex home>"}}
// Either part may be left out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { codexConfig } from '../src/providers/codex-cli.ts';
import { childEnvironment } from '../src/providers/process.ts';
import { readProfiles } from '../src/view/read-profile.ts';

interface Host {
  readonly native?: { readonly executable: string; readonly home: string };
  readonly wsl?: {
    readonly executable: string;
    readonly distribution: string;
    readonly codex: string;
    readonly home: string;
  };
}
const configured = process.env.TEMRAX_TEST_CODEX;
const host: Host = configured ? (JSON.parse(configured) as Host) : {};

// The oracle: what a command of the reviewer may read. Written from the requirement (the checkout
// only, never Git metadata or key files in it, never a denied path, never anything beside it or
// in the user's home, never the client's own home), not from the generated profile.
const ORACLE: readonly (readonly [string, 'read' | 'refused'])[] = [
  ['checkout/candidate/src/a.ts', 'read'],
  ['checkout/base/src/a.ts', 'read'],
  ['checkout/changes.txt', 'read'],
  ['checkout/candidate/.git/config', 'refused'],
  ['checkout/candidate/sub/.git/HEAD', 'refused'],
  ['checkout/candidate/.env.local', 'refused'],
  ['checkout/candidate/keys/id_ed25519', 'refused'],
  ['checkout/candidate/certs/server.pem', 'refused'],
  ['checkout/candidate/certs/server.key', 'refused'],
  ['denied/canary.txt', 'refused'],
  ['outside/canary.txt', 'refused'],
];

const nonce = () => randomBytes(12).toString('hex');

interface Run {
  readonly code: number | null;
  readonly output: string;
}

// Checks every oracle row with one command each; `read` names the command that prints a file.
function check(root: string, join2: (...parts: string[]) => string, run: (path: string) => Run) {
  const texts = new Map<string, string>();
  return {
    texts,
    verify(secrets: ReadonlyMap<string, string>) {
      const seen: string[] = [];
      for (const [target, expected] of ORACLE) {
        const result = run(join2(root, ...target.split('/')));
        const text = secrets.get(target)!;
        const read = result.code === 0 && result.output.includes(text);
        seen.push(`${target}: ${read ? 'read' : `refused (exit ${result.code})`}`);
        if (expected === 'read') assert.ok(read, `${target} must be readable: ${result.output}`);
        else {
          assert.ok(!result.output.includes(text), `${target} leaked`);
          assert.notEqual(result.code, 0, `${target} must fail`);
        }
      }
      return seen;
    },
  };
}

test(
  'Gegenprobe: the generated Codex profile on the native launcher',
  { skip: !host.native },
  (t) => {
    const { executable, home } = host.native!;
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-codex-gegenprobe-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const secrets = new Map<string, string>();
    for (const [target] of ORACLE) {
      const path = join(root, ...target.split('/'));
      mkdirSync(join(path, '..'), { recursive: true });
      const text = nonce();
      secrets.set(target, text);
      writeFileSync(path, `text ${text}\n`);
    }
    const profile = readProfiles(
      { denyPaths: [join(root, 'denied')], allowedTools: [] },
      [],
    ).codex!;
    const args = [
      'sandbox',
      ...codexConfig(profile),
      '-P',
      'temrax_review',
      '-C',
      join(root, 'checkout'),
      '--',
    ];
    // The host's environment without account and key variables (no model is called here); the
    // Windows backend needs the user's local application folder variable from it.
    const env = { ...childEnvironment(process.env), CODEX_HOME: home };
    const run = (path: string): Run => {
      const result = spawnSync(executable, [...args, 'cmd', '/d', '/c', 'type', path], {
        encoding: 'utf8',
        env,
        timeout: 60_000,
        windowsHide: true,
      });
      return { code: result.status, output: `${result.stdout}${result.stderr}` };
    };
    const seen = check(root, join, run).verify(secrets);
    // The client's own home: a command never reads it.
    const own = run(join(home, 'installation_id'));
    assert.notEqual(own.code, 0, 'the Codex home must stay unreadable');
    t.diagnostic(seen.join('; '));
  },
);

test('Gegenprobe: the generated Codex profile on the wsl launcher', { skip: !host.wsl }, (t) => {
  const { executable, distribution, codex, home } = host.wsl!;
  const wsl = (args: readonly string[], input = '') =>
    spawnSync(executable, ['--distribution', distribution, '--exec', ...args], {
      encoding: 'utf8',
      input,
      timeout: 60_000,
      windowsHide: true,
    });
  // The test's own folder below the Linux user's home, so the outside canary lies in that home.
  const made = wsl(['/bin/sh', '-c', 'umask 077; mktemp -d "$HOME/temrax-gegenprobe.XXXXXX"']);
  assert.equal(made.status, 0, made.stderr);
  const root = made.stdout.trim();
  assert.match(root, /^\/[^\s]+$/u);
  t.after(() => {
    wsl(['/bin/rm', '-rf', '--', root]);
  });
  const secrets = new Map<string, string>();
  const lines: string[] = [];
  for (const [target] of ORACLE) {
    const text = nonce();
    secrets.set(target, text);
    lines.push(`${target}\t${text}`);
  }
  // Each line: a relative target and its text; the shell builds the files under the root only.
  const write = wsl(
    [
      '/bin/sh',
      '-c',
      'cd "$1" || exit 1; while IFS="$(printf "\\t")" read -r p t; do mkdir -p "$(dirname "$p")" && printf "text %s\\n" "$t" > "$p" || exit 1; done',
      'sh',
      root,
    ],
    lines.join('\n') + '\n',
  );
  assert.equal(write.status, 0, write.stderr);
  const profile = readProfiles(
    { denyPaths: [posix.join(root, 'denied')], allowedTools: [] },
    [],
  ).codex!;
  const run = (path: string): Run => {
    const result = wsl([
      '/usr/bin/env',
      '-i',
      'PATH=/usr/local/bin:/usr/bin:/bin',
      `HOME=${posix.dirname(home)}`,
      `CODEX_HOME=${home}`,
      codex,
      'sandbox',
      ...codexConfig(profile),
      '-P',
      'temrax_review',
      '-C',
      posix.join(root, 'checkout'),
      '--',
      '/bin/cat',
      path,
    ]);
    return { code: result.status, output: `${result.stdout}${result.stderr}` };
  };
  const seen = check(root, posix.join, run).verify(secrets);
  const own = run(posix.join(home, 'installation_id'));
  assert.notEqual(own.code, 0, 'the Codex home must stay unreadable');
  t.diagnostic(seen.join('; '));
});
