// Differential tests comparing `checkedPythonEnvironment` and `environmentProfileDigest`
// against the independent specification oracle (`support/python-env-oracle.ts`), plus CLI
// boundary checks for `temrax verify` with linked external Python environments.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  canonicalJson,
  environmentProfileDigest,
  repositoryHead,
  type ToolCommand,
} from '@temrax/verify';
import { run } from '../src/cli.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { checkedPythonEnvironment } from '../src/python-env.ts';
import { verifyMerge } from '../src/verify.ts';
import { stepEnvironment } from '../src/verify-plan.ts';
import { installFixturePytest } from './support/conda.ts';
import {
  oracleCheckPythonEnv,
  oracleToolDigest,
  type OraclePythonResult,
} from './support/python-env-oracle.ts';
import { verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function canCreateFileSymlinks(dir: string): boolean {
  const target = join(dir, '.symlink-probe-target');
  const link = join(dir, '.symlink-probe-link');
  writeFileSync(target, 'probe\n');
  try {
    symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  } finally {
    rmSync(link, { force: true });
    rmSync(target, { force: true });
  }
}

function runChecked(
  root: string,
  program: string | undefined,
  platform: NodeJS.Platform,
): OraclePythonResult {
  try {
    const accepted = checkedPythonEnvironment(root, program, platform);
    return { outcome: 'accepted', executable: accepted.executable, files: accepted.files };
  } catch (error) {
    assert.ok(error instanceof CliRefusal, `expected CliRefusal, got ${String(error)}`);
    assert.equal(error.code, 'missing_python');
    return { outcome: 'refused' };
  }
}

function assertMatchesOracle(
  label: string,
  root: string,
  program: string | undefined,
  expectedOutcome: 'accepted' | 'refused',
  expectedFiles?: readonly string[],
): void {
  const platform = process.platform;
  const expected = oracleCheckPythonEnv(root, program, platform);
  const actual = runChecked(root, program, platform);
  assert.deepEqual(actual, expected, `${label}: production and oracle disagreed`);
  assert.equal(actual.outcome, expectedOutcome, `${label}: unexpected outcome`);
  if (expectedOutcome === 'accepted' && expectedFiles !== undefined) {
    assert.equal(actual.outcome, 'accepted');
    assert.equal(actual.executable, program, `${label}: executable path must be preserved`);
    assert.deepEqual(actual.files, expectedFiles, `${label}: bound files mismatch`);
  }
}

function oracleProfileDigest(
  environment: Readonly<Record<string, string>>,
  tools: ReadonlyMap<string, ToolCommand>,
): string {
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const envEntries = Object.keys(environment)
    .sort()
    .map((key) => [key, sha(environment[key]!)]);
  const toolEntries = [...tools.keys()]
    .sort()
    .map((name) => [name, oracleToolDigest(tools.get(name)!, name === 'python')]);
  return sha(canonicalJson({ environment: envEntries, tools: toolEntries }));
}

test('checkedPythonEnvironment matches the independent oracle for regular files and pyvenv.cfg rules', (t) => {
  const space = makeTempDir(t, 'temrax-pyenv-regular-');
  const root = join(space, 'workspace', 'repo');
  const ext = join(space, 'external');
  const baseHome = join(ext, 'base-python');
  mkdirSync(root, { recursive: true });
  mkdirSync(baseHome, { recursive: true });

  // R1: missing, empty, relative program.
  assertMatchesOracle('R1 undefined', root, undefined, 'refused');
  assertMatchesOracle('R1 empty', root, '', 'refused');
  assertMatchesOracle('R1 relative', root, 'bin/python', 'refused');

  // R2: missing root or missing program.
  const standalone = join(ext, 'standalone', 'python');
  mkdirSync(join(ext, 'standalone'), { recursive: true });
  writeFileSync(standalone, '#!/bin/sh\n', { mode: 0o700 });
  assertMatchesOracle('R2 missing root', join(space, 'no-such-root'), standalone, 'refused');
  assertMatchesOracle('R2 missing program', root, join(ext, 'no-such-python'), 'refused');

  // R3: program is a directory.
  assertMatchesOracle('R3 directory', root, ext, 'refused');

  // R4: non-executable file on non-Windows.
  if (process.platform !== 'win32') {
    const nonExec = join(ext, 'non-exec', 'python');
    mkdirSync(join(ext, 'non-exec'), { recursive: true });
    writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
    chmodSync(nonExec, 0o644);
    assertMatchesOracle('R4 non-executable regular file', root, nonExec, 'refused');
  }

  // A1: regular executable outside root without pyvenv.cfg.
  assertMatchesOracle('A1 regular without pyvenv.cfg', root, standalone, 'accepted', []);

  // R5: regular executable inside root or in an ancestor directory holding root.
  const inRoot = join(root, 'python');
  writeFileSync(inRoot, '#!/bin/sh\n', { mode: 0o700 });
  assertMatchesOracle('R5 inside root', root, inRoot, 'refused');
  const inAncestor = join(space, 'workspace', 'python');
  writeFileSync(inAncestor, '#!/bin/sh\n', { mode: 0o700 });
  assertMatchesOracle('R5 in ancestor holding root', root, inAncestor, 'refused');

  // A2: regular executable with valid pyvenv.cfg in dirname(dirname(program)) (with home).
  const copiedVenv = join(ext, 'copied-venv');
  const copiedBin = join(copiedVenv, 'bin');
  mkdirSync(copiedBin, { recursive: true });
  const copiedPython = join(copiedBin, 'python');
  writeFileSync(copiedPython, 'python-copy', { mode: 0o700 });
  const copiedCfg = join(copiedVenv, 'pyvenv.cfg');
  writeFileSync(copiedCfg, `home = ${baseHome}\ninclude-system-site-packages = false\n`);
  assertMatchesOracle('A2 regular with parent pyvenv.cfg', root, copiedPython, 'accepted', [
    copiedCfg,
  ]);

  // A2: regular executable with pyvenv.cfg in dirname(program) without home.
  const flatVenv = join(ext, 'flat-venv');
  mkdirSync(flatVenv, { recursive: true });
  const flatPython = join(flatVenv, 'python.exe');
  writeFileSync(flatPython, 'venvlauncher', { mode: 0o700 });
  const flatCfg = join(flatVenv, 'pyvenv.cfg');
  writeFileSync(flatCfg, 'include-system-site-packages = false\n');
  assertMatchesOracle('A2 regular with same-dir pyvenv.cfg no home', root, flatPython, 'accepted', [
    flatCfg,
  ]);

  // A2-upper: uppercase HOME pointing outside checkout is accepted; pointing inside checkout is refused.
  const upperOkVenv = join(ext, 'upper-ok-venv');
  mkdirSync(upperOkVenv, { recursive: true });
  const upperOkPython = join(upperOkVenv, 'python');
  writeFileSync(upperOkPython, 'bin', { mode: 0o700 });
  const upperOkCfg = join(upperOkVenv, 'pyvenv.cfg');
  writeFileSync(upperOkCfg, `HOME = ${baseHome}\n`);
  assertMatchesOracle('A2 uppercase HOME outside root', root, upperOkPython, 'accepted', [
    upperOkCfg,
  ]);

  // P1: pyvenv.cfg at exact 64 KiB boundary accepted; 64 KiB + 1 refused.
  const sizedVenv = join(ext, 'sized-venv');
  mkdirSync(sizedVenv, { recursive: true });
  const sizedPython = join(sizedVenv, 'python');
  writeFileSync(sizedPython, 'bin', { mode: 0o700 });
  const sizedCfg = join(sizedVenv, 'pyvenv.cfg');
  const header = `home = ${baseHome}\n`;
  writeFileSync(sizedCfg, header + 'a'.repeat(64 * 1024 - Buffer.byteLength(header)));
  assertMatchesOracle('P1 exact 64 KiB pyvenv.cfg', root, sizedPython, 'accepted', [sizedCfg]);
  writeFileSync(sizedCfg, header + 'a'.repeat(64 * 1024 - Buffer.byteLength(header) + 1));
  assertMatchesOracle('P1 oversize pyvenv.cfg', root, sizedPython, 'refused');

  // R6 / P1: pyvenv.cfg is invalid UTF-8 or a directory.
  const badUtf8Venv = join(ext, 'bad-utf8');
  mkdirSync(badUtf8Venv, { recursive: true });
  const badUtf8Python = join(badUtf8Venv, 'python');
  writeFileSync(badUtf8Python, 'bin', { mode: 0o700 });
  writeFileSync(join(badUtf8Venv, 'pyvenv.cfg'), Buffer.from([0xff, 0xfe, 0x00]));
  assertMatchesOracle('R6 invalid UTF-8 pyvenv.cfg', root, badUtf8Python, 'refused');

  const dirCfgVenv = join(ext, 'dir-cfg');
  mkdirSync(join(dirCfgVenv, 'bin', 'pyvenv.cfg'), { recursive: true });
  writeFileSync(join(dirCfgVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  const dirCfgPython = join(dirCfgVenv, 'bin', 'python');
  writeFileSync(dirCfgPython, 'bin', { mode: 0o700 });
  assertMatchesOracle(
    'R6 directory pyvenv.cfg in dirname(program) refuses even when valid file exists above',
    root,
    dirCfgPython,
    'refused',
  );

  // P2: venv whose parent folder also holds the checkout (`workspace/Scripts/python` + `workspace/pyvenv.cfg`
  // beside `workspace/repo`) works as on main; pyvenv.cfg inside checkout is refused.
  const siblingBin = join(space, 'workspace', 'Scripts');
  mkdirSync(siblingBin, { recursive: true });
  const siblingPython = join(siblingBin, 'python');
  writeFileSync(siblingPython, 'bin', { mode: 0o700 });
  const siblingCfg = join(space, 'workspace', 'pyvenv.cfg');
  writeFileSync(siblingCfg, `home = ${baseHome}\n`);
  assertMatchesOracle(
    'P2 venv folder holding sibling checkout accepted',
    root,
    siblingPython,
    'accepted',
    [siblingCfg],
  );
  rmSync(siblingCfg);

  // R6 / P3: bad home entries (case-insensitive duplicates, uppercase HOME in checkout, duplicate keys, etc.).
  const homeCases: readonly [string, string][] = [
    ['duplicate home', `home = ${baseHome}\nhome = ${baseHome}\n`],
    ['uppercase HOME before home', `HOME = ${root}\nhome = ${baseHome}\n`],
    ['mixed-case duplicate home', `Home = ${baseHome}\nhome = ${baseHome}\n`],
    ['uppercase HOME in checkout', `HOME = ${root}\n`],
    [
      'case-insensitive duplicate non-home key',
      `home = ${baseHome}\nInclude-System-Site-Packages = false\ninclude-system-site-packages = true\n`,
    ],
    ['empty home', 'home =   \n'],
    ['relative home', 'home = relative/python\n'],
    ['missing home', `home = ${join(ext, 'does-not-exist')}\n`],
    ['file home', `home = ${standalone}\n`],
    ['home equals root', `home = ${root}\n`],
    ['home inside root', `home = ${join(root, 'sub')}\n`],
    ['home ancestor of root', `home = ${join(space, 'workspace')}\n`],
  ];
  mkdirSync(join(root, 'sub'), { recursive: true });
  for (const [label, content] of homeCases) {
    const venv = join(ext, 'home-' + label.replaceAll(' ', '-'));
    mkdirSync(venv, { recursive: true });
    const py = join(venv, 'python');
    writeFileSync(py, 'bin', { mode: 0o700 });
    writeFileSync(join(venv, 'pyvenv.cfg'), content);
    assertMatchesOracle(`P3 ${label}`, root, py, 'refused');
  }
});

test('checkedPythonEnvironment matches the independent oracle for symlinked virtual environments', (t) => {
  const space = makeTempDir(t, 'temrax-pyenv-symlink-');
  if (!canCreateFileSymlinks(space)) {
    t.skip('host does not allow creating file symlinks');
    return;
  }
  const root = join(space, 'workspace', 'repo');
  const ext = join(space, 'external');
  const baseHome = join(ext, 'python-base');
  mkdirSync(root, { recursive: true });
  mkdirSync(baseHome, { recursive: true });
  const baseBin = join(baseHome, 'python3.12');
  writeFileSync(baseBin, 'real-python-binary', { mode: 0o700 });

  // A3: single-hop symlink with valid pyvenv.cfg and home.
  const singleVenv = join(ext, 'single-venv');
  mkdirSync(join(singleVenv, 'bin'), { recursive: true });
  const singleLink = join(singleVenv, 'bin', 'python');
  const singleCfg = join(singleVenv, 'pyvenv.cfg');
  symlinkSync(baseBin, singleLink, 'file');
  writeFileSync(singleCfg, `home = ${baseHome}\n`);
  assertMatchesOracle('A3 single-hop symlink venv', root, singleLink, 'accepted', [singleCfg]);

  // A3: multi-hop symlink chain (bin/python -> python3 -> baseBin).
  const multiVenv = join(ext, 'multi-venv');
  mkdirSync(join(multiVenv, 'bin'), { recursive: true });
  const midLink = join(multiVenv, 'bin', 'python3');
  const multiLink = join(multiVenv, 'bin', 'python');
  const multiCfg = join(multiVenv, 'pyvenv.cfg');
  symlinkSync(baseBin, midLink, 'file');
  symlinkSync(midLink, multiLink, 'file');
  writeFileSync(multiCfg, `home = ${baseHome}\n`);
  assertMatchesOracle('A3 multi-hop symlink chain', root, multiLink, 'accepted', [multiCfg]);

  // A3: pyvenv.cfg directly in dirname(program) and symlinked home directory outside root.
  const homeAlias = join(ext, 'home-alias');
  symlinkSync(baseHome, homeAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const flatSymVenv = join(ext, 'flat-sym-venv');
  mkdirSync(flatSymVenv, { recursive: true });
  const flatSymLink = join(flatSymVenv, 'python');
  const flatSymCfg = join(flatSymVenv, 'pyvenv.cfg');
  symlinkSync(baseBin, flatSymLink, 'file');
  writeFileSync(flatSymCfg, `home = ${homeAlias}\n`);
  assertMatchesOracle('A3 same-dir cfg and symlinked home', root, flatSymLink, 'accepted', [
    flatSymCfg,
  ]);

  // R4b: symlink pointing to non-executable target file on POSIX is refused.
  if (process.platform !== 'win32') {
    const nonExecBase = join(ext, 'non-exec-base');
    mkdirSync(nonExecBase, { recursive: true });
    const nonExecBin = join(nonExecBase, 'python3');
    writeFileSync(nonExecBin, '#!/bin/sh\n', { mode: 0o644 });
    chmodSync(nonExecBin, 0o644);
    const nonExecVenv = join(ext, 'non-exec-venv');
    mkdirSync(join(nonExecVenv, 'bin'), { recursive: true });
    const nonExecLink = join(nonExecVenv, 'bin', 'python');
    symlinkSync(nonExecBin, nonExecLink, 'file');
    writeFileSync(join(nonExecVenv, 'pyvenv.cfg'), `home = ${nonExecBase}\n`);
    assertMatchesOracle('R4b symlink to non-executable target', root, nonExecLink, 'refused');
  }

  // P3b: symlinked home directory resolving inside checkout is refused.
  const homeIntoCheckout = join(ext, 'home-into-checkout');
  symlinkSync(root, homeIntoCheckout, process.platform === 'win32' ? 'junction' : 'dir');
  const badHomeLinkVenv = join(ext, 'bad-home-link-venv');
  mkdirSync(join(badHomeLinkVenv, 'bin'), { recursive: true });
  const badHomeLink = join(badHomeLinkVenv, 'bin', 'python');
  symlinkSync(baseBin, badHomeLink, 'file');
  writeFileSync(join(badHomeLinkVenv, 'pyvenv.cfg'), `home = ${homeIntoCheckout}\n`);
  assertMatchesOracle('P3b symlinked home resolving inside checkout', root, badHomeLink, 'refused');

  // R7: dangling symlink and symlink loop.
  const danglingVenv = join(ext, 'dangling-venv');
  mkdirSync(join(danglingVenv, 'bin'), { recursive: true });
  const danglingLink = join(danglingVenv, 'bin', 'python');
  symlinkSync(join(ext, 'no-such-base'), danglingLink, 'file');
  writeFileSync(join(danglingVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R7 dangling symlink', root, danglingLink, 'refused');

  const loopVenv = join(ext, 'loop-venv');
  mkdirSync(join(loopVenv, 'bin'), { recursive: true });
  const loopA = join(loopVenv, 'bin', 'python');
  const loopB = join(loopVenv, 'bin', 'python3');
  symlinkSync(loopB, loopA, 'file');
  symlinkSync(loopA, loopB, 'file');
  writeFileSync(join(loopVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R7 symlink loop', root, loopA, 'refused');

  // R8: symlink to directory.
  const dirTargetVenv = join(ext, 'dir-target-venv');
  mkdirSync(join(dirTargetVenv, 'bin'), { recursive: true });
  const dirTargetLink = join(dirTargetVenv, 'bin', 'python');
  symlinkSync(baseHome, dirTargetLink, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(dirTargetVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R8 symlink to directory', root, dirTargetLink, 'refused');

  // R9: symlink without pyvenv.cfg (e.g. /usr/bin/python3) refused with message stating a virtual environment is needed.
  const bareLinkDir = join(ext, 'bare-link');
  mkdirSync(bareLinkDir, { recursive: true });
  const bareLink = join(bareLinkDir, 'python');
  symlinkSync(baseBin, bareLink, 'file');
  assertMatchesOracle('R9 symlink without pyvenv.cfg', root, bareLink, 'refused');
  assert.throws(() => checkedPythonEnvironment(root, bareLink, process.platform), {
    code: 'missing_python',
    message: /virtual environment/iu,
  });

  // R10: symlink inside checkout (.venv/bin/python -> external baseBin).
  const inCheckoutVenv = join(root, '.venv');
  mkdirSync(join(inCheckoutVenv, 'bin'), { recursive: true });
  const inCheckoutLink = join(inCheckoutVenv, 'bin', 'python');
  symlinkSync(baseBin, inCheckoutLink, 'file');
  writeFileSync(join(inCheckoutVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R10 in-checkout .venv symlink', root, inCheckoutLink, 'refused');

  // R11: external symlink targeting file inside checkout.
  const evilTarget = join(root, 'evil-python');
  writeFileSync(evilTarget, 'evil', { mode: 0o700 });
  const escapeVenv = join(ext, 'escape-venv');
  mkdirSync(join(escapeVenv, 'bin'), { recursive: true });
  const escapeLink = join(escapeVenv, 'bin', 'python');
  symlinkSync(evilTarget, escapeLink, 'file');
  writeFileSync(join(escapeVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R11 external symlink into checkout', root, escapeLink, 'refused');

  // R12: symlink in ancestor holding root.
  const ancestorLink = join(space, 'workspace', 'python-link');
  symlinkSync(baseBin, ancestorLink, 'file');
  writeFileSync(join(space, 'workspace', 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R12 symlink in ancestor holding root', root, ancestorLink, 'refused');
  rmSync(join(space, 'workspace', 'pyvenv.cfg'));

  // Mac linked-parent case: project below a symlinked parent folder (like macOS /var -> /private/var),
  // where a Python symlink hop enters the project through the symlinked parent alias (must refuse),
  // alongside the valid counterpart where the venv and base stay outside the project under the alias.
  const realParent = join(space, 'real-parent');
  const linkedParent = join(space, 'linked-parent');
  const linkedRoot = join(realParent, 'proj');
  mkdirSync(join(linkedRoot, 'bounce'), { recursive: true });
  symlinkSync(realParent, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasedRoot = join(linkedParent, 'proj');
  const hopInCheckout = join(linkedRoot, 'bounce', 'hop-python');
  symlinkSync(baseBin, hopInCheckout, 'file');
  const macBounceVenv = join(realParent, 'mac-bounce-venv');
  mkdirSync(join(macBounceVenv, 'bin'), { recursive: true });
  const macBounceLink = join(macBounceVenv, 'bin', 'python');
  // Point through the symlinked parent alias (`linked-parent/proj/bounce/hop-python`).
  symlinkSync(join(aliasedRoot, 'bounce', 'hop-python'), macBounceLink, 'file');
  writeFileSync(join(macBounceVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle(
    'Mac linked-parent symlink hop through checkout alias',
    aliasedRoot,
    macBounceLink,
    'refused',
  );
  // Exact R11c twin under linked parent: directory link directly inside project pointing outside.
  const macDirHop = join(linkedRoot, 'dir-hop');
  symlinkSync(baseHome, macDirHop, process.platform === 'win32' ? 'junction' : 'dir');
  const macDirBounceVenv = join(realParent, 'mac-dir-bounce-venv');
  mkdirSync(join(macDirBounceVenv, 'bin'), { recursive: true });
  const macDirBounceLink = join(macDirBounceVenv, 'bin', 'python');
  symlinkSync(join(aliasedRoot, 'dir-hop', 'python3.12'), macDirBounceLink, 'file');
  writeFileSync(join(macDirBounceVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle(
    'Mac linked-parent R11c directory link hop inside checkout',
    aliasedRoot,
    macDirBounceLink,
    'refused',
  );
  const macCleanVenv = join(realParent, 'mac-clean-venv');
  mkdirSync(join(macCleanVenv, 'bin'), { recursive: true });
  const macCleanLink = join(linkedParent, 'mac-clean-venv', 'bin', 'python');
  const macCleanCfg = join(linkedParent, 'mac-clean-venv', 'pyvenv.cfg');
  symlinkSync(baseBin, join(macCleanVenv, 'bin', 'python'), 'file');
  writeFileSync(join(macCleanVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle(
    'Mac linked-parent sibling external venv accepted',
    aliasedRoot,
    macCleanLink,
    'accepted',
    [macCleanCfg],
  );

  // P1: symlinked pyvenv.cfg (including shadowing a valid parent pyvenv.cfg).
  const symCfgVenv = join(ext, 'sym-cfg-venv');
  mkdirSync(join(symCfgVenv, 'bin'), { recursive: true });
  const symCfgLink = join(symCfgVenv, 'bin', 'python');
  symlinkSync(baseBin, symCfgLink, 'file');
  writeFileSync(join(symCfgVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  symlinkSync(join(symCfgVenv, 'pyvenv.cfg'), join(symCfgVenv, 'bin', 'pyvenv.cfg'), 'file');
  assertMatchesOracle('P1 symlinked pyvenv.cfg in bin shadows parent', root, symCfgLink, 'refused');

  // P4: symlinked interpreter with pyvenv.cfg missing home.
  const noHomeVenv = join(ext, 'no-home-venv');
  mkdirSync(join(noHomeVenv, 'bin'), { recursive: true });
  const noHomeLink = join(noHomeVenv, 'bin', 'python');
  symlinkSync(baseBin, noHomeLink, 'file');
  writeFileSync(join(noHomeVenv, 'pyvenv.cfg'), 'include-system-site-packages = false\n');
  assertMatchesOracle('P4 symlink pyvenv.cfg without home', root, noHomeLink, 'refused');

  // Defense in depth: external symlink hopping through an intermediate file or directory link inside checkout.
  const bounceHop = join(root, 'hop');
  symlinkSync(baseBin, bounceHop, 'file');
  const bounceVenv = join(ext, 'bounce-venv');
  mkdirSync(join(bounceVenv, 'bin'), { recursive: true });
  const bounceLink = join(bounceVenv, 'bin', 'python');
  symlinkSync(bounceHop, bounceLink, 'file');
  writeFileSync(join(bounceVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R11b file symlink hop inside checkout', root, bounceLink, 'refused');

  // Directory link inside checkout (root/dir-hop -> baseHome) and indirect dir link (ext/to-root -> root).
  const dirHop = join(root, 'dir-hop');
  symlinkSync(baseHome, dirHop, process.platform === 'win32' ? 'junction' : 'dir');
  const dirBounceVenv = join(ext, 'dir-bounce-venv');
  mkdirSync(join(dirBounceVenv, 'bin'), { recursive: true });
  const dirBounceLink = join(dirBounceVenv, 'bin', 'python');
  symlinkSync(join(dirHop, 'python3.12'), dirBounceLink, 'file');
  writeFileSync(join(dirBounceVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle('R11c directory link hop inside checkout', root, dirBounceLink, 'refused');

  const toRootLink = join(ext, 'to-root');
  symlinkSync(root, toRootLink, process.platform === 'win32' ? 'junction' : 'dir');
  const indirectVenv = join(ext, 'indirect-bounce-venv');
  mkdirSync(join(indirectVenv, 'bin'), { recursive: true });
  const indirectLink = join(indirectVenv, 'bin', 'python');
  symlinkSync(join(toRootLink, 'dir-hop', 'python3.12'), indirectLink, 'file');
  writeFileSync(join(indirectVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assertMatchesOracle(
    'R11d indirect directory link hop through checkout',
    root,
    indirectLink,
    'refused',
  );

  // Homebrew-style multi-hop symlink traversing a symlinked directory with relative `..` hops.
  const brewRoot = join(ext, 'homebrew');
  const cellarBin = join(brewRoot, 'Cellar', 'python314', '3.14.0', 'bin');
  const frameworkBin = join(
    brewRoot,
    'Cellar',
    'python314',
    'Frameworks',
    'Python.framework',
    'Versions',
    '3.14',
    'Resources',
    'Python.app',
    'Contents',
    'MacOS',
  );
  mkdirSync(cellarBin, { recursive: true });
  mkdirSync(frameworkBin, { recursive: true });
  mkdirSync(join(brewRoot, 'opt'), { recursive: true });
  const realMachO = join(frameworkBin, 'Python');
  writeFileSync(realMachO, '#!/bin/sh\necho brew\n', { mode: 0o755 });
  symlinkSync(
    '../../Frameworks/Python.framework/Versions/3.14/Resources/Python.app/Contents/MacOS/Python',
    join(cellarBin, 'python3.14'),
    'file',
  );
  symlinkSync(
    join('..', 'Cellar', 'python314', '3.14.0'),
    join(brewRoot, 'opt', 'python@3.14'),
    'dir',
  );
  const brewVenv = join(ext, 'brew-venv');
  mkdirSync(join(brewVenv, 'bin'), { recursive: true });
  const brewVenvBin = join(brewVenv, 'bin', 'python');
  symlinkSync(join(brewRoot, 'opt', 'python@3.14', 'bin', 'python3.14'), brewVenvBin, 'file');
  writeFileSync(
    join(brewVenv, 'pyvenv.cfg'),
    `home = ${join(brewRoot, 'opt', 'python@3.14', 'bin')}\n`,
  );
  assertMatchesOracle(
    'Homebrew-style multi-hop venv through symlinked directory',
    root,
    brewVenvBin,
    'accepted',
  );
});

test('environmentProfileDigest matches the independent oracle across D1-D5', (t) => {
  const dir = makeTempDir(t, 'temrax-pyenv-digest-');
  const env = { PATH: '/usr/bin', LANG: 'C' };
  const binA = join(dir, 'python-a');
  const binB = join(dir, 'python-b');
  const argFile = join(dir, 'arg.js');
  const cfgA = join(dir, 'pyvenv-a.cfg');
  const cfgB = join(dir, 'pyvenv-b.cfg');
  writeFileSync(binA, 'binary-a\n');
  writeFileSync(binB, 'binary-b\n');
  writeFileSync(argFile, 'console.log(1);\n');
  writeFileSync(cfgA, 'home = /usr/bin\n');
  writeFileSync(cfgB, 'home = /opt/python\n');

  const checkEqual = (label: string, tool: ToolCommand) => {
    const tools = new Map([['python', tool]]);
    assert.equal(
      environmentProfileDigest(env, tools),
      oracleProfileDigest(env, tools),
      `${label}: profile digest mismatch`,
    );
    return environmentProfileDigest(env, tools);
  };

  // D1: regular file with omitted vs empty files produces identical digest.
  const d1Omitted = checkEqual('D1 omitted files', { executable: binA, args: [argFile, '--flag'] });
  const d1Empty = checkEqual('D1 empty files', {
    executable: binA,
    args: [argFile, '--flag'],
    files: [],
  });
  assert.equal(d1Omitted, d1Empty);

  // D4: extra files sorted, deduplicated, and overlapping arg file deduplicated.
  const d4One = checkEqual('D4 unsorted + duplicate + arg overlap', {
    executable: binA,
    args: [argFile],
    files: [cfgB, cfgA, cfgA, argFile],
  });
  const d4Two = checkEqual('D4 sorted unique', {
    executable: binA,
    args: [argFile],
    files: [cfgA, cfgB],
  });
  assert.equal(d4One, d4Two);
  assert.notEqual(d4One, d1Omitted);

  // D3 & D4 refusals: directory executable, relative/directory tool.files throw TypeError.
  for (const invalid of [
    { executable: dir, args: [] },
    { executable: binA, args: [], files: ['relative/pyvenv.cfg'] },
    { executable: binA, args: [], files: [dir] },
  ] satisfies ToolCommand[]) {
    const tools = new Map([['python', invalid]]);
    assert.throws(() => environmentProfileDigest(env, tools), TypeError);
    assert.throws(() => oracleToolDigest(invalid), TypeError);
  }

  // D5.5: modifying or deleting a file in tool.files changes digest or throws.
  const beforeEdit = checkEqual('D5.5 before edit', { executable: binA, args: [], files: [cfgA] });
  writeFileSync(cfgA, 'home = /opt/changed\n');
  const afterEdit = checkEqual('D5.5 after edit', { executable: binA, args: [], files: [cfgA] });
  assert.notEqual(afterEdit, beforeEdit);

  if (!canCreateFileSymlinks(dir)) return;

  // D2 & D5.1-D5.5 with symlinks and chains.
  const mid = join(dir, 'mid-link');
  const head = join(dir, 'head-link');
  symlinkSync(binA, mid, 'file');
  symlinkSync(mid, head, 'file');

  const d2Initial = checkEqual('D2 multi-hop symlink', {
    executable: head,
    args: [],
    files: [cfgA],
  });

  // Non-Python tools (`node`, `playwright`, etc.) still refuse symlinked executables as on main.
  for (const nonPythonTool of ['node', 'playwright'] as const) {
    assert.throws(
      () =>
        environmentProfileDigest(env, new Map([[nonPythonTool, { executable: head, args: [] }]])),
      TypeError,
      `symlinked ${nonPythonTool} must be refused`,
    );
  }

  // D5.2: retarget intermediate link.
  rmSync(mid);
  symlinkSync(binB, mid, 'file');
  const d5Intermediate = checkEqual('D5.2 intermediate retarget', {
    executable: head,
    args: [],
    files: [cfgA],
  });
  assert.notEqual(d5Intermediate, d2Initial);

  // D5.3: modify target binary bytes.
  writeFileSync(binB, 'binary-b-modified\n');
  const d5TargetEdit = checkEqual('D5.3 target binary edit', {
    executable: head,
    args: [],
    files: [cfgA],
  });
  assert.notEqual(d5TargetEdit, d5Intermediate);

  // D5.1: retarget head symlink directly.
  rmSync(head);
  symlinkSync(binB, head, 'file');
  const d5HeadRetarget = checkEqual('D5.1 head retarget', {
    executable: head,
    args: [],
    files: [cfgA],
  });
  assert.notEqual(d5HeadRetarget, d5TargetEdit);

  // D5.4: replace symlink with regular file carrying identical bytes.
  rmSync(head);
  writeFileSync(head, 'binary-b-modified\n');
  const d5ReplacedRegular = checkEqual('D5.4 replaced with regular file', {
    executable: head,
    args: [],
    files: [cfgA],
  });
  assert.notEqual(d5ReplacedRegular, d5HeadRetarget);

  // D3 & D5.5: dangling executable symlink, symlink-to-dir executable, and symlink in tool.files throw TypeError.
  const dangling = join(dir, 'dangling');
  symlinkSync(join(dir, 'missing-target'), dangling, 'file');
  const dirLink = join(dir, 'dir-link');
  symlinkSync(dir, dirLink, process.platform === 'win32' ? 'junction' : 'dir');
  const cfgLink = join(dir, 'pyvenv-link.cfg');
  symlinkSync(cfgA, cfgLink, 'file');
  for (const invalid of [
    { executable: dangling, args: [] },
    { executable: dirLink, args: [] },
    { executable: binA, args: [], files: [cfgLink] },
  ] satisfies ToolCommand[]) {
    const tools = new Map([['python', invalid]]);
    assert.throws(() => environmentProfileDigest(env, tools), TypeError);
    assert.throws(() => oracleToolDigest(invalid), TypeError);
  }
});

test('verify plan enforces checkedPythonEnvironment on --python and binds pyvenv.cfg into scaffold', async (t) => {
  const world = verifyWorld(t);
  if (!canCreateFileSymlinks(world.root)) {
    t.skip('host does not allow creating file symlinks');
    return;
  }
  const baseHome = join(world.root, 'ext-base');
  mkdirSync(baseHome, { recursive: true });
  const baseBin = join(baseHome, 'python3');
  writeFileSync(baseBin, 'python-binary', { mode: 0o700 });

  // E1 refusal: symlink inside checkout is refused as invalid_option before planning.
  const localVenv = join(world.repository, '.venv');
  mkdirSync(join(localVenv, 'bin'), { recursive: true });
  const localLink = join(localVenv, 'bin', 'python');
  symlinkSync(baseBin, localLink, 'file');
  writeFileSync(join(localVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);
  assert.equal(
    await run(['verify', 'plan', ...world.shared(), '--python', localLink], world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'invalid_option');
  rmSync(localVenv, { recursive: true, force: true });

  // E1 refusal: external bare symlink without pyvenv.cfg is refused.
  const bareLink = join(world.root, 'bare-python');
  symlinkSync(baseBin, bareLink, 'file');
  assert.equal(
    await run(['verify', 'plan', ...world.shared(), '--python', bareLink], world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'invalid_option');

  // E1 valid counterpart: linked external PEP 405 venv plans, and editing pyvenv.cfg changes scaffold.
  const extVenv = join(world.root, 'ext-venv');
  mkdirSync(join(extVenv, 'bin'), { recursive: true });
  const extLink = join(extVenv, 'bin', 'python');
  const extCfg = join(extVenv, 'pyvenv.cfg');
  symlinkSync(baseBin, extLink, 'file');
  writeFileSync(extCfg, `home = ${baseHome}\n`);
  assert.equal(
    await run(['verify', 'plan', ...world.shared(), '--python', extLink], world.host),
    EXIT.passed,
    world.lines.at(-1),
  );
  const firstScaffold = world.line().scaffold;
  assert.match(firstScaffold, /^[0-9a-f]{64}$/u);

  writeFileSync(extCfg, `home = ${baseHome}\ninclude-system-site-packages = true\n`);
  assert.equal(
    await run(['verify', 'plan', ...world.shared(), '--python', extLink], world.host),
    EXIT.passed,
    world.lines.at(-1),
  );
  assert.notEqual(world.line().scaffold, firstScaffold);

  // E2: verify run --python refusal stops before execution and never discloses sentinel host paths.
  const sentinelDir = join(world.root, 'SECRET-SENTINEL-VENV-PATH');
  mkdirSync(join(sentinelDir, 'bin'), { recursive: true });
  const badSentinelLink = join(sentinelDir, 'bin', 'python');
  symlinkSync(baseBin, badSentinelLink, 'file');
  writeFileSync(join(sentinelDir, 'pyvenv.cfg'), `home = ${world.repository}\n`);
  // P4 command boundaries at verify --python: "home inside", "target inside", and "no home" all refuse
  // as invalid_option before execution and never disclose sentinel host paths.
  const targetInsideDir = join(world.root, 'SECRET-VERIFY-TARGET-INSIDE');
  mkdirSync(join(targetInsideDir, 'bin'), { recursive: true });
  const inCheckoutBin = join(world.repository, 'planted-verify-python');
  writeFileSync(inCheckoutBin, 'planted', { mode: 0o700 });
  const targetInsideLink = join(targetInsideDir, 'bin', 'python');
  symlinkSync(inCheckoutBin, targetInsideLink, 'file');
  writeFileSync(join(targetInsideDir, 'pyvenv.cfg'), `home = ${baseHome}\n`);

  const noHomeDir = join(world.root, 'SECRET-VERIFY-NO-HOME');
  mkdirSync(join(noHomeDir, 'bin'), { recursive: true });
  const noHomeLink = join(noHomeDir, 'bin', 'python');
  symlinkSync(baseBin, noHomeLink, 'file');
  writeFileSync(join(noHomeDir, 'pyvenv.cfg'), 'include-system-site-packages = false\n');

  const noExecHost = {
    ...world.host,
    execution: () => assert.fail('verify run must not start execution on refused --python'),
  };
  for (const [label, candidate, sentinel] of [
    ['home inside', badSentinelLink, 'SECRET-SENTINEL-VENV-PATH'],
    ['target inside', targetInsideLink, 'SECRET-VERIFY-TARGET-INSIDE'],
    ['no home', noHomeLink, 'SECRET-VERIFY-NO-HOME'],
  ] as const) {
    assert.equal(
      await run(['verify', 'run', ...world.shared(), '--python', candidate], noExecHost),
      EXIT.refused,
      label,
    );
    const refusalLine = world.lines.at(-1)!;
    assert.equal(world.line().refusal, 'invalid_option', label);
    assert.match(refusalLine, /python3 -m venv/u, label);
    assert.equal(refusalLine.includes(sentinel), false, label);
    assert.equal(refusalLine.includes(world.repository), false, label);
  }
});

function writePythonStandIn(scriptPath: string, logPath: string): void {
  const quotedLog = `'${logPath.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    scriptPath,
    [
      '#!/bin/sh',
      `printf '%s\\t%s\\t%s\\n' "$0" "$PYTHONDONTWRITEBYTECODE" "$*" >> ${quotedLog}`,
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    --collect-only)',
      "      printf 'tests/test_ok.py::test_ok\\n\\n1 test collected in 0.01s\\n'",
      '      exit 0',
      '      ;;',
      '    --junitxml=*)',
      '      out="${arg#--junitxml=}"',
      '      mkdir -p "$(dirname "$out")"',
      `      printf '%s' '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="1" time="0.01"><testcase classname="tests.test_ok" name="test_ok" time="0.01" /></testsuite></testsuites>' > "$out"`,
      '      exit 0',
      '      ;;',
      '  esac',
      'done',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
}

test('V1.115 F4a: verify sets PYTHONDONTWRITEBYTECODE=1 and -B on built-in python listing and steps without touching node or stepEnvironment', async (t) => {
  const baseEnv = stepEnvironment(process.platform, {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '0',
  });
  assert.ok(baseEnv !== null);
  assert.equal(baseEnv['PYTHONDONTWRITEBYTECODE'], undefined);

  if (process.platform === 'win32') return;

  const pythonFiles = {
    'pyproject.toml': '[project]\nname = "demo"\nversion = "0.0.0"\n',
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
    '.gitignore': '',
  };

  for (const hostOverride of [undefined, '0'] as const) {
    const w = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      },
      pythonFiles,
    );
    const extPyDir = join(w.root, 'ext-python');
    mkdirSync(extPyDir, { recursive: true });
    const fakePython = join(extPyDir, 'fake-python');
    const logPath = join(extPyDir, 'calls.log');
    writePythonStandIn(fakePython, logPath);
    assert.equal(
      await run(['verify', 'run', ...w.shared(), '--python', fakePython], {
        ...w.host,
        environment: { ...w.host.environment, PYTHONDONTWRITEBYTECODE: hostOverride },
      }),
      EXIT.passed,
      w.lines.at(-1),
    );
    const entries = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split('\t'));
    const listingCall = entries.find(([, , args]) => args?.includes('--collect-only'));
    const stepCall = entries.find(([, , args]) => args?.includes('--junitxml='));
    assert.ok(listingCall, `expected listing call (${String(hostOverride)})`);
    assert.ok(stepCall, `expected test step call (${String(hostOverride)})`);
    assert.equal(listingCall[1], '1');
    assert.equal(stepCall[1], '1');
    assert.match(listingCall[2]!, /^-B\b/u);
    assert.match(stepCall[2]!, /^-B\b/u);
  }

  // Twin: built-in node adapter does NOT receive PYTHONDONTWRITEBYTECODE.
  const nodeWorld = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
    },
    {
      'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
      'test/a.test.mjs':
        "import assert from 'node:assert/strict';\nimport test from 'node:test';\ntest('no py bytecode env', () => { assert.equal(process.env.PYTHONDONTWRITEBYTECODE, undefined); });\n",
      '.gitignore': '',
    },
  );
  assert.equal(
    await run(['verify', 'run', ...nodeWorld.shared()], {
      ...nodeWorld.host,
      environment: { ...nodeWorld.host.environment, PYTHONDONTWRITEBYTECODE: '1' },
    }),
    EXIT.passed,
    nodeWorld.lines.at(-1),
  );
});

test(
  'verify run collects and runs plain pytest with the activated Conda interpreter',
  { skip: process.platform === 'win32' },
  async (t) => {
    const world = verifyWorld(
      t,
      {
        schemaVersion: 7,
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
      },
      { 'pytest.ini': '[pytest]\n', 'tests/test_ok.py': 'def test_ok(): pass\n', '.gitignore': '' },
    );
    const prefix = join(world.root, 'trial');
    const log = join(world.root, 'calls.log');
    const python = join(prefix, 'bin', 'python');
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    writePythonStandIn(join(prefix, 'bin', 'python3.13'), log);
    symlinkSync('python3.13', python);
    const host = {
      ...world.host,
      environment: { ...world.host.environment, CONDA_PREFIX: prefix, CONDA_DEFAULT_ENV: 'trial' },
    };
    const verify = () => run(['verify', 'run', ...world.shared()], host);
    assert.equal(await verify(), EXIT.refused);
    assert.match(world.line().message, /conda install pytest/u);
    assert.throws(() => readFileSync(log), { code: 'ENOENT' });
    installFixturePytest(prefix);
    assert.equal(await verify(), EXIT.passed, world.lines.at(-1));
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(calls.some((line) => line.includes('--collect-only')));
    assert.ok(calls.some((line) => line.includes('--junitxml=')));
    assert.ok(calls.every((line) => line.startsWith(python + '\t')));
    const merged = await verifyMerge(
      host,
      { repository: world.repository, git: gitPath() },
      world.base,
      repositoryHead(),
      python,
    );
    assert.equal(merged?.result.verdict, 'passed');
  },
);

test('V1.159: verify run resolves activated VIRTUAL_ENV via shared environmentPython and refuses missing or untrusted Python naming --python', async (t) => {
  if (process.platform === 'win32') return;

  const pythonFiles = {
    'pyproject.toml': '[project]\nname = "demo"\nversion = "0.0.0"\n',
    'tests/test_ok.py': 'def test_ok():\n    assert True\n',
    '.gitignore': '',
  };
  const pythonConfig = {
    schemaVersion: 7,
    evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
  };

  // Green case: activated external linked PEP 405 VIRTUAL_ENV lets verify run succeed WITHOUT --python,
  // preserving the venv launcher path (argv[0]).
  const w = verifyWorld(t, pythonConfig, pythonFiles);
  const extVenv = join(w.root, 'ext-venv');
  const venvBin = join(extVenv, 'bin');
  mkdirSync(venvBin, { recursive: true });
  const venvPython = join(venvBin, 'python');
  const baseHome = join(w.root, 'ext-base-home');
  mkdirSync(baseHome, { recursive: true });
  const baseBin = join(baseHome, 'python3');
  const logPath = join(w.root, 'venv-calls.log');
  writePythonStandIn(baseBin, logPath);
  symlinkSync(baseBin, venvPython, 'file');
  writeFileSync(join(extVenv, 'pyvenv.cfg'), `home = ${baseHome}\n`);

  assert.equal(
    await run(['verify', 'run', ...w.shared()], {
      ...w.host,
      environment: { ...w.host.environment, TEMRAX_PYTHON: undefined, VIRTUAL_ENV: extVenv },
    }),
    EXIT.passed,
    w.lines.at(-1),
  );
  const entries = readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split('\t'));
  assert.ok(entries.length >= 2);
  assert.ok(entries.every(([argv0]) => argv0 === venvPython));

  // P10: TEMRAX_PYTHON resolves when VIRTUAL_ENV is absent, and explicit --python wins over both.
  const temraxDir = join(w.root, 'ext-temrax');
  mkdirSync(temraxDir, { recursive: true });
  const temraxLog = join(w.root, 'temrax-py.log');
  const temraxPy = join(temraxDir, 'python');
  writePythonStandIn(temraxPy, temraxLog);
  assert.equal(
    await run(['verify', 'run', ...w.shared()], {
      ...w.host,
      environment: { ...w.host.environment, VIRTUAL_ENV: undefined, TEMRAX_PYTHON: temraxPy },
    }),
    EXIT.passed,
    w.lines.at(-1),
  );
  assert.ok(readFileSync(temraxLog, 'utf8').includes(temraxPy));

  const explicitDir = join(w.root, 'ext-explicit');
  mkdirSync(explicitDir, { recursive: true });
  const explicitLog = join(w.root, 'explicit-py.log');
  const explicitPy = join(explicitDir, 'python');
  writePythonStandIn(explicitPy, explicitLog);
  assert.equal(
    await run(['verify', 'run', ...w.shared(), '--python', explicitPy], {
      ...w.host,
      environment: { ...w.host.environment, VIRTUAL_ENV: extVenv, TEMRAX_PYTHON: temraxPy },
    }),
    EXIT.passed,
    w.lines.at(-1),
  );
  assert.ok(readFileSync(explicitLog, 'utf8').includes(explicitPy));

  // Red cases: missing VIRTUAL_ENV/TEMRAX_PYTHON refuses with missing_python naming --python,
  // and an unignored in-checkout .venv refuses specifically with python_env_unignored, both
  // before listing/execution and disclosing zero host paths.
  const redWorld = verifyWorld(t, pythonConfig, pythonFiles);
  const localVenv = join(redWorld.repository, '.venv');
  const localBin = join(localVenv, 'bin');
  mkdirSync(localBin, { recursive: true });
  writeFileSync(join(localBin, 'python'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  for (const [label, envPatch, expectedRefusal, expectedMessage] of [
    [
      'no VIRTUAL_ENV or TEMRAX_PYTHON',
      { TEMRAX_PYTHON: undefined, VIRTUAL_ENV: undefined },
      'missing_python',
      /python3? -m venv.*--python/u,
    ],
    [
      'in-checkout unignored VIRTUAL_ENV',
      { TEMRAX_PYTHON: undefined, VIRTUAL_ENV: localVenv },
      'python_env_unignored',
      /committed \.gitignore/u,
    ],
  ] as const) {
    assert.equal(
      await run(['verify', 'run', ...redWorld.shared()], {
        ...redWorld.host,
        environment: { ...redWorld.host.environment, ...envPatch },
      }),
      EXIT.refused,
      label,
    );
    const answer = redWorld.line();
    assert.equal(answer.refusal, expectedRefusal, label);
    assert.match(answer.message, expectedMessage, label);
    assert.equal(String(answer.message).includes(redWorld.repository), false, label);
  }

  // Node project is unaffected even when an invalid in-checkout VIRTUAL_ENV is set in the shell.
  const nodeWorld = verifyWorld(t, {
    schemaVersion: 7,
    evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
  });
  assert.equal(
    await run(['verify', 'run', ...nodeWorld.shared()], {
      ...nodeWorld.host,
      environment: {
        ...nodeWorld.host.environment,
        VIRTUAL_ENV: join(nodeWorld.repository, '.venv'),
      },
    }),
    EXIT.passed,
    nodeWorld.lines.at(-1),
  );
});
