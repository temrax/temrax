// Four additional fixed package-manager GitHub CLI locations and their trust boundaries (V1.118).
import assert from 'node:assert/strict';
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, win32 } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { githubProgram, installedProgram, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath, makeWorld } from './support/world.ts';

const LINUXBREW_PREFIX = posix.join('/home', 'linuxbrew', '.linuxbrew');
const LINUXBREW_BIN = `${LINUXBREW_PREFIX}/bin/gh`;
const NIXOS_BIN = '/run/current-system/sw/bin/gh';
const NIX_DEFAULT_BIN = '/nix/var/nix/profiles/default/bin/gh';
const WIN_LEGACY = 'C:\\Program Files\\GitHub CLI\\gh.exe';
const LEGACY_UNIX = ['/usr/bin/gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'] as const;
const MISSING = { code: 'missing_gh' };

/** Re-roots absolute paths inside a private temp dir while exercising real symlinks & junctions. */
function fsFixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-gh-')));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const root = resolve('/');
  const toReal = (virtualPath: string) => join(base, relative(root, virtualPath));
  const toVirtual = (realFile: string) => {
    const rel = relative(base, realFile);
    if (rel.startsWith('..')) return realFile;
    return join(root, rel);
  };
  function place(virtualPath: string, mode = 0o755) {
    mkdirSync(dirname(toReal(virtualPath)), { recursive: true });
    writeFileSync(toReal(virtualPath), 'inert');
    if (process.platform !== 'win32') chmodSync(toReal(virtualPath), mode);
  }
  function link(
    virtualName: string,
    virtualTarget: string,
    type: 'dir' | 'file' | 'junction' = 'junction',
  ) {
    mkdirSync(dirname(toReal(virtualName)), { recursive: true });
    const kind = process.platform === 'win32' ? type : undefined;
    symlinkSync(toReal(virtualTarget), toReal(virtualName), kind);
  }
  const probed: string[] = [];
  function locate(names: readonly string[]) {
    probed.push(...names);
    const found = installedProgram(names.map(toReal));
    return found === undefined ? undefined : toVirtual(found);
  }
  function resolveVirtual(virtualPath: string): string | undefined {
    try {
      return toVirtual(realpathSync(toReal(virtualPath)));
    } catch {
      return undefined;
    }
  }
  const defaultCheckout = join(root, 'project');
  mkdirSync(toReal(defaultCheckout), { recursive: true });
  const find = (
    checkout = defaultCheckout,
    home: () => string | undefined = () => join(root, 'account'),
  ) => githubProgram({ platform: process.platform }, locate, checkout, home, resolveVirtual);
  return { base, root, toReal, place, link, locate, resolveVirtual, probed, find, defaultCheckout };
}

/** In-memory resolver helper for cross-platform matrix and pure path semantics checks. */
function mapResolver(
  installedMap: Readonly<Record<string, string>>,
  realMap: Readonly<Record<string, string | undefined>> = {},
  caseInsensitive = false,
) {
  const key = (file: string) => (caseInsensitive ? file.toLowerCase() : file);
  const installedEntries = new Map(Object.entries(installedMap).map(([k, v]) => [key(k), v]));
  const realEntries = new Map(Object.entries(realMap).map(([k, v]) => [key(k), v]));
  const probed: string[] = [];
  const installed = (names: readonly string[]) => {
    probed.push(...names);
    for (const name of names) {
      const hit = installedEntries.get(key(name));
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
  const resolvePath = (file: string) => {
    const k = key(file);
    return realEntries.has(k) ? realEntries.get(k) : file;
  };
  return { probed, installed, resolvePath };
}

test('G1, G4 & G16: legacy precedence, Snap spelling, platform matrix and complete serialized refusal', async (t) => {
  // Linux: legacy wins over additions with exact probe sequences and zero home() calls.
  {
    let homeCalls = 0;
    const home = () => {
      homeCalls++;
      return '/account';
    };
    const all = {
      '/usr/bin/gh': '/usr/bin/gh',
      '/opt/homebrew/bin/gh': '/opt/homebrew/Cellar/gh/2.0/bin/gh',
      '/usr/local/bin/gh': '/usr/local/Cellar/gh/2.0/bin/gh',
      '/snap/bin/gh': '/usr/bin/snap',
      [LINUXBREW_BIN]: `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`,
      [NIXOS_BIN]: '/nix/store/abc-gh/bin/gh',
      [NIX_DEFAULT_BIN]: '/nix/store/def-gh/bin/gh',
      'C:\\account\\scoop\\apps\\gh\\current\\bin\\gh.exe':
        'C:\\account\\scoop\\apps\\gh\\2.0\\bin\\gh.exe',
    };
    const r1 = mapResolver(all);
    assert.equal(
      githubProgram({ platform: 'linux' }, r1.installed, '/project', home, r1.resolvePath),
      '/usr/bin/gh',
    );
    assert.deepEqual(r1.probed, [...LEGACY_UNIX]);
    assert.equal(homeCalls, 0);

    const { '/usr/bin/gh': _, ...noUsr } = all;
    const r2 = mapResolver(noUsr);
    assert.equal(
      githubProgram({ platform: 'linux' }, r2.installed, '/project', home, r2.resolvePath),
      '/opt/homebrew/Cellar/gh/2.0/bin/gh',
    );
    assert.deepEqual(r2.probed, [...LEGACY_UNIX]);

    const { '/opt/homebrew/bin/gh': _2, ...noOpt } = noUsr;
    const r3 = mapResolver(noOpt);
    assert.equal(
      githubProgram({ platform: 'linux' }, r3.installed, '/project', home, r3.resolvePath),
      '/usr/local/Cellar/gh/2.0/bin/gh',
    );
    assert.deepEqual(r3.probed, [...LEGACY_UNIX]);

    const { '/usr/local/bin/gh': _3, ...snapWins } = noOpt;
    const r4 = mapResolver(snapWins);
    assert.equal(
      githubProgram({ platform: 'linux' }, r4.installed, '/project', home, r4.resolvePath),
      '/snap/bin/gh',
    );
    assert.deepEqual(r4.probed, [...LEGACY_UNIX, '/snap/bin/gh']);
    assert.equal(homeCalls, 0);

    // Removing all legacy installations enables Linuxbrew -> NixOS -> Nix default in order (no Scoop probe, no home call).
    const { '/snap/bin/gh': _4, ...managersOnly } = snapWins;
    const r5 = mapResolver(managersOnly);
    assert.equal(
      githubProgram({ platform: 'linux' }, r5.installed, '/project', home, r5.resolvePath),
      `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`,
    );
    assert.deepEqual(r5.probed, [...LEGACY_UNIX, '/snap/bin/gh', LINUXBREW_BIN]);
    assert.equal(homeCalls, 0);

    const { [LINUXBREW_BIN]: _5, ...nixOnly } = managersOnly;
    const r6 = mapResolver(nixOnly);
    assert.equal(
      githubProgram({ platform: 'linux' }, r6.installed, '/project', home, r6.resolvePath),
      '/nix/store/abc-gh/bin/gh',
    );
    assert.deepEqual(r6.probed, [...LEGACY_UNIX, '/snap/bin/gh', LINUXBREW_BIN, NIXOS_BIN]);

    const { [NIXOS_BIN]: _6, ...defaultOnly } = nixOnly;
    const r7 = mapResolver(defaultOnly);
    assert.equal(
      githubProgram({ platform: 'linux' }, r7.installed, '/project', home, r7.resolvePath),
      '/nix/store/def-gh/bin/gh',
    );
    assert.deepEqual(r7.probed, [
      ...LEGACY_UNIX,
      '/snap/bin/gh',
      LINUXBREW_BIN,
      NIXOS_BIN,
      NIX_DEFAULT_BIN,
    ]);
    assert.equal(homeCalls, 0);
  }

  // Platform boundaries: darwin and freebsd probe only legacy locations and never consult account home.
  for (const platform of ['darwin', 'freebsd'] as const) {
    let homeCalls = 0;
    const r = mapResolver({
      [LINUXBREW_BIN]: `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`,
      [NIXOS_BIN]: '/nix/store/abc-gh/bin/gh',
      [NIX_DEFAULT_BIN]: '/nix/store/def-gh/bin/gh',
      'C:\\account\\scoop\\apps\\gh\\current\\bin\\gh.exe':
        'C:\\account\\scoop\\apps\\gh\\2.0\\bin\\gh.exe',
    });
    assert.throws(
      () =>
        githubProgram(
          { platform },
          r.installed,
          '/project',
          () => {
            homeCalls++;
            return 'C:\\account';
          },
          r.resolvePath,
        ),
      {
        code: 'missing_gh',
        message:
          'Install GitHub CLI and sign in with "gh auth login". Temrax looks for it only at /usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh.',
      },
    );
    assert.equal(homeCalls, 0);
    assert.deepEqual(r.probed, [...LEGACY_UNIX, '/snap/bin/gh']);

    const rLeg = mapResolver({ '/opt/homebrew/bin/gh': '/opt/homebrew/Cellar/gh/2.0/bin/gh' });
    assert.equal(
      githubProgram(
        { platform },
        rLeg.installed,
        '/project',
        () => {
          homeCalls++;
          return 'C:\\account';
        },
        rLeg.resolvePath,
      ),
      '/opt/homebrew/Cellar/gh/2.0/bin/gh',
    );
    assert.deepEqual(rLeg.probed, [...LEGACY_UNIX]);
    assert.equal(homeCalls, 0);
  }

  // Windows: Program Files wins with zero home() calls and no Linux probes; Scoop wins when legacy absent.
  {
    let homeCalls = 0;
    const scoopExe = 'C:\\account\\scoop\\apps\\gh\\current\\bin\\gh.exe';
    const scoopReal = 'C:\\account\\scoop\\apps\\gh\\2.0\\bin\\gh.exe';
    const rWin = mapResolver({
      [WIN_LEGACY]: WIN_LEGACY,
      [LINUXBREW_BIN]: `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`,
      [NIXOS_BIN]: '/nix/store/abc-gh/bin/gh',
      [scoopExe]: scoopReal,
    });
    assert.equal(
      githubProgram(
        { platform: 'win32' },
        rWin.installed,
        'C:\\project',
        () => {
          homeCalls++;
          return 'C:\\account';
        },
        rWin.resolvePath,
      ),
      WIN_LEGACY,
    );
    assert.equal(homeCalls, 0);
    assert.deepEqual(rWin.probed, [WIN_LEGACY]);

    const rScoop = mapResolver({
      [LINUXBREW_BIN]: `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`,
      [scoopExe]: scoopReal,
    });
    assert.equal(
      githubProgram(
        { platform: 'win32' },
        rScoop.installed,
        'C:\\project',
        () => {
          homeCalls++;
          return 'C:\\account';
        },
        rScoop.resolvePath,
      ),
      scoopReal,
    );
    assert.equal(homeCalls, 1);
    assert.deepEqual(rScoop.probed, [WIN_LEGACY, scoopExe]);
  }

  // G16: complete serialized CLI refusal across linux, win32 and darwin with synthetic-account privacy check.
  {
    const origReal = fs.realpathSync;
    const origUserInfo = os.userInfo;
    os.userInfo = (() => ({
      username: 'synthetic',
      uid: -1,
      gid: -1,
      shell: null,
      homedir: 'C:\\private-account-name',
    })) as typeof os.userInfo;
    fs.realpathSync = new Proxy(origReal, {
      apply(fn, self, args) {
        const p = String(args[0] ?? '');
        if (/(?:^|[\\/])gh(?:\.exe)?$/iu.test(p)) {
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return Reflect.apply(fn, self, args);
      },
    });
    syncBuiltinESMExports();
    t.after(() => {
      os.userInfo = origUserInfo;
      fs.realpathSync = origReal;
      syncBuiltinESMExports();
    });

    const cases: readonly (readonly [NodeJS.Platform, string])[] = [
      [
        'linux',
        `/usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh, ${LINUXBREW_BIN}, ${NIXOS_BIN}, ${NIX_DEFAULT_BIN}`,
      ],
      ['win32', 'C:\\Program Files\\GitHub CLI\\gh.exe, Scoop in your account'],
      ['darwin', '/usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh'],
    ];
    const previousCwd = process.cwd();
    t.after(() => process.chdir(previousCwd));
    for (const [platform, expectedPlaces] of cases) {
      const world = makeWorld(t);
      const repo = join(world.root, `gh-missing-${platform}`);
      mkdirSync(repo, { recursive: true });
      git(repo, ['init', '--quiet', '--initial-branch', 'main']);
      git(repo, ['remote', 'add', 'origin', 'https://github.com/example/demo.git']);
      process.chdir(repo);
      const beforeLines = world.lines.length;
      const exit = await run(['deliver'], { ...world.host, platform });
      assert.equal(exit, EXIT.refused, platform);
      assert.equal(world.lines.length, beforeLines + 1, platform);
      const rawLine = world.lines.at(-1)!;
      assert.deepEqual(JSON.parse(rawLine), {
        command: 'deliver',
        exit: EXIT.refused,
        refusal: 'missing_gh',
        message: `Install GitHub CLI and sign in with "gh auth login". Temrax looks for it only at ${expectedPlaces}.`,
      });
      // Complete serialized refusal must not disclose any private account path.
      assert.ok(!rawLine.includes('private-account-name'), platform);
      assert.ok(!rawLine.includes(world.home), platform);
    }
  }
});

test('G5 & G6: invalid Windows account homes (including non-ASCII fold letters) and prohibited sources never supply gh', () => {
  const invalidHomes: readonly (() => string | undefined)[] = [
    () => {
      throw new Error('no account');
    },
    () => undefined,
    () => '',
    () => 'relative\\account',
    () => 'C:drive-relative',
    () => '\\root-relative',
    () => '/posix/account',
    () => '\\\\server\\share\\account',
    // Unicode characters that fold to ASCII 's'/'k' under /i + /u must be rejected as non-ASCII drive letters.
    () => '\u017f:\\account',
    () => '\u212a:\\account',
  ];
  for (const home of invalidHomes) {
    const r = mapResolver({});
    assert.throws(
      () => githubProgram({ platform: 'win32' }, r.installed, 'C:\\project', home, r.resolvePath),
      {
        code: 'missing_gh',
        message:
          'Install GitHub CLI and sign in with "gh auth login". Temrax looks for it only at C:\\Program Files\\GitHub CLI\\gh.exe, Scoop in your account.',
      },
    );
    assert.deepEqual(r.probed, [WIN_LEGACY]);
  }

  // G6 cross-platform: decoys in PATH, env homes, custom Scoop and per-user Nix profiles receive zero probes.
  const scoopCustom = 'D:\\custom-scoop\\apps\\gh\\current\\bin\\gh.exe';
  const envScoop = 'C:\\env-home\\scoop\\apps\\gh\\current\\bin\\gh.exe';
  const osScoop = 'C:\\os-account\\scoop\\apps\\gh\\current\\bin\\gh.exe';
  const osScoopReal = 'C:\\os-account\\scoop\\apps\\gh\\2.0\\bin\\gh.exe';
  const userNixProfiles = [
    '/account/.nix-profile/bin/gh',
    '/account/.local/state/nix/profiles/profile/bin/gh',
    '/nix/var/nix/profiles/per-user/account/profile/bin/gh',
  ] as const;
  const pathDecoy = '/path-dir/gh';

  const rLinuxProhibited = mapResolver({
    [pathDecoy]: '/nix/store/abc-gh/bin/gh',
    [userNixProfiles[0]]: '/nix/store/abc-gh/bin/gh',
    [userNixProfiles[1]]: '/nix/store/abc-gh/bin/gh',
    [userNixProfiles[2]]: '/nix/store/abc-gh/bin/gh',
  });
  assert.throws(
    () =>
      githubProgram(
        { platform: 'linux' },
        rLinuxProhibited.installed,
        '/project',
        () => '/account',
        rLinuxProhibited.resolvePath,
      ),
    MISSING,
  );
  for (const forbidden of [pathDecoy, ...userNixProfiles]) {
    assert.ok(!rLinuxProhibited.probed.includes(forbidden), forbidden);
  }
  // Same target exposed through system default profile succeeds.
  const rLinuxAllowed = mapResolver({
    [pathDecoy]: '/nix/store/abc-gh/bin/gh',
    [userNixProfiles[0]]: '/nix/store/abc-gh/bin/gh',
    [NIX_DEFAULT_BIN]: '/nix/store/abc-gh/bin/gh',
  });
  assert.equal(
    githubProgram(
      { platform: 'linux' },
      rLinuxAllowed.installed,
      '/project',
      () => '/account',
      rLinuxAllowed.resolvePath,
    ),
    '/nix/store/abc-gh/bin/gh',
  );

  // Windows: conflicting env homes and custom Scoop decoys never override OS account home.
  const rWinConflicting = mapResolver({
    [scoopCustom]: 'D:\\custom-scoop\\apps\\gh\\2.0\\bin\\gh.exe',
    [envScoop]: 'C:\\env-home\\scoop\\apps\\gh\\2.0\\bin\\gh.exe',
    [osScoop]: osScoopReal,
  });
  assert.equal(
    githubProgram(
      { platform: 'win32' },
      rWinConflicting.installed,
      'C:\\project',
      () => 'C:\\os-account',
      rWinConflicting.resolvePath,
    ),
    osScoopReal,
  );
  assert.deepEqual(rWinConflicting.probed, [WIN_LEGACY, osScoop]);
});

test('G7, G8, G9 & G10: per-manager eligibility, containment, path semantics and invalid checkout roots', () => {
  const scoopExe = 'C:\\account\\scoop\\apps\\gh\\current\\bin\\gh.exe';
  const scoopTarget = 'C:\\account\\scoop\\apps\\gh\\2.0\\bin\\gh.exe';

  // G8 & G9: every single one of B, S, N and A independently enforces strict containment.
  for (const [target, allowed] of [
    ['c:\\ACCOUNT\\Scoop\\Apps\\GH\\2.0\\bin\\gh.exe', true],
    [scoopTarget, true],
    ['C:\\account\\scoop\\apps\\gh', false],
    ['C:\\account\\scoop\\apps\\gh-other\\2.0\\bin\\gh.exe', false],
    ['C:\\outside\\gh.exe', false],
    ['D:\\account\\scoop\\apps\\gh\\2.0\\bin\\gh.exe', false],
    ['\\\\server\\share\\scoop\\apps\\gh\\2.0\\bin\\gh.exe', false],
  ] as const) {
    const r = mapResolver({ [scoopExe]: target }, {}, true);
    if (allowed) {
      assert.equal(
        githubProgram(
          { platform: 'win32' },
          r.installed,
          'C:\\project',
          () => 'c:/account',
          r.resolvePath,
        ),
        target,
      );
    } else {
      assert.throws(
        () =>
          githubProgram(
            { platform: 'win32' },
            r.installed,
            'C:\\project',
            () => 'C:\\account',
            r.resolvePath,
          ),
        MISSING,
        target,
      );
    }
  }

  // Linux containment for ALL THREE Linux additions (B, S, N) independently, including fallback to later candidate!
  for (const [candidate, prefix, validTarget] of [
    [LINUXBREW_BIN, LINUXBREW_PREFIX, `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`],
    [NIXOS_BIN, '/nix/store', '/nix/store/abc-gh/bin/gh'],
    [NIX_DEFAULT_BIN, '/nix/store', '/nix/store/def-gh/bin/gh'],
  ] as const) {
    for (const [target, allowed] of [
      [validTarget, true],
      [prefix, false],
      [`${prefix}-other/bin/gh`, false],
      ['/usr/local/elsewhere/gh', false],
      [prefix.replace('/nix/store', '/Nix/Store') + '/abc-gh/bin/gh', false],
    ] as const) {
      // Skip the Nix-case variant for Linuxbrew where replace didn't change the string.
      if (candidate === LINUXBREW_BIN && target === `${prefix}/abc-gh/bin/gh`) continue;
      const r = mapResolver({ [candidate]: target });
      if (allowed) {
        assert.equal(
          githubProgram(
            { platform: 'linux' },
            r.installed,
            '/project',
            () => undefined,
            r.resolvePath,
          ),
          target,
        );
      } else {
        assert.throws(
          () =>
            githubProgram(
              { platform: 'linux' },
              r.installed,
              '/project',
              () => undefined,
              r.resolvePath,
            ),
          MISSING,
          `${candidate} -> ${target}`,
        );
      }
    }
  }
  // Linuxbrew POSIX case escape rejected too.
  {
    const r = mapResolver({
      [LINUXBREW_BIN]: `${posix.join('/home', 'Linuxbrew', '.linuxbrew')}/Cellar/gh/2.0/bin/gh`,
    });
    assert.throws(
      () =>
        githubProgram(
          { platform: 'linux' },
          r.installed,
          '/project',
          () => undefined,
          r.resolvePath,
        ),
      MISSING,
    );
  }

  // G7–G13 later-candidate fallback on Linux across rejection reasons (containment escape,
  // resolution failure, checkout-controlled name, checkout-controlled parent, checkout-controlled target).
  {
    const rEscape = mapResolver({
      [LINUXBREW_BIN]: `${LINUXBREW_PREFIX}-other/bin/gh`,
      [NIXOS_BIN]: '/nix/store/abc-gh/bin/gh',
    });
    assert.equal(
      githubProgram(
        { platform: 'linux' },
        rEscape.installed,
        '/project',
        () => undefined,
        rEscape.resolvePath,
      ),
      '/nix/store/abc-gh/bin/gh',
    );
    const rParentFail = mapResolver(
      {
        [LINUXBREW_BIN]: '/outside/gh',
        [NIXOS_BIN]: '/nix/store/abc-gh/bin/gh',
        [NIX_DEFAULT_BIN]: '/nix/store/def-gh/bin/gh',
      },
      { '/run/current-system/sw/bin': undefined },
    );
    assert.equal(
      githubProgram(
        { platform: 'linux' },
        rParentFail.installed,
        '/project',
        () => undefined,
        rParentFail.resolvePath,
      ),
      '/nix/store/def-gh/bin/gh',
    );
    const rNameInCheckout = mapResolver({
      [LINUXBREW_BIN]: `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`,
      [NIXOS_BIN]: '/nix/store/abc-gh/bin/gh',
    });
    assert.equal(
      githubProgram(
        { platform: 'linux' },
        rNameInCheckout.installed,
        `${LINUXBREW_PREFIX}/bin`,
        () => undefined,
        rNameInCheckout.resolvePath,
      ),
      '/nix/store/abc-gh/bin/gh',
    );
    const rParentInCheckout = mapResolver(
      {
        [NIXOS_BIN]: '/nix/store/abc-gh/bin/gh',
        [NIX_DEFAULT_BIN]: '/nix/store/def-gh/bin/gh',
      },
      {
        '/run/current-system/sw/bin': '/project/controlled/bin',
        '/nix/var/nix/profiles/default/bin': '/nix/store/sys-default/bin',
      },
    );
    assert.equal(
      githubProgram(
        { platform: 'linux' },
        rParentInCheckout.installed,
        '/project',
        () => undefined,
        rParentInCheckout.resolvePath,
      ),
      '/nix/store/def-gh/bin/gh',
    );
    const rTargetInCheckout = mapResolver({
      [NIXOS_BIN]: '/nix/store/checkout-gh/bin/gh',
      [NIX_DEFAULT_BIN]: '/nix/store/other-gh/bin/gh',
    });
    assert.equal(
      githubProgram(
        { platform: 'linux' },
        rTargetInCheckout.installed,
        '/nix/store/checkout-gh',
        () => undefined,
        rTargetInCheckout.resolvePath,
      ),
      '/nix/store/other-gh/bin/gh',
    );
  }
  // Independent resolution failure (resolvePath returns undefined for parent) rejects each manager cleanly.
  for (const [platform, candidate, target, checkout, home] of [
    [
      'linux',
      LINUXBREW_BIN,
      `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`,
      '/project',
      () => undefined,
    ],
    ['linux', NIXOS_BIN, '/nix/store/abc-gh/bin/gh', '/project', () => undefined],
    ['linux', NIX_DEFAULT_BIN, '/nix/store/def-gh/bin/gh', '/project', () => undefined],
    ['win32', scoopExe, scoopTarget, 'C:\\project', () => 'C:\\account'],
  ] as const) {
    const parent = platform === 'win32' ? win32.dirname(candidate) : posix.dirname(candidate);
    const r = mapResolver({ [candidate]: target }, { [parent]: undefined }, platform === 'win32');
    assert.throws(
      () => githubProgram({ platform }, r.installed, checkout, home, r.resolvePath),
      MISSING,
      `parent resolution failure for ${candidate}`,
    );
  }

  // Checkout sibling remains eligible on both platforms.
  {
    const rLin = mapResolver({ [NIXOS_BIN]: '/nix/store/proj-other/bin/gh' });
    assert.equal(
      githubProgram(
        { platform: 'linux' },
        rLin.installed,
        '/nix/store/proj',
        () => undefined,
        rLin.resolvePath,
      ),
      '/nix/store/proj-other/bin/gh',
    );
    const rWin = mapResolver({
      [scoopExe]: 'C:\\account\\scoop\\apps\\gh\\2.0-other\\bin\\gh.exe',
    });
    assert.equal(
      githubProgram(
        { platform: 'win32' },
        rWin.installed,
        'C:\\account\\scoop\\apps\\gh\\2.0',
        () => 'C:\\account',
        rWin.resolvePath,
      ),
      'C:\\account\\scoop\\apps\\gh\\2.0-other\\bin\\gh.exe',
    );
  }

  // G10: ALL THREE Linux additions AND Windows Scoop fail closed on invalid/unresolvable checkout roots.
  for (const [candidate, validTarget] of [
    [LINUXBREW_BIN, `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin/gh`],
    [NIXOS_BIN, '/nix/store/abc-gh/bin/gh'],
    [NIX_DEFAULT_BIN, '/nix/store/def-gh/bin/gh'],
  ] as const) {
    for (const [root, resolved] of [
      ['relative/repo', '/project'],
      ['C:\\windows-root', 'C:\\windows-root'],
      ['/project', undefined],
      ['/project', 'relative-real'],
      ['/project', 'C:\\windows-real'],
    ] as const) {
      const r = mapResolver({ [candidate]: validTarget });
      assert.throws(
        () =>
          githubProgram(
            { platform: 'linux' },
            r.installed,
            root,
            () => undefined,
            (p) => (p === root ? resolved : p),
          ),
        MISSING,
        `${candidate} root=${root} resolved=${String(resolved)}`,
      );
    }
    const rValid = mapResolver({ [candidate]: validTarget });
    assert.equal(
      githubProgram(
        { platform: 'linux' },
        rValid.installed,
        '/project',
        () => undefined,
        rValid.resolvePath,
      ),
      validTarget,
    );
  }
  for (const [root, resolved] of [
    ['relative\\repo', 'C:\\project'],
    ['/posix-root', '/posix-root'],
    ['\\root-relative', '\\root-relative'],
    ['\u017f:\\unicode-drive', '\u017f:\\unicode-drive'],
    ['\u212a:\\unicode-drive', '\u212a:\\unicode-drive'],
    ['C:\\project', undefined],
    ['C:\\project', 'relative-real'],
    ['C:\\project', '/posix-real'],
    ['C:\\project', '\u212a:\\unicode-real'],
  ] as const) {
    const r = mapResolver({ [scoopExe]: scoopTarget });
    assert.throws(
      () =>
        githubProgram(
          { platform: 'win32' },
          r.installed,
          root,
          () => 'C:\\account',
          (p) => (p === root ? resolved : p),
        ),
      MISSING,
      `win32 root=${root} resolved=${String(resolved)}`,
    );
    const rLeg = mapResolver({ [WIN_LEGACY]: WIN_LEGACY });
    assert.equal(
      githubProgram(
        { platform: 'win32' },
        rLeg.installed,
        root,
        () => 'C:\\account',
        (p) => (p === root ? resolved : p),
      ),
      WIN_LEGACY,
    );
  }
});

test('G11, G12, G13 & G14: independent lexical/canonical checkout exclusion for all 3 forms and fresh re-reads', () => {
  const scoopExe = 'C:\\account\\scoop\\apps\\gh\\current\\bin\\gh.exe';
  const scoopParent = 'C:\\account\\scoop\\apps\\gh\\current\\bin';
  const scoopTarget = 'C:\\account\\scoop\\apps\\gh\\2.0\\bin\\gh.exe';

  // Full G11 (candidate name), G12 (resolved parent), G13 (resolved target) matrix on BOTH Linux & Windows,
  // independently isolating lexical equality, lexical descent, canonical equality, canonical descent, and sibling control.
  const linuxCases: readonly {
    label: string;
    checkout: string;
    realCheckout: string;
    parentReal: string;
    target: string;
    allowed: boolean;
  }[] = [
    // G11: candidate name (NIXOS_BIN) vs lexical & canonical checkout
    {
      label: 'G11 lin lex-eq',
      checkout: NIXOS_BIN,
      realCheckout: '/other',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G11 lin lex-desc',
      checkout: '/run/current-system/sw',
      realCheckout: '/other',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G11 lin canon-eq',
      checkout: '/work',
      realCheckout: NIXOS_BIN,
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G11 lin canon-desc',
      checkout: '/work',
      realCheckout: '/run/current-system/sw',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G11 lin sibling ok',
      checkout: '/run/current-system/sw-other',
      realCheckout: '/run/current-system/sw-other',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: true,
    },
    // G12: resolved parent vs lexical & canonical checkout (name & target external)
    {
      label: 'G12 lin lex-eq',
      checkout: '/ctrl/bin',
      realCheckout: '/other',
      parentReal: '/ctrl/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G12 lin lex-desc',
      checkout: '/ctrl',
      realCheckout: '/other',
      parentReal: '/ctrl/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G12 lin canon-eq',
      checkout: '/work',
      realCheckout: '/ctrl/bin',
      parentReal: '/ctrl/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G12 lin canon-desc',
      checkout: '/work',
      realCheckout: '/ctrl',
      parentReal: '/ctrl/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G12 lin ext-parent ok',
      checkout: '/ctrl',
      realCheckout: '/ctrl',
      parentReal: '/ctrl-other/bin',
      target: '/nix/store/a/bin/gh',
      allowed: true,
    },
    // G13: resolved target vs lexical & canonical checkout (name & parent external)
    {
      label: 'G13 lin lex-eq',
      checkout: '/nix/store/a/bin/gh',
      realCheckout: '/other',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G13 lin lex-desc',
      checkout: '/nix/store/a',
      realCheckout: '/other',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G13 lin canon-eq',
      checkout: '/work',
      realCheckout: '/nix/store/a/bin/gh',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G13 lin canon-desc',
      checkout: '/work',
      realCheckout: '/nix/store/a',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a/bin/gh',
      allowed: false,
    },
    {
      label: 'G13 lin sibling ok',
      checkout: '/nix/store/a',
      realCheckout: '/nix/store/a',
      parentReal: '/nix/store/s/bin',
      target: '/nix/store/a-other/bin/gh',
      allowed: true,
    },
  ];
  for (const c of linuxCases) {
    const r = mapResolver(
      { [NIXOS_BIN]: c.target },
      { [c.checkout]: c.realCheckout, '/run/current-system/sw/bin': c.parentReal },
    );
    if (c.allowed) {
      assert.equal(
        githubProgram(
          { platform: 'linux' },
          r.installed,
          c.checkout,
          () => undefined,
          r.resolvePath,
        ),
        c.target,
        c.label,
      );
    } else {
      assert.throws(
        () =>
          githubProgram(
            { platform: 'linux' },
            r.installed,
            c.checkout,
            () => undefined,
            r.resolvePath,
          ),
        MISSING,
        c.label,
      );
    }
  }

  const winCases: readonly {
    label: string;
    checkout: string;
    realCheckout: string;
    parentReal: string;
    target: string;
    allowed: boolean;
  }[] = [
    // G11: candidate name (scoopExe) vs lexical & canonical checkout (checkout distinct from scoopParent key!)
    {
      label: 'G11 win lex-eq',
      checkout: scoopExe,
      realCheckout: 'C:\\other',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G11 win lex-desc',
      checkout: 'C:\\account\\scoop\\apps\\gh\\current',
      realCheckout: 'C:\\other',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G11 win canon-eq',
      checkout: 'C:\\work',
      realCheckout: scoopExe,
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G11 win canon-desc',
      checkout: 'C:\\work',
      realCheckout: 'C:\\account\\scoop\\apps\\gh\\current',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G11 win sibling ok',
      checkout: 'C:\\account\\scoop\\apps\\gh\\current-other',
      realCheckout: 'C:\\account\\scoop\\apps\\gh\\current-other',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: true,
    },
    // G12: resolved parent vs lexical & canonical checkout (name & target external)
    {
      label: 'G12 win lex-eq',
      checkout: 'C:\\ctrl\\bin',
      realCheckout: 'C:\\other',
      parentReal: 'C:\\ctrl\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G12 win lex-desc',
      checkout: 'C:\\ctrl',
      realCheckout: 'C:\\other',
      parentReal: 'C:\\ctrl\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G12 win canon-eq',
      checkout: 'C:\\work',
      realCheckout: 'C:\\ctrl\\bin',
      parentReal: 'C:\\ctrl\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G12 win canon-desc',
      checkout: 'C:\\work',
      realCheckout: 'C:\\ctrl',
      parentReal: 'C:\\ctrl\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G12 win ext-parent ok',
      checkout: 'C:\\ctrl',
      realCheckout: 'C:\\ctrl',
      parentReal: 'C:\\ctrl-other\\bin',
      target: scoopTarget,
      allowed: true,
    },
    // G13: resolved target vs lexical & canonical checkout (name & parent external)
    {
      label: 'G13 win lex-eq',
      checkout: scoopTarget,
      realCheckout: 'C:\\other',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G13 win lex-desc',
      checkout: 'C:\\account\\scoop\\apps\\gh\\2.0',
      realCheckout: 'C:\\other',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G13 win canon-eq',
      checkout: 'C:\\work',
      realCheckout: scoopTarget,
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G13 win canon-desc',
      checkout: 'C:\\work',
      realCheckout: 'C:\\account\\scoop\\apps\\gh\\2.0',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: scoopTarget,
      allowed: false,
    },
    {
      label: 'G13 win sibling ok',
      checkout: 'C:\\account\\scoop\\apps\\gh\\2.0',
      realCheckout: 'C:\\account\\scoop\\apps\\gh\\2.0',
      parentReal: 'C:\\account\\scoop\\apps\\gh\\ext\\bin',
      target: 'C:\\account\\scoop\\apps\\gh\\2.0-other\\bin\\gh.exe',
      allowed: true,
    },
  ];
  for (const c of winCases) {
    const r = mapResolver(
      { [scoopExe]: c.target },
      { [c.checkout]: c.realCheckout, [scoopParent]: c.parentReal },
      true,
    );
    if (c.allowed) {
      assert.equal(
        githubProgram(
          { platform: 'win32' },
          r.installed,
          c.checkout,
          () => 'C:\\account',
          r.resolvePath,
        ),
        c.target,
        c.label,
      );
    } else {
      assert.throws(
        () =>
          githubProgram(
            { platform: 'win32' },
            r.installed,
            c.checkout,
            () => 'C:\\account',
            r.resolvePath,
          ),
        MISSING,
        c.label,
      );
    }
  }

  // G14: freshness across calls when account home, link target, checkout alias AND supplied checkout argument change & reverse.
  {
    let currentHome: string | undefined = 'C:\\account-a';
    let currentTarget = 'C:\\account-a\\scoop\\apps\\gh\\2.0\\bin\\gh.exe';
    let currentCheckoutAlias = 'C:\\outside';
    const installed = (names: readonly string[]) =>
      names.includes('C:\\account-a\\scoop\\apps\\gh\\current\\bin\\gh.exe')
        ? currentTarget
        : undefined;
    const resolvePath = (file: string) => (file === 'C:\\work' ? currentCheckoutAlias : file);

    assert.equal(
      githubProgram({ platform: 'win32' }, installed, 'C:\\work', () => currentHome, resolvePath),
      currentTarget,
    );
    // Change supplied checkout argument directly to target's version folder -> refused, then restored -> passes.
    assert.throws(
      () =>
        githubProgram(
          { platform: 'win32' },
          installed,
          'C:\\account-a\\scoop\\apps\\gh\\2.0',
          () => currentHome,
          resolvePath,
        ),
      MISSING,
    );
    assert.equal(
      githubProgram({ platform: 'win32' }, installed, 'C:\\work', () => currentHome, resolvePath),
      currentTarget,
    );
    // Retarget checkout alias -> refused, then restored -> passes.
    currentCheckoutAlias = 'C:\\account-a\\scoop\\apps\\gh\\2.0';
    assert.throws(
      () =>
        githubProgram({ platform: 'win32' }, installed, 'C:\\work', () => currentHome, resolvePath),
      MISSING,
    );
    currentCheckoutAlias = 'C:\\outside';
    assert.equal(
      githubProgram({ platform: 'win32' }, installed, 'C:\\work', () => currentHome, resolvePath),
      currentTarget,
    );
    // Escape link target -> refused, then restored -> passes.
    currentTarget = 'C:\\account-a\\scoop\\apps\\gh-other\\2.0\\bin\\gh.exe';
    assert.throws(
      () =>
        githubProgram({ platform: 'win32' }, installed, 'C:\\work', () => currentHome, resolvePath),
      MISSING,
    );
    currentTarget = 'C:\\account-a\\scoop\\apps\\gh\\2.0\\bin\\gh.exe';
    // Change account home -> refused, then restored -> passes.
    currentHome = 'C:\\account-b';
    assert.throws(
      () =>
        githubProgram({ platform: 'win32' }, installed, 'C:\\work', () => currentHome, resolvePath),
      MISSING,
    );
    currentHome = 'C:\\account-a';
    assert.equal(
      githubProgram({ platform: 'win32' }, installed, 'C:\\work', () => currentHome, resolvePath),
      currentTarget,
    );
  }
});

test('G15: project() supplies its checkout root across deliver, qa and init without reading real accounts', async (t) => {
  const world = makeWorld(t);
  git(world.repository, ['remote', 'add', 'origin', `https://github.com/${NAME}.git`]);
  writeFileSync(
    join(world.repository, 'package.json'),
    JSON.stringify({ scripts: { test: 'node --test' } }),
  );
  git(world.repository, ['add', 'package.json']);
  git(world.repository, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Add package.json',
  ]);
  const otherCwd = makeWorld(t).repository;
  t.mock.method(process, 'cwd', () => otherCwd);

  // Explicit checkout-owned tool still refuses with checkout_refused through provenance.
  const localGh = join(world.repository, 'gh-fake');
  writeFileSync(localGh, 'inert', { mode: 0o755 });
  await assert.rejects(project(world.host, world.repository, localGh), {
    code: 'checkout_refused',
  });
  rmSync(localGh);

  // Synthetic manager integration on Linux and Windows (macOS has no added manager locations).
  if (process.platform !== 'linux' && process.platform !== 'win32') return;
  const isWin = process.platform === 'win32';
  const syntheticHome = 'C:\\synthetic-account';
  const candidate = isWin
    ? win32.join(syntheticHome, 'scoop', 'apps', 'gh', 'current', 'bin', 'gh.exe')
    : NIX_DEFAULT_BIN;
  const candidateDir = isWin ? win32.dirname(candidate) : posix.dirname(candidate);
  const controlledRoot = isWin
    ? win32.join(syntheticHome, 'scoop', 'apps', 'gh', '2.0')
    : '/nix/store/fake-controlled-repo';
  const insideTarget = isWin
    ? win32.join(controlledRoot, 'bin', 'gh.exe')
    : `${controlledRoot}/bin/gh`;
  const outsideTarget = isWin
    ? win32.join(syntheticHome, 'scoop', 'apps', 'gh', '3.0', 'bin', 'gh.exe')
    : '/nix/store/fake-external-gh/bin/gh';
  const outsideParent = isWin
    ? win32.join(syntheticHome, 'scoop', 'apps', 'gh', 'external-bin')
    : '/nix/store/fake-sys/bin';
  const inertExe = join(world.root, isWin ? 'inert-gh.exe' : 'inert-gh');
  writeFileSync(inertExe, 'inert', { mode: 0o755 });

  let activeTarget = insideTarget;
  let ghInvocations: string[] = [];
  const origUserInfo = os.userInfo;
  const origReal = fs.realpathSync;
  const origRealNative = fs.realpathSync.native;
  const origAccess = fs.accessSync;
  const origStat = fs.statSync;
  os.userInfo = (() => ({
    username: 'synthetic',
    uid: -1,
    gid: -1,
    shell: null,
    homedir: syntheticHome,
  })) as typeof os.userInfo;
  const realProxy = new Proxy(origReal, {
    apply(fn, self, args) {
      const p = String(args[0] ?? '');
      if (p === world.repository) return controlledRoot;
      if (p === candidate) return activeTarget;
      if (p === candidateDir) return outsideParent;
      if (/(?:^|[\\/])gh(?:\.exe)?$/iu.test(p)) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return Reflect.apply(fn, self, args);
    },
  });
  Object.defineProperty(realProxy, 'native', {
    value: new Proxy(origRealNative, {
      apply(fn, self, args) {
        const p = String(args[0] ?? '');
        if (p === outsideTarget) return outsideTarget;
        return Reflect.apply(fn, self, args);
      },
    }),
    configurable: true,
    writable: true,
  });
  fs.realpathSync = realProxy;
  fs.accessSync = new Proxy(origAccess, {
    apply(fn, self, args) {
      if (String(args[0] ?? '') === activeTarget) return undefined;
      return Reflect.apply(fn, self, args);
    },
  });
  Object.assign(fs, {
    statSync: new Proxy(origStat, {
      apply(fn, self, args) {
        if (String(args[0] ?? '') === activeTarget) return Reflect.apply(fn, self, [inertExe]);
        return Reflect.apply(fn, self, args);
      },
    }),
  });
  syncBuiltinESMExports();
  t.after(() => {
    os.userInfo = origUserInfo;
    Object.defineProperty(origReal, 'native', {
      value: origRealNative,
      configurable: true,
      writable: true,
    });
    fs.realpathSync = origReal;
    fs.accessSync = origAccess;
    Object.assign(fs, { statSync: origStat });
    syncBuiltinESMExports();
  });

  const sharedHost = {
    ...world.host,
    github: (gh: string) => {
      ghInvocations.push(gh);
      return { run: async () => ({ exit: 1, stdout: new Uint8Array() }) };
    },
  };

  // 1. Target inside supplied checkout root (distinct from cwd = otherCwd) -> missing_gh before any GitHub call.
  await assert.rejects(project(sharedHost, world.repository), MISSING);
  assert.deepEqual(ghInvocations, []);

  // Offline `init --repository` (distinct cwd) does not call `project()` or `gh` even when `gh` is refused.
  const initOnlyWorld = makeWorld(t, { config: null });
  writeFileSync(
    join(initOnlyWorld.repository, 'package.json'),
    JSON.stringify({ scripts: { test: 'node --test' } }),
  );
  assert.equal(
    await run(['init', '--repository', initOnlyWorld.repository], sharedHost),
    EXIT.passed,
  );
  assert.deepEqual(ghInvocations, []);

  // All three shared CLI paths (`deliver`, `qa`, and bare `init`) fail with `missing_gh` before invoking `gh`.
  const cwdMock = t.mock.method(process, 'cwd', () => world.repository);
  for (const argv of [['deliver'], ['qa'], ['init']] as const) {
    ghInvocations = [];
    const before = world.lines.length;
    assert.equal(await run(argv, sharedHost), EXIT.refused, argv.join(' '));
    assert.equal(world.lines.length, before + 1);
    assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'missing_gh', argv.join(' '));
    assert.deepEqual(ghInvocations, []);
  }

  // 2. Positive counterpart: moving target outside controlledRoot lets project() select outsideTarget
  //    (with cwd still distinct from world.repository) and passes it to deliver, qa and bare init!
  activeTarget = outsideTarget;
  cwdMock.mock.mockImplementation(() => otherCwd);
  const found = await project(sharedHost, world.repository);
  assert.equal(found.gh, outsideTarget);
  assert.equal(found.repo.repository, world.repository);

  cwdMock.mock.mockImplementation(() => world.repository);
  for (const argv of [['deliver'], ['qa'], ['init']] as const) {
    ghInvocations = [];
    const before = world.lines.length;
    assert.equal(await run(argv, sharedHost), EXIT.refused, argv.join(' '));
    assert.equal(world.lines.length, before + 1);
    assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'github_unavailable', argv.join(' '));
    assert.deepEqual(ghInvocations, [outsideTarget]);
  }
});

const linuxOnly = { skip: process.platform !== 'linux' };
for (const [entry, prefix] of [
  [`${LINUXBREW_PREFIX}/bin`, LINUXBREW_PREFIX],
  ['/run/current-system/sw/bin', '/nix/store'],
  ['/nix/var/nix/profiles/default/bin', '/nix/store'],
] as const) {
  test(`G2, G7, G8 & G11–G13 (Linux real fs): ${entry}`, linuxOnly, (t) => {
    const fx = fsFixture(t);
    const bin = `${prefix}/version/bin`;
    const target = `${bin}/gh`;
    const sibling = `${prefix}-other/bin`;
    const hop = `${prefix}/hop/bin`;

    // Multi-link escape into sibling prefix is rejected.
    fx.place(`${sibling}/gh`);
    fx.link(hop, sibling);
    fx.link(entry, hop);
    assert.throws(() => fx.find(), MISSING);

    // Dangling symlink is skipped.
    unlinkSync(fx.toReal(entry));
    fx.link(entry, `${prefix}/missing/bin`);
    assert.throws(() => fx.find(), MISSING);

    // Valid target directory: directory instead of file rejected; non-executable file rejected.
    unlinkSync(fx.toReal(entry));
    fx.link(entry, bin);
    mkdirSync(fx.toReal(target), { recursive: true });
    assert.throws(() => fx.find(), MISSING);
    rmSync(fx.toReal(target), { recursive: true });
    fx.place(target, 0o644);
    assert.throws(() => fx.find(), MISSING);

    // Regular executable qualifies.
    chmodSync(fx.toReal(target), 0o755);
    assert.equal(fx.find(), target);

    // G11: candidate inside checkout -> rejected (parent and target external).
    assert.throws(() => fx.find(entry), MISSING);

    // G13: isolate target inside checkout while BOTH candidate name AND resolved parent stay external!
    const isolatedTargetDir = `${prefix}/isolated-target`;
    const isolatedTarget = `${isolatedTargetDir}/gh`;
    const extParent = `${prefix}/ext-parent/bin`;
    fx.place(isolatedTarget, 0o755);
    mkdirSync(fx.toReal(extParent), { recursive: true });
    fx.link(`${extParent}/gh`, isolatedTarget);
    unlinkSync(fx.toReal(entry));
    fx.link(entry, extParent);
    assert.equal(fx.find(), isolatedTarget);
    assert.throws(() => fx.find(isolatedTargetDir), MISSING);
    const alias = '/work/checkout-alias';
    fx.link(alias, isolatedTargetDir);
    assert.throws(() => fx.find(alias), MISSING);

    // G12: resolved parent inside checkout linking back out to valid external target -> rejected.
    const controlledParent = '/project/linked-bin';
    mkdirSync(fx.toReal(controlledParent), { recursive: true });
    fx.link(`${controlledParent}/gh`, target);
    unlinkSync(fx.toReal(entry));
    fx.link(entry, controlledParent);
    assert.throws(() => fx.find('/project'), MISSING);

    // Restore external parent -> succeeds; legacy /usr/bin/gh takes priority.
    unlinkSync(fx.toReal(entry));
    fx.link(entry, bin);
    assert.equal(fx.find(), target);
    fx.place('/usr/bin/gh');
    assert.equal(fx.find(), '/usr/bin/gh');
  });
}

test(
  'G2 & G7 (Linux real fs): combined B -> S -> N precedence and fallback past ineligible earlier candidate',
  linuxOnly,
  (t) => {
    const fx = fsFixture(t);
    const bBin = `${LINUXBREW_PREFIX}/Cellar/gh/2.0/bin`;
    const sBin = '/nix/store/nixos-gh/bin';
    const nBin = '/nix/store/default-gh/bin';
    fx.place(`${bBin}/gh`, 0o755);
    fx.place(`${sBin}/gh`, 0o755);
    fx.place(`${nBin}/gh`, 0o755);
    fx.link(`${LINUXBREW_PREFIX}/bin`, bBin);
    fx.link('/run/current-system/sw/bin', sBin);
    fx.link('/nix/var/nix/profiles/default/bin', nBin);

    // All three installed -> B wins.
    assert.equal(fx.find(), `${bBin}/gh`);
    // Non-executable B is skipped -> S wins!
    chmodSync(fx.toReal(`${bBin}/gh`), 0o644);
    assert.equal(fx.find(), `${sBin}/gh`);
    // Remove S -> N wins!
    unlinkSync(fx.toReal('/run/current-system/sw/bin'));
    assert.equal(fx.find(), `${nBin}/gh`);
  },
);

test(
  'G6 (Linux real fs): PATH and per-user Nix profiles never supply gh; system default profile does',
  linuxOnly,
  (t) => {
    const fx = fsFixture(t);
    const bin = '/nix/store/version/bin';
    fx.place(`${bin}/gh`);
    for (const name of [
      '/account/.nix-profile/bin',
      '/account/.local/state/nix/profiles/profile/bin',
      '/nix/var/nix/profiles/per-user/account/profile/bin',
    ]) {
      fx.link(name, bin);
    }
    const oldPath = process.env.PATH;
    const oldHome = process.env.HOME;
    t.after(() => {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    });
    process.env.PATH = fx.toReal(bin);
    process.env.HOME = fx.toReal('/account');
    fx.probed.length = 0;
    assert.throws(() => fx.find(), MISSING);
    // Probed list must be strictly the 7 fixed Linux candidates: zero PATH or per-user Nix probes!
    assert.deepEqual(fx.probed, [
      ...LEGACY_UNIX,
      '/snap/bin/gh',
      LINUXBREW_BIN,
      NIXOS_BIN,
      NIX_DEFAULT_BIN,
    ]);

    // Exposing the exact same store binary via the system default profile qualifies.
    fx.link('/nix/var/nix/profiles/default/bin', bin);
    assert.equal(fx.find(), `${bin}/gh`);
  },
);

test(
  'G3, G6, G7, G8 & G11–G13 (Windows real fs): Scoop junction, absent/broken repair, env isolation and checkout alias',
  { skip: process.platform !== 'win32' },
  (t) => {
    const fx = fsFixture(t);
    const account = resolve('/account');
    const folder = join(account, 'scoop', 'apps', 'gh');
    const current = join(folder, 'current');
    const version = join(folder, '2.0');
    const target = join(version, 'bin', 'gh.exe');
    const sibling = `${folder}-other`;
    const hop = join(folder, 'hop');

    // G3: absent junction -> missing_gh.
    fx.place(target);
    assert.throws(() => fx.find(), MISSING);

    // G8: multi-link junction escape to sibling prefix -> rejected.
    fx.place(join(sibling, 'bin', 'gh.exe'));
    fx.link(hop, sibling, 'junction');
    fx.link(current, hop, 'junction');
    assert.throws(() => fx.find(), MISSING);

    // G3 & G7: dangling junction -> skipped.
    rmSync(fx.toReal(current), { recursive: true });
    fx.link(current, join(folder, 'missing'), 'junction');
    assert.throws(() => fx.find(), MISSING);

    // G7: directory at gh.exe -> rejected; repairing to regular file -> accepted.
    rmSync(fx.toReal(current), { recursive: true });
    fx.link(current, version, 'junction');
    rmSync(fx.toReal(target));
    mkdirSync(fx.toReal(target), { recursive: true });
    assert.throws(() => fx.find(), MISSING);
    rmSync(fx.toReal(target), { recursive: true });
    fx.place(target);
    assert.equal(fx.find(), target);

    // Both slash styles and lowercase drive letter in account home work.
    assert.equal(
      fx.find(fx.defaultCheckout, () => account.replaceAll('\\', '/').toLowerCase()),
      target,
    );

    // G11 & G13: checkout holding candidate, target, or junction alias to target -> rejected.
    assert.throws(() => fx.find(join(current, 'bin')), MISSING);
    assert.throws(() => fx.find(version), MISSING);
    const checkoutAlias = resolve('/checkout-alias');
    fx.link(checkoutAlias, version, 'junction');
    assert.throws(() => fx.find(checkoutAlias), MISSING);

    // G12: resolved parent junctioned inside checkout -> rejected.
    const controlledBin = join(fx.defaultCheckout, 'bin');
    mkdirSync(fx.toReal(controlledBin), { recursive: true });
    rmSync(fx.toReal(current), { recursive: true });
    fx.link(current, fx.defaultCheckout, 'junction');
    fx.place(join(controlledBin, 'gh.exe'));
    assert.throws(() => fx.find(fx.defaultCheckout), MISSING);

    // G6: restore valid junction and verify USERPROFILE/HOME/SCOOP/PATH cannot supply or override OS account home.
    rmSync(fx.toReal(current), { recursive: true });
    fx.link(current, version, 'junction');
    const decoyAccount = resolve('/env-decoy');
    fx.place(join(decoyAccount, 'scoop', 'apps', 'gh', '2.0', 'bin', 'gh.exe'));
    fx.link(
      join(decoyAccount, 'scoop', 'apps', 'gh', 'current'),
      join(decoyAccount, 'scoop', 'apps', 'gh', '2.0'),
      'junction',
    );
    const { USERPROFILE, HOME, SCOOP, PATH } = process.env;
    t.after(() => {
      for (const [k, v] of [
        ['USERPROFILE', USERPROFILE],
        ['HOME', HOME],
        ['SCOOP', SCOOP],
        ['PATH', PATH],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    process.env.USERPROFILE = decoyAccount;
    process.env.HOME = decoyAccount;
    process.env.SCOOP = join(decoyAccount, 'scoop');
    process.env.PATH = fx.toReal(join(version, 'bin'));
    // Conflicting env vars cannot override valid OS account home.
    assert.equal(
      fx.find(fx.defaultCheckout, () => account),
      target,
    );
    // Missing OS account home gets zero Scoop probes and missing_gh despite env vars.
    fx.probed.length = 0;
    assert.throws(() => fx.find(undefined, () => undefined), MISSING);
    assert.deepEqual(fx.probed, [WIN_LEGACY]);

    // Legacy Program Files wins over Scoop.
    fx.place(WIN_LEGACY);
    assert.equal(fx.find(), WIN_LEGACY);
  },
);
