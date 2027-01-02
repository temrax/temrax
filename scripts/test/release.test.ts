// The release path's rules, each with its permitted twin: the workflows refuse untrusted triggers,
// tokens, unpinned actions and write permissions outside the publishing job, and the candidate
// workflow publishes nothing; a final tag publishes only a released version, and a candidate tag
// only where that final tag would; the release set follows the optional platform package, whose
// files must equal the pins; the shipped file list is derived from the sources; a changed tarball,
// a private package or a version npm holds with another digest never reaches npm. Every package
// name, version, digest and file below is invented unless it is read from this repository.
import '../../packages/supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { checkRegistryInstall } from '../release-check/registry.ts';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  KEEPER_RUNTIME,
  KEEPER_SCRIPT,
} from '../../packages/supervisor/src/windows/runtime-pin.ts';
import { zigArchive } from '../linux-keeper.ts';
import { compareDeclarations, copyPackageFiles } from '../build-package.ts';
import { builtTarget } from '../built-package-hooks.ts';
import {
  installedProblems,
  windowsPackages,
  keeperStartProblems,
  missingKeeperProblems,
  parseArguments as parseInstallArguments,
  type DoctorReport,
} from '../release-install.ts';
import {
  checkCandidateWorkflow,
  checkCiWorkflow,
  checkReleaseWorkflow,
  checkWorkflows,
  sharedJobProblems,
} from '../release-workflows.ts';
import {
  BUGS_URL,
  checkCandidateTag,
  checkManifests,
  checkPacked,
  checkReadmeDescriptions,
  checkTag,
  compareFiles,
  digestLines,
  dryRunReport,
  entryLines,
  expectedFiles,
  HOMEPAGE_URL,
  nameState,
  newNamePackages,
  npmQualifies,
  parseArguments,
  parsePart,
  readmeOpeningParagraph,
  suitePartFiles,
  suiteParts,
  suitePartsProblem,
  unloadedPackages,
  pendingPackages,
  packTarball,
  platformContentProblems,
  PLATFORM_PINS,
  preparePlatform,
  publish,
  readRelease,
  readWorkspace,
  registryState,
  releaseSet,
  REPOSITORY_URL,
  setVersion,
  sha512,
  type Manifest,
  type NameState,
  type PackedPackage,
  type PlatformPins,
  type ReleaseManifest,
  type WorkspacePackage,
} from '../release.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = (file: string): string =>
  readFileSync(join(root, '.github/workflows', file), 'utf8');
const releaseYml = workflow('release.yml');
const candidateYml = workflow('release-candidate.yml');
const ciYml = workflow('ci.yml');
const KEEPER = '@temrax/keeper-win32-x64';
const engine = (
  JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Manifest & {
    engines: { node: string };
  }
).engines.node;

function scratch(t: test.TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'temrax-release-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function changed(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), `fixture anchor missing: ${from}`);
  return text.replace(from, to);
}

// ---- Workflows ----

test('the release workflows follow the release rules as committed', () => {
  assert.deepEqual(checkReleaseWorkflow(releaseYml), []);
  assert.deepEqual(checkCandidateWorkflow(candidateYml), []);
  assert.deepEqual(sharedJobProblems(releaseYml, candidateYml), []);
  assert.deepEqual(checkCiWorkflow(ciYml), []);
  assert.deepEqual(checkWorkflows(workflow), []);
});

test('release.yml runs on final tags only and publishes after the suite and the Windows install proof', () => {
  const candidates = changed(releaseYml, "      - '!v*-*'\n", '');
  assert.ok(checkReleaseWorkflow(candidates).some((line) => line.includes('never on a v*-* tag')));
  const unproven = changed(
    releaseYml,
    '    needs: [build, suite, windows-install]',
    '    needs: [build, suite]',
  );
  assert.ok(
    checkReleaseWorkflow(unproven).includes(
      'job publish must need build, suite and windows-install',
    ),
  );
  const noProof = changed(
    releaseYml,
    '          node scripts/release-install.ts --from "$env:RUNNER_TEMP\\release"\n',
    '',
  );
  assert.ok(
    checkReleaseWorkflow(noProof).some((line) =>
      line.includes('must run node scripts/release-install.ts'),
    ),
  );
  const linux = changed(releaseYml, '    runs-on: windows-latest', '    runs-on: ubuntu-latest');
  assert.ok(checkReleaseWorkflow(linux).includes('job windows-install must run on windows-latest'));
  const noSuite = changed(
    releaseYml,
    '        run: node scripts/release.ts suite --from "$RUNNER_TEMP/release" --part "$SUITE_PART/4"\n',
    '        run: echo skipped\n',
  );
  assert.ok(checkReleaseWorkflow(noSuite).some((line) => line.includes('release.ts suite')));
  // Nothing lets publish run after a failed need, or a failed proof count as passed.
  const always = changed(
    releaseYml,
    '    environment: npm-release\n',
    '    environment: npm-release\n    if: always()\n',
  );
  assert.ok(
    checkReleaseWorkflow(always).includes('release.yml must make no job or step conditional'),
  );
  const skipped = changed(
    releaseYml,
    '      - name: Install the tarballs cleanly and start the keeper\n',
    "      - name: Install the tarballs cleanly and start the keeper\n        if: github.ref_name == 'never'\n",
  );
  assert.ok(
    checkReleaseWorkflow(skipped).includes('release.yml must make no job or step conditional'),
  );
  for (const anchor of [
    '    needs: build\n    runs-on: windows-latest\n',
    '      - name: Run the suite against the packed packages\n',
  ]) {
    const lenient = changed(
      releaseYml,
      anchor,
      anchor.replace(/\n$/, '\n') +
        (anchor.startsWith('    needs')
          ? '    continue-on-error: true\n'
          : '        continue-on-error: true\n'),
    );
    assert.ok(
      checkReleaseWorkflow(lenient).includes('release.yml lets a failed step or job pass'),
      anchor,
    );
  }
  const noTagCheck = changed(
    releaseYml,
    'run: node scripts/release.ts check-tag "$GITHUB_REF_NAME"',
    'run: node scripts/release.ts check-candidate "$GITHUB_REF_NAME"',
  );
  assert.ok(
    checkReleaseWorkflow(noTagCheck).includes(
      'job build must check the tag with scripts/release.ts check-tag',
    ),
  );
});

test('Zig tries each mirror once, then the origin, caching only the pinned bytes', async (t) => {
  const cache = mkdtempSync(join(tmpdir(), 'zig-cache-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const good = Buffer.from('expected archive');
  const bad = Buffer.from('wrong archive');
  const digest = createHash('sha256').update(good).digest('hex');
  const seen: [string, number | undefined][] = [];
  const result = await zigArchive('tool.zip', digest, cache, async (url, ms) => {
    seen.push([url, ms]);
    if (seen.length === 1) throw new Error('timeout');
    return seen.length === 2 ? bad : good;
  });
  assert.deepEqual(result, good);
  assert.deepEqual(seen, [
    ['https://pkg.hexops.org/zig/tool.zip?source=temrax', 90000],
    ['https://zig.squirl.dev/tool.zip?source=temrax', 90000],
    ['https://ziglang.org/download/0.15.2/tool.zip', 90000],
  ]);
  let calls = 0;
  const reject = async () => {
    calls++;
    return bad;
  };
  assert.deepEqual(await zigArchive('tool.zip', digest, cache, reject), good);
  assert.equal(calls, 0);
  await assert.rejects(
    zigArchive('other.zip', digest, cache, reject),
    /downloaded archive has digest/,
  );
  assert.equal(calls, 3);
  assert.throws(() => readFileSync(join(cache, 'other.zip')), { code: 'ENOENT' });
  let hits = 0;
  await zigArchive('other.zip', digest, cache, async () => {
    hits++;
    return good;
  });
  assert.equal(hits, 1);
});

test('the Linux and macOS keeper inputs select the packed proof and only a PR can change the version', () => {
  for (const path of [
    'scripts/linux-keeper.ts',
    'scripts/macos-keeper.ts',
    'packages/keeper-darwin-*/**',
    'packages/supervisor/src/darwin/**',
    'packages/supervisor/src/posix/keeper-source.ts',
    'packages/supervisor/src/posix/linux-pins.ts',
    'packages/supervisor/src/posix/compiler.ts',
    'packages/supervisor/test/linux-package.test.ts',
  ])
    assert.ok(candidateYml.split('permissions:')[0]!.includes("      - '" + path + "'"), path);

  const condition = "        if: github.event_name == 'pull_request'\n";
  for (const guard of ['', "        if: github.event_name == 'push'\n"]) {
    const changedGuard = changed(candidateYml, condition, guard);
    assert.ok(checkCandidateWorkflow(changedGuard).some((p) => p.includes('disposable version')));
  }
  const lower = changed(candidateYml, '$GITHUB_RUN_ID.0.0', '0.0.$GITHUB_RUN_ID');
  assert.ok(checkCandidateWorkflow(lower).some((p) => p.includes('disposable version')));
  assert.ok(!releaseYml.includes('release.ts version'));
});

test('the candidate workflow publishes nothing and runs only on rc tags and ready tooling pull requests', () => {
  const refused = (text: string, reason: RegExp) =>
    assert.ok(
      checkCandidateWorkflow(text).some((line) => reason.test(line)),
      `${reason}: ${checkCandidateWorkflow(text).join('; ')}`,
    );
  const token = changed(
    candidateYml,
    '    timeout-minutes: 15\n    permissions:\n      contents: read\n    outputs:',
    '    timeout-minutes: 15\n    permissions:\n      contents: read\n      id-token: write\n    outputs:',
  );
  refused(token, /OIDC token/);
  refused(token, /contents: read and nothing else/);
  refused(
    changed(
      candidateYml,
      '    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    permissions:\n      contents: read\n    outputs:',
      '    runs-on: ubuntu-latest\n    environment: npm-release\n    timeout-minutes: 15\n    permissions:\n      contents: read\n    outputs:',
    ),
    /environment/,
  );
  refused(
    changed(
      candidateYml,
      '--from "$RUNNER_TEMP/release" --dry-run',
      '--from "$RUNNER_TEMP/release"',
    ),
    /publishes|must run/,
  );
  refused(
    changed(
      candidateYml,
      '      - uses: actions/upload-artifact',
      '      - run: npm publish ./x.tgz\n      - uses: actions/upload-artifact',
    ),
    /npm publish/,
  );
  for (const trigger of ['workflow_dispatch', 'pull_request_target', 'workflow_run'])
    refused(changed(candidateYml, 'on:\n  push:\n', `on:\n  ${trigger}:\n  push:\n`), /trigger/);
  refused(changed(candidateYml, "      - 'v*-rc.*'", "      - 'v*'"), /v\*-rc\.\* tags/);
  refused(
    changed(
      candidateYml,
      '  pull_request:\n    types:',
      '  pull_request:\n    branches: [main]\n    types:',
    ),
    /v\*-rc\.\* tags/,
  );
  refused(
    changed(
      candidateYml,
      "    if: github.event_name == 'pull_request' && !github.event.pull_request.draft\n",
      '',
    ),
    /draft/,
  );
  refused(
    changed(
      candidateYml,
      "      - name: Check the candidate tag against the release set\n        if: github.event_name == 'push'\n",
      '      - name: Check the candidate tag against the release set\n',
    ),
    /check-candidate .* on a tag/,
  );
  refused(
    changed(
      candidateYml,
      'run: node scripts/release.ts check-candidate "$GITHUB_REF_NAME"',
      'run: node scripts/release.ts check-tag "$GITHUB_REF_NAME"',
    ),
    /must not accept a final tag/,
  );
  refused(
    changed(
      candidateYml,
      '      contents: read\n    strategy:',
      '      contents: write\n    strategy:',
    ),
    /contents: read and nothing else/,
  );
  refused(
    changed(
      candidateYml,
      "    if: github.event_name == 'push'\n        shell: bash\n        run: git merge-base",
      '    shell: bash\n        run: git merge-base',
    ),
    /merge-base .* on a tag/,
  );
  refused(
    changed(
      candidateYml,
      '    needs: build\n    runs-on: windows-latest\n',
      '    needs: build\n    if: always()\n    runs-on: windows-latest\n',
    ),
    /job windows-install must not have the condition if: always\(\)/,
  );
  refused(
    changed(
      candidateYml,
      '      - name: Run the suite against the packed packages\n',
      '      - name: Run the suite against the packed packages\n        continue-on-error: true\n',
    ),
    /lets a failed step or job pass/,
  );
  // The packed suite and the install proof of a candidate are the release's own jobs.
  const drifted = changed(
    candidateYml,
    'timeout-minutes: 25\n    permissions:\n      contents: read\n    strategy:',
    'timeout-minutes: 30\n    permissions:\n      contents: read\n    strategy:',
  );
  assert.deepEqual(sharedJobProblems(releaseYml, drifted), [
    'job suite differs between release.yml and release-candidate.yml',
  ]);
});

test('the release workflows keep to the plain layout: what a line shows is what it means', () => {
  // Each mutation reads differently to GitHub's YAML than to a line reader; each is refused.
  const cases: [string, string, string, RegExp][] = [
    // A quoted key is still the key `if`: publish after a failed proof.
    [
      'release.yml',
      '    environment: npm-release\n',
      "    environment: npm-release\n    'if': always()\n",
      /neither a plain key nor a list item/,
    ],
    [
      'release.yml',
      '    environment: npm-release\n',
      '    environment: npm-release\n    "if": always()\n',
      /neither a plain key nor a list item/,
    ],
    // An escaped key is `id-token` to YAML.
    [
      'release-candidate.yml',
      '    permissions:\n      contents: read\n    outputs:',
      '    permissions:\n      contents: read\n      "id-\\u0074oken": write\n    outputs:',
      /neither a plain key nor a list item|unreadable permissions entry/,
    ],
    // A value continued on the next line is part of the step name, not a command.
    [
      'release.yml',
      '      - name: Run the suite against the packed packages\n        shell: bash\n        env:\n          SUITE_PART: ${{ matrix.part }}\n        run: node scripts/release.ts suite --from "$RUNNER_TEMP/release" --part "$SUITE_PART/4"\n',
      '      - name: Run the suite against the packed packages\n          node scripts/release.ts suite --from "$RUNNER_TEMP/release" --part "$SUITE_PART/4"\n        shell: bash\n        env:\n          SUITE_PART: ${{ matrix.part }}\n        run: echo skipped\n',
      /neither a plain key nor a list item/,
    ],
    // A comment is no flag: this is a real publication.
    [
      'release-candidate.yml',
      'run: node scripts/release.ts publish --from "$RUNNER_TEMP/release" --dry-run',
      'run: node scripts/release.ts publish --from "$RUNNER_TEMP/release" # --dry-run',
      /a comment after a value/,
    ],
    // Flow mappings, anchors, aliases, tags, folded and double-quoted values.
    [
      'release.yml',
      '    permissions:\n      contents: read\n      id-token: write',
      '    permissions: { contents: read, id-token: write }',
      /not a plain value/,
    ],
    ['release.yml', '      fail-fast: true\n', '      fail-fast: &yes true\n', /not a plain value/],
    [
      'release.yml',
      '      fail-fast: true\n',
      '      fail-fast: !!bool true\n',
      /not a plain value/,
    ],
    [
      'release.yml',
      '        run: node scripts/release-check/registry.ts verify\n',
      '        run: >\n          node scripts/release-check/registry.ts verify\n',
      /not a plain value/,
    ],
    [
      'release.yml',
      '        run: node scripts/release-check/registry.ts verify\n',
      '        run: "node scripts/release-check/registry.ts verify"\n',
      /not a plain value/,
    ],
    [
      'release.yml',
      '    timeout-minutes: 10\n',
      '    timeout-minutes:\t10\n',
      /tab or a line break/,
    ],
  ];
  for (const [file, from, to, reason] of cases) {
    const check = file === 'release.yml' ? checkReleaseWorkflow : checkCandidateWorkflow;
    const problems = check(changed(file === 'release.yml' ? releaseYml : candidateYml, from, to));
    assert.ok(
      problems.some((line) => reason.test(line)),
      `${to}: ${problems.join('; ')}`,
    );
  }
  // Required commands count only as whole command lines, a publication only in its two forms.
  const prefixed = changed(
    releaseYml,
    '        run: node scripts/release.ts suite --from "$RUNNER_TEMP/release" --part "$SUITE_PART/4"\n',
    '        run: node scripts/release.ts suite --from "$RUNNER_TEMP/release" --part "$SUITE_PART/4" || true\n',
  );
  assert.ok(
    checkReleaseWorkflow(prefixed).some((line) =>
      line.startsWith('job suite must run node scripts/release.ts suite'),
    ),
  );
  const hidden = changed(
    candidateYml,
    'run: node scripts/release.ts publish --from "$RUNNER_TEMP/release" --dry-run',
    'run: node scripts/release.ts publish --from "$RUNNER_TEMP/release" --dry-run; node scripts/release.ts publish --from "$RUNNER_TEMP/release"',
  );
  assert.ok(
    checkCandidateWorkflow(hidden).some((line) => line.includes('names a publication other than')),
  );
  // A permissions entry that cannot be read refuses the block instead of ending it.
  const unread = changed(
    releaseYml,
    '      contents: read\n      id-token: write',
    '      contents: read\n      id-token: write\n      actions:  write',
  );
  assert.ok(
    checkReleaseWorkflow(unread).some((line) => line.includes('unreadable permissions entry')),
  );
});

test('the text of both release workflows is pinned: any change needs the checker changed with it', () => {
  assert.deepEqual(checkWorkflows(workflow), []);
  // A step that ends the proof early passes every line rule but not the pin.
  const early = changed(
    releaseYml,
    '          node scripts/release-install.ts --from "$env:RUNNER_TEMP\\release"\n',
    '          exit 0\n          node scripts/release-install.ts --from "$env:RUNNER_TEMP\\release"\n',
  );
  const candidateEarly = changed(
    candidateYml,
    '          node scripts/release-install.ts --from "$env:RUNNER_TEMP\\release"\n',
    '          exit 0\n          node scripts/release-install.ts --from "$env:RUNNER_TEMP\\release"\n',
  );
  assert.deepEqual(checkReleaseWorkflow(early), []);
  const read = (file: string) =>
    file === 'release.yml'
      ? early
      : file === 'release-candidate.yml'
        ? candidateEarly
        : workflow(file);
  const problems = checkWorkflows(read);
  assert.equal(problems.length, 2, problems.join('; '));
  assert.ok(
    problems.every((line) => line.includes('is not the text these rules were checked against')),
  );
  // Line ends do not change the digest.
  const crlf = (file: string) => workflow(file).replaceAll('\n', '\r\n');
  assert.ok(
    !checkWorkflows(crlf).some((line) =>
      line.includes('is not the text these rules were checked against'),
    ),
  );
});

test('the release workflow refuses every untrusted or manual trigger', () => {
  for (const trigger of [
    'pull_request_target',
    'pull_request',
    'workflow_dispatch',
    'workflow_run',
    'issue_comment',
  ]) {
    const text = changed(releaseYml, 'on:\n  push:\n', `on:\n  ${trigger}:\n  push:\n`);
    assert.ok(checkReleaseWorkflow(text).length > 0, trigger);
  }
  const branches = changed(
    releaseYml,
    "    tags:\n      - 'v*'\n",
    '    branches:\n      - main\n',
  );
  assert.ok(checkReleaseWorkflow(branches).some((line) => line.includes('pushed final v* tags')));
});

test('only the publish job may request an OIDC token, in its environment', () => {
  const build = changed(
    releaseYml,
    '    outputs:\n',
    '    permissions:\n      id-token: write\n    outputs:\n',
  );
  assert.ok(checkReleaseWorkflow(build).length > 0);
  const inBuild = changed(
    releaseYml,
    '    timeout-minutes: 15\n    permissions:\n      contents: read\n    outputs:',
    '    timeout-minutes: 15\n    permissions:\n      contents: read\n      id-token: write\n    outputs:',
  );
  assert.ok(checkReleaseWorkflow(inBuild).includes('job build grants id-token: write'));
  const write = changed(
    releaseYml,
    '      contents: read\n      id-token: write',
    '      contents: write\n      id-token: write',
  );
  assert.ok(checkReleaseWorkflow(write).includes('job publish grants contents: write'));
  const top = changed(releaseYml, 'permissions: {}', 'permissions: write-all');
  assert.ok(checkReleaseWorkflow(top).length > 0);
  const noEnvironment = changed(releaseYml, '    environment: npm-release\n', '');
  assert.ok(
    checkReleaseWorkflow(noEnvironment).includes('job publish must run in environment npm-release'),
  );
  const noToken = changed(releaseYml, '      id-token: write\n', '');
  assert.ok(checkReleaseWorkflow(noToken).includes('job publish must request id-token: write'));
});

test('the release workflow refuses tokens, secrets, unpinned actions and other runners', () => {
  const token = changed(
    releaseYml,
    '        run: node scripts/release.ts publish --from "$RUNNER_TEMP/release"\n',
    '        run: node scripts/release.ts publish --from "$RUNNER_TEMP/release"\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n',
  );
  assert.ok(checkReleaseWorkflow(token).some((line) => line.includes('secret')));
  assert.ok(checkReleaseWorkflow(token).some((line) => line.includes('npm token')));
  const unpinned = changed(
    releaseYml,
    'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
    'actions/setup-node@v7',
  );
  assert.ok(checkReleaseWorkflow(unpinned).some((line) => line.includes('not pinned')));
  const runner = releaseYml.replaceAll('runs-on: ubuntu-latest', 'runs-on: ubicloud-standard-2');
  assert.ok(checkReleaseWorkflow(runner).some((line) => line.includes('ubuntu-latest')));
  const tools = changed(
    releaseYml,
    '      - name: Publish the checked tarballs',
    '      - run: pnpm install --frozen-lockfile\n      - name: Publish the checked tarballs',
  );
  assert.ok(
    checkReleaseWorkflow(tools).includes('job publish must not install or run package tools'),
  );
  const event = changed(
    releaseYml,
    'run: node scripts/release-check/registry.ts verify',
    'run: echo ${{ github.event.head_commit.message }}',
  );
  assert.ok(checkReleaseWorkflow(event).some((line) => line.includes('event data')));
});

test('CI never requests an OIDC token, reads a secret or publishes', () => {
  const oidc = changed(
    ciYml,
    '  resources-docker:\n',
    '  resources-docker:\n    permissions:\n      id-token: write\n',
  );
  assert.ok(checkCiWorkflow(oidc).includes('ci.yml requests an OIDC token'));
  // The job `secrets` in a condition is no secret; the secrets context is.
  assert.ok(ciYml.includes("needs.plan.outputs.secrets == 'true'"));
  for (const form of ['${{ secrets.NPM }}', '${{secrets.NPM}}', 'x: secrets.NPM']) {
    const secret = changed(
      ciYml,
      '  resources-docker:\n',
      `  resources-docker:\n    env:\n      T: ${form}\n`,
    );
    assert.ok(checkCiWorkflow(secret).includes('ci.yml uses a secret or token'), form);
  }
  const real = changed(
    ciYml,
    '      - name: Run the resource tests against Docker\n',
    '      - run: node scripts/release.ts publish --from x\n      - name: Run the resource tests against Docker\n',
  );
  assert.ok(checkCiWorkflow(real).includes('ci.yml publishes'));
  // CI has no release job: the tag workflow packs, dry-runs and runs the suite before publishing.
  assert.ok(!/release\.ts (?:pack|suite|publish)/.test(ciYml));
});

// ---- Release set and manifests ----

test('the release set is the CLI and the router with their workspace dependencies, dependencies first', () => {
  const set = releaseSet(readWorkspace(root));
  const names = set.map((entry) => entry.manifest.name);
  for (const name of [
    'temrax',
    '@temrax/router',
    '@temrax/core',
    '@temrax/schema',
    '@temrax/pricing',
    '@temrax/supervisor',
    KEEPER,
  ])
    assert.ok(names.includes(name), name);
  for (const [index, entry] of set.entries())
    for (const field of ['dependencies', 'optionalDependencies'] as const)
      for (const [dependency, spec] of Object.entries(entry.manifest[field] ?? {}))
        if (spec.startsWith('workspace:'))
          assert.ok(
            names.indexOf(dependency) < index,
            `${dependency} before ${entry.manifest.name}`,
          );
  assert.deepEqual(checkManifests(set, engine), []);
});

test('the release set follows an optional platform package that only an optional dependency names', () => {
  const workspace = [
    fixturePackage('cli', { dependencies: { '@temrax/router': 'workspace:0.1.0' } }),
    fixturePackage('router', { dependencies: { '@temrax/supervisor': 'workspace:0.1.0' } }),
    fixturePackage('supervisor', { optionalDependencies: { [KEEPER]: 'workspace:0.1.0' } }),
    keeperFixture(),
    fixturePackage('bench', { dependencies: { temrax: 'workspace:0.1.0' } }),
  ];
  assert.deepEqual(
    releaseSet(workspace).map((entry) => entry.manifest.name),
    [KEEPER, '@temrax/supervisor', '@temrax/router', 'temrax'],
  );
  assert.deepEqual(checkManifests(releaseSet(workspace), engine), []);
  // Without the platform package in the workspace the release set cannot be built.
  assert.throws(
    () => releaseSet(workspace.filter((entry) => entry.manifest.name !== KEEPER)),
    /needs @temrax\/keeper-win32-x64/,
  );
});

function fixturePackage(folder: string, fields: Partial<Manifest> = {}): WorkspacePackage {
  return {
    folder,
    directory: join('fixture', folder),
    manifest: {
      name: folder === 'cli' ? 'temrax' : `@temrax/${folder}`,
      version: '0.1.0',
      description: `Fixture package ${folder} for temrax.`,
      type: 'module',
      license: 'Apache-2.0',
      homepage: HOMEPAGE_URL,
      bugs: { url: BUGS_URL },
      keywords: ['temrax', folder],
      repository: { type: 'git', url: REPOSITORY_URL, directory: `packages/${folder}` },
      engines: { node: engine },
      publishConfig: { access: 'public' },
      ...(folder === 'cli' && { bin: { temrax: './src/main.ts' } }),
      ...fields,
    } as Manifest,
  };
}

/** The platform package as the release needs it: its pinned files for win32 on x64. */
function keeperFixture(fields: Partial<Manifest> = {}): WorkspacePackage {
  return fixturePackage('keeper-win32-x64', {
    os: ['win32'],
    cpu: ['x64'],
    files: ['dist', 'keeper.py', 'runtime'],
    ...fields,
  });
}

test('every shipped manifest carries licence, repository, engines, exact pins and one CLI name', () => {
  const good = [
    fixturePackage('cli'),
    fixturePackage('lantern', {
      dependencies: { 'toy-dep': '1.2.3' },
      optionalDependencies: { [KEEPER]: 'workspace:0.1.0' },
    }),
    keeperFixture(),
  ];
  assert.deepEqual(checkManifests(good, engine), []);
  // An optional platform package must ship with the release.
  assert.ok(
    checkManifests(good.slice(0, 2), engine).includes(
      `@temrax/lantern: ${KEEPER} is not in the release set`,
    ),
  );
  const platformCases: [WorkspacePackage, RegExp][] = [
    [keeperFixture({ files: ['keeper.py', 'runtime'] }), /files must be/],
    [keeperFixture({ files: ['dist', 'keeper.py', 'runtime', 'extra.txt'] }), /files must be/],
    [keeperFixture({ os: ['linux'] }), /os must be \["win32"\]/],
    [keeperFixture({ os: undefined }), /os must be/],
    [keeperFixture({ cpu: ['arm64'] }), /cpu must be \["x64"\]/],
    [keeperFixture({ dependencies: { 'toy-dep': '1.2.3' } }), /no dependencies/],
    [keeperFixture({ publishConfig: {} }), /access/],
    [keeperFixture({ version: '0.0.0' }), /more than one version/],
    [
      {
        ...keeperFixture(),
        manifest: { ...keeperFixture().manifest, name: '@temrax/keeper-linux-x64' },
      },
      /without pins/,
    ],
  ];
  for (const [platform, reason] of platformCases) {
    const problems = checkManifests([fixturePackage('cli'), platform], engine);
    assert.ok(
      problems.some((line) => reason.test(line)),
      `${JSON.stringify(platform.manifest)}: ${problems.join('; ')}`,
    );
  }
  const cases: [Partial<Manifest>, RegExp][] = [
    [{ description: undefined }, /description/],
    [{ description: '' }, /description/],
    [{ description: ' Leading space.' }, /single trimmed line/],
    [{ description: 'Trailing space. ' }, /single trimmed line/],
    [{ description: 'Line one.\nLine two.' }, /single trimmed line/],
    [{ description: 'a'.repeat(201) }, /at most 200 characters/],
    [{ description: 'Internal helper (REQ-CORE-001) for temrax.' }, /workshop/],
    [{ description: 'Shared kernel (Claim 5) for temrax.' }, /workshop/],
    [{ description: 'Windows helper (record 0017) for temrax.' }, /workshop/],
    [{ homepage: undefined }, /homepage/],
    [{ homepage: 'https://example.com/' }, /homepage/],
    [{ bugs: undefined }, /bugs\.url/],
    [{ bugs: { url: 'https://example.com/issues' } }, /bugs\.url/],
    [{ keywords: undefined }, /keywords/],
    [{ keywords: [] }, /keywords/],
    [{ keywords: ['temrax', 'temrax'] }, /keywords/],
    [{ keywords: ['Bad Keyword'] }, /keywords/],
    [{ license: 'MIT' }, /license/],
    [
      {
        repository: {
          type: 'git',
          url: 'git+https://github.com/someone/fork.git',
          directory: 'packages/lantern',
        },
      },
      /repository/,
    ],
    [
      {
        repository: {
          type: 'git',
          url: REPOSITORY_URL,
          directory: 'packages/other',
        },
      },
      /repository/,
    ],
    [{ engines: { node: '>=20' } }, /engines/],
    [{ publishConfig: {} }, /access/],
    [{ dependencies: { 'toy-dep': '^1.2.3' } }, /exact version/],
    [{ dependencies: { typescript: '5.9.3' } }, /core dependency/],
    [{ peerDependencies: { 'toy-dep': '1.2.3' } }, /peerDependencies/],
    [{ optionalDependencies: { 'toy-dep': '1.2.3' } }, /optional dependency/],
    [{ optionalDependencies: { '@temrax/keeper-win32-x64': '0.0.0' } }, /optional dependency/],
    [
      { optionalDependencies: { '@temrax/keeper-win32-x64': 'workspace:0.0.9' } },
      /optional dependency/,
    ],
    [{ optionalDependencies: { '@temrax/router': 'workspace:0.0.0' } }, /optional dependency/],
    [{ bin: { lantern: './src/main.ts' } }, /binaries/],
    [{ version: '0.2.0' }, /more than one version/],
  ];
  for (const [fields, reason] of cases) {
    const problems = checkManifests(
      [fixturePackage('cli'), fixturePackage('lantern', fields)],
      engine,
    );
    assert.ok(
      problems.some((line) => reason.test(line)),
      `${JSON.stringify(fields)}: ${problems.join('; ')}`,
    );
  }
  const pinned = checkManifests(
    [
      fixturePackage('cli'),
      fixturePackage('lantern', { dependencies: { temrax: 'workspace:0.0.9' } }),
    ],
    engine,
  );
  assert.ok(pinned.some((line) => line.includes('workspace:0.1.0')));
});

test('readmeOpeningParagraph and checkReadmeDescriptions match a package description to its README', (t) => {
  assert.equal(
    readmeOpeningParagraph(
      '**Agents build. Evidence decides.**\n\nTemrax is an open-source, provider-neutral CLI for verifiable agentic software delivery.\n\nSecond paragraph.\n',
    ),
    'Temrax is an open-source, provider-neutral CLI for verifiable agentic software delivery.',
  );
  assert.equal(
    readmeOpeningParagraph(
      '# @temrax/runner-node\n\nNode.js built-in test runner plugin (`node --test`) for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**\n',
    ),
    'Node.js built-in test runner plugin (node --test) for temrax. Install temrax, not this package directly.',
  );
  assert.equal(readmeOpeningParagraph('# Heading only\n\n**Tagline only**\n'), null);

  const rootDir = scratch(t);
  const okDir = join(rootDir, 'ok');
  const mismatchDir = join(rootDir, 'mismatch');
  const missingDir = join(rootDir, 'missing');
  const headingOnlyDir = join(rootDir, 'heading-only');
  for (const dir of [okDir, mismatchDir, missingDir, headingOnlyDir])
    mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(okDir, 'README.md'),
    '# @temrax/ok\n\nNode.js helper for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**\n',
  );
  writeFileSync(
    join(mismatchDir, 'README.md'),
    '# @temrax/mismatch\n\nDifferent opening text for temrax.\n',
  );
  writeFileSync(join(headingOnlyDir, 'README.md'), '# @temrax/heading-only\n');

  const okPkg: WorkspacePackage = {
    ...fixturePackage('ok', { description: 'Node.js helper for temrax.' }),
    directory: okDir,
  };
  assert.deepEqual(checkReadmeDescriptions([okPkg]), []);

  const mismatchPkg: WorkspacePackage = {
    ...fixturePackage('mismatch', { description: 'Old description for temrax.' }),
    directory: mismatchDir,
  };
  assert.deepEqual(checkReadmeDescriptions([mismatchPkg]), [
    '@temrax/mismatch: description must match the opening of README.md',
  ]);

  const missingPkg: WorkspacePackage = {
    ...fixturePackage('missing', { description: 'Missing README package for temrax.' }),
    directory: missingDir,
  };
  assert.deepEqual(checkReadmeDescriptions([missingPkg]), ['@temrax/missing: missing README.md']);

  const headingOnlyPkg: WorkspacePackage = {
    ...fixturePackage('heading-only', { description: 'Heading only package for temrax.' }),
    directory: headingOnlyDir,
  };
  assert.deepEqual(checkReadmeDescriptions([headingOnlyPkg]), [
    '@temrax/heading-only: README.md has no opening paragraph',
  ]);
  assert.deepEqual(checkReadmeDescriptions(releaseSet(readWorkspace(root))), []);
});

// ---- Tags ----

test('a release tag publishes only a final version that the release set and changelog carry', () => {
  const set = [fixturePackage('cli'), fixturePackage('lantern')];
  const changelog = '# Changelog\n\n## 0.1.0\n\n- First release.\n';
  assert.deepEqual(checkTag('v0.1.0', set, changelog), []);
  assert.deepEqual(checkTag('v0.1.0', set, '## [0.1.0] - 2027-01-01\n'), []);
  for (const tag of [
    'v0.1.0-rc.1',
    '0.1.0',
    'v01.0.0',
    'refs/tags/v0.1.0',
    'v0.1',
    'v0.1.0 ',
    'v0.1.0\n',
  ])
    assert.ok(checkTag(tag, set, changelog).length > 0, JSON.stringify(tag));
  assert.ok(checkTag('v0.2.0', set, '## 0.2.0\n').some((line) => line.includes('not 0.2.0')));
  assert.ok(checkTag('v0.1.0', set, '## 0.1.1\n').some((line) => line.includes('CHANGELOG')));
  const hidden = [fixturePackage('cli'), fixturePackage('lantern', { private: true })];
  assert.ok(checkTag('v0.1.0', hidden, changelog).some((line) => line.includes('private')));
});

test('a release-candidate tag is accepted only where its final tag would be, and only as a candidate', () => {
  const set = [fixturePackage('cli'), fixturePackage('lantern')];
  const changelog = '# Changelog\n\n## 0.1.0\n\n- First release.\n';
  for (const tag of ['v0.1.0-rc.1', 'v0.1.0-rc.12'])
    assert.deepEqual(checkCandidateTag(tag, set, changelog), [], tag);
  for (const tag of [
    'v0.1.0',
    'v0.1.0-rc.0',
    'v0.1.0-rc.01',
    'v0.1.0-rc',
    'v0.1.0-rc.',
    'v0.1.0-beta.1',
    'v0.1.0-rc.1.1',
    'v0.1.0-RC.1',
    '0.1.0-rc.1',
    'refs/tags/v0.1.0-rc.1',
    'v0.1.0-rc.1 ',
    'v0.1.0-rc.1\n',
  ])
    assert.ok(
      checkCandidateTag(tag, set, changelog).some((line) =>
        line.includes('not a release-candidate tag'),
      ),
      JSON.stringify(tag),
    );
  // The final tag's rules hold for its candidate: version, private packages, changelog.
  assert.ok(
    checkCandidateTag('v0.2.0-rc.1', set, '## 0.2.0\n').some((line) => line.includes('not 0.2.0')),
  );
  assert.ok(
    checkCandidateTag('v0.1.0-rc.1', set, '## 0.1.1\n').some((line) => line.includes('CHANGELOG')),
  );
  const hidden = [fixturePackage('cli'), fixturePackage('lantern', { private: true })];
  assert.ok(
    checkCandidateTag('v0.1.0-rc.1', hidden, changelog).some((line) => line.includes('private')),
  );
  // The workspace as it stands is no candidate either.
  const workspace = releaseSet(readWorkspace(root));
  const current = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.ok(checkCandidateTag('v0.0.0-rc.1', workspace, current).length > 0);
  assert.ok(checkCandidateTag('v0.1.0-rc.1', workspace, current).length > 0);
});

test('no tag other than the version of the release set publishes the workspace', () => {
  const set = releaseSet(readWorkspace(root));
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const version = set[0]?.manifest.version as string;
  // One lockstep version, no private package, and no package outside the set is in it.
  assert.ok(set.every(({ manifest }) => manifest.version === version && manifest.private !== true));
  assert.ok(set.every(({ manifest }) => !/bench|suite-format/.test(manifest.name)));
  const problems = checkTag('v0.0.0', set, changelog);
  assert.ok(problems.includes('0.0.0 is the unreleased workspace version'));
  assert.ok(problems.some((line) => line.includes('not 0.0.0')));
  assert.ok(checkTag('v999.0.0', set, changelog).length > 0);
});

// ---- Shipped files ----

function sourcePackage(t: test.TestContext): WorkspacePackage {
  const directory = join(scratch(t), 'lantern');
  mkdirSync(join(directory, 'src/inner'), { recursive: true });
  writeFileSync(join(directory, 'src/index.ts'), 'export const a = 1;\n');
  writeFileSync(join(directory, 'src/inner/wick.ts'), 'export const b = 2;\n');
  writeFileSync(join(directory, 'src/inner/shape.d.ts'), 'export type C = 3;\n');
  writeFileSync(join(directory, 'README.md'), '# Lantern\n');
  writeFileSync(join(directory, 'helper.js'), 'export {};\n');
  const manifest = fixturePackage('lantern', {
    exports: { '.': './src/index.ts', './data.json': './data.json' },
    files: ['dist', 'helper.js'],
    publishConfig: {
      access: 'public',
      exports: {
        '.': { types: './dist/src/index.d.ts', default: './dist/src/index.js' },
        './data.json': './dist/data.json',
      },
    },
  }).manifest;
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
  return { folder: 'lantern', directory, manifest };
}

const EXPECTED = [
  'README.md',
  'dist/LICENSE',
  'dist/NOTICE',
  'dist/data.json',
  'dist/src/index.d.ts',
  'dist/src/index.js',
  'dist/src/inner/wick.d.ts',
  'dist/src/inner/wick.js',
  'helper.js',
  'package.json',
];

function packedCopy(
  t: test.TestContext,
  source: WorkspacePackage,
  files: readonly string[],
): string {
  const directory = join(scratch(t), 'package');
  for (const file of files) {
    mkdirSync(join(directory, file, '..'), { recursive: true });
    writeFileSync(join(directory, file), file.endsWith('.json') ? '{}' : 'export {};\n');
  }
  const { exports: _source, publishConfig, ...rest } = source.manifest;
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ ...rest, exports: publishConfig?.exports }),
  );
  return directory;
}

test('each macOS package requires the right architecture and the pinned executable alone', (t) => {
  for (const cpu of ['arm64', 'x64']) {
    const source = {
      ...fixturePackage('keeper-darwin-' + cpu, { os: ['darwin'], cpu: [cpu], files: ['dist'] }),
      directory: scratch(t),
    };
    const { manifest } = source;
    const name = manifest.name;
    assert.deepEqual(PLATFORM_PINS.get(name), { darwin: cpu });
    assert.deepEqual(checkManifests([fixturePackage('cli'), source], engine), []);
    const files = ['dist/LICENSE', 'dist/NOTICE', 'dist/keeper', 'package.json'];
    assert.deepEqual(expectedFiles(source.directory, manifest), files);
    const folder = packedCopy(t, source, files);
    const problems = () => checkPacked(folder, source, manifest.version);
    assert.deepEqual(problems(), [name + ': changed dist/keeper']);
    const other = cpu === 'arm64' ? 'x64' : 'arm64';
    writeFileSync(
      join(folder, 'package.json'),
      JSON.stringify({ ...manifest, os: ['linux'], cpu: [other] }),
    );
    assert.ok(problems().includes(name + ': cpu must be ["' + cpu + '"]'));
    assert.ok(problems().includes(name + ': os must be ["darwin"]'));
    rmSync(join(folder, 'dist/keeper'));
    assert.ok(problems().includes(name + ': missing dist/keeper'));
    writeFileSync(join(folder, 'dist/keeper.c'), 'source');
    assert.ok(problems().includes(name + ': unexpected dist/keeper.c'));
  }
});

test('only the Windows keeper is an explicit installation root and its twin has no keeper', () => {
  const cli = packedEntry('temrax', 'a');
  const win = packedEntry(KEEPER, 'b');
  const mac = [
    packedEntry('@temrax/keeper-darwin-arm64', 'c'),
    packedEntry('@temrax/keeper-darwin-x64', 'd'),
  ];
  assert.deepEqual(windowsPackages([win, ...mac, cli]), { withKeeper: [win, cli], without: [cli] });
});

test('a supervisor tarball needs each Linux target and its pinned bytes', (t) => {
  const fixture = sourcePackage(t);
  const source = {
    ...fixture,
    manifest: { ...fixture.manifest, name: '@temrax/supervisor' },
  };
  const targets = ['dist/keeper-linux-x64', 'dist/keeper-linux-arm64'];
  const files = [...EXPECTED, ...targets];
  assert.deepEqual(expectedFiles(source.directory, source.manifest), files.sort());
  const folder = packedCopy(t, source, files);
  for (const target of targets) {
    const changed = checkPacked(folder, source, '0.1.0');
    assert.ok(changed.includes('missing or changed ' + target.slice('dist/'.length)));
    rmSync(join(folder, target));
    assert.ok(
      checkPacked(folder, source, '0.1.0').includes('@temrax/supervisor: missing ' + target),
    );
  }
});

test('the release expects every file the CLI build copies and no other scripts', (t) => {
  const directory = join(scratch(t), 'cli');
  const output = join(directory, 'dist');
  mkdirSync(join(directory, 'src/ui/page'), { recursive: true });
  for (const file of ['ui/page/index.html', 'conda-owner.js', 'unrelated.js'])
    writeFileSync(join(directory, 'src', file), 'fixture');
  copyPackageFiles(directory, output);
  const copied = readdirSync(output, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/'));
  assert.ok(copied.includes('dist/src/conda-owner.js'));
  assert.ok(!copied.includes('dist/src/unrelated.js'));
  const expected = expectedFiles(directory, fixturePackage('cli').manifest);
  assert.deepEqual(compareFiles(['package.json', ...copied], expected), []);
});

test('the shipped file list is derived from the sources, and the packed list must equal it', (t) => {
  const source = sourcePackage(t);
  assert.deepEqual(expectedFiles(source.directory, source.manifest), EXPECTED);
  assert.deepEqual(compareFiles(EXPECTED, EXPECTED), []);
  assert.deepEqual(checkPacked(packedCopy(t, source, EXPECTED), source, '0.1.0'), []);
  for (const extra of [
    'dist/src/index.ts',
    'src/index.ts',
    'dist/src/index.js.map',
    '.env',
    'test/a.test.ts',
  ])
    assert.ok(
      checkPacked(packedCopy(t, source, [...EXPECTED, extra]), source, '0.1.0').includes(
        `@temrax/lantern: unexpected ${extra}`,
      ),
      extra,
    );
  const missing = EXPECTED.filter((file) => file !== 'dist/src/inner/wick.d.ts');
  assert.ok(
    checkPacked(packedCopy(t, source, missing), source, '0.1.0').includes(
      '@temrax/lantern: missing dist/src/inner/wick.d.ts',
    ),
  );
  assert.ok(
    checkPacked(packedCopy(t, source, EXPECTED), source, '0.2.0').some((line) =>
      line.includes('packed manifest'),
    ),
  );
  for (const [override, label] of [
    [{ description: 'Changed description.' }, 'packed description'],
    [{ homepage: 'https://example.com/' }, 'packed homepage'],
    [{ bugs: { url: 'https://example.com/issues' } }, 'packed bugs.url'],
    [{ keywords: ['temrax'] }, 'packed keywords'],
  ] as const) {
    const dir = packedCopy(t, source, EXPECTED);
    const current = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...current, ...override }));
    assert.ok(
      checkPacked(dir, source, '0.1.0').some((line) => line.includes(label)),
      label,
    );
  }
});

test('a packed package lists the ordinary and optional dependencies of its source, unpinned from the workspace', (t) => {
  const source = sourcePackage(t);
  const withOptional: WorkspacePackage = {
    ...source,
    manifest: { ...source.manifest, optionalDependencies: { [KEEPER]: 'workspace:0.1.0' } },
  };
  const write = (optional: Record<string, string> | undefined) => {
    const directory = packedCopy(t, withOptional, EXPECTED);
    const packed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ ...packed, optionalDependencies: optional }),
    );
    return directory;
  };
  assert.deepEqual(checkPacked(write({ [KEEPER]: '0.1.0' }), withOptional, '0.1.0'), []);
  // A shipped package runs nothing on install; a build script that npm never runs there is kept.
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) {
    const directory = write({ [KEEPER]: '0.1.0' });
    const packed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ ...packed, scripts: { prepack: 'build', [script]: 'node x.js' } }),
    );
    assert.ok(
      checkPacked(directory, withOptional, '0.1.0').includes(
        `@temrax/lantern: packed manifest runs the ${script} script on install`,
      ),
      script,
    );
  }
  const prepackOnly = write({ [KEEPER]: '0.1.0' });
  const kept = JSON.parse(readFileSync(join(prepackOnly, 'package.json'), 'utf8'));
  writeFileSync(
    join(prepackOnly, 'package.json'),
    JSON.stringify({ ...kept, scripts: { prepack: 'build' } }),
  );
  assert.deepEqual(checkPacked(prepackOnly, withOptional, '0.1.0'), []);
  for (const [optional, line] of [
    [undefined, `@temrax/lantern: packed optionalDependencies ${KEEPER} is missing`],
    [
      { [KEEPER]: 'workspace:0.1.0' },
      `@temrax/lantern: packed optionalDependencies ${KEEPER} is workspace:0.1.0`,
    ],
    [
      { [KEEPER]: '0.1.0', 'toy-dep': '1.2.3' },
      '@temrax/lantern: packed optionalDependencies toy-dep is 1.2.3',
    ],
  ] as const)
    assert.ok(checkPacked(write(optional), withOptional, '0.1.0').includes(line), line);
});

test('an export of package.json is shipped; any other export outside dist and files is refused', (t) => {
  const source = sourcePackage(t);
  const exporting = (target: string): WorkspacePackage => ({
    ...source,
    manifest: {
      ...source.manifest,
      exports: { './package.json': target },
      publishConfig: { access: 'public', exports: { './package.json': target } },
    },
  });
  const files = EXPECTED.filter((file) => file !== 'dist/data.json');
  const manifestOnly = exporting('./package.json');
  assert.deepEqual(checkPacked(packedCopy(t, manifestOnly, files), manifestOnly, '0.1.0'), []);
  const other = exporting('./README.md');
  assert.ok(
    checkPacked(packedCopy(t, other, files), other, '0.1.0').includes(
      '@temrax/lantern: export ./package.json points outside the shipped files: ./README.md',
    ),
  );
});

test('the platform package ships its licence files, the keeper script and exactly the pinned runtime files', () => {
  const directory = join(root, 'packages/keeper-win32-x64');
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as Manifest;
  const runtime = expectedFiles(directory, manifest).filter((name) => name.startsWith('runtime/'));
  assert.equal(runtime.length, 33);
  for (const name of [
    '_hashlib.pyd',
    '_ssl.pyd',
    'libcrypto-3.dll',
    'libssl-3.dll',
    '_sqlite3.pyd',
    'sqlite3.dll',
  ])
    assert.ok(!runtime.includes('runtime/' + name));
  assert.deepEqual(PLATFORM_PINS.get(KEEPER), { script: KEEPER_SCRIPT, runtime: KEEPER_RUNTIME });
  assert.deepEqual(
    expectedFiles(directory, manifest),
    [
      'README.md',
      'dist/LICENSE',
      'dist/NOTICE',
      'dist/THIRD-PARTY-NOTICES.txt',
      'keeper.py',
      'package.json',
      ...KEEPER_RUNTIME.files.map((file) => `runtime/${file.name}`),
    ].sort(),
  );
});

/** Invented pins over invented bytes: a script and two runtime files. */
function inventedPlatform(t: test.TestContext): { folder: string; pins: PlatformPins } {
  const folder = join(scratch(t), 'keeper');
  mkdirSync(join(folder, 'runtime'), { recursive: true });
  const pinned = (path: string, text: string) => {
    writeFileSync(join(folder, path), text);
    return {
      name: path.split('/').at(-1) as string,
      sha256: createHash('sha256').update(text).digest('hex'),
      size: text.length,
    };
  };
  const script = pinned('keeper.py', '# an invented keeper\n');
  const files = [pinned('runtime/a.dll', 'invented a'), pinned('runtime/b.pyd', 'invented b')];
  return {
    folder,
    pins: {
      script,
      runtime: {
        version: '0.0.1',
        archive: {
          name: 'invented.zip',
          url: 'https://archive.invalid/invented.zip',
          sha256: '0'.repeat(64),
        },
        files,
      },
    },
  };
}

test('the Windows tarball ships both notices and a missing supplement fails the package check', async (t) => {
  const source = readWorkspace(root).find((entry) => entry.manifest.name === KEEPER);
  assert.ok(source);
  const { folder, pins } = inventedPlatform(t);
  const supplement = 'THIRD-PARTY-NOTICES.txt';
  for (const name of ['package.json', supplement])
    writeFileSync(join(folder, name), readFileSync(join(source.directory, name)));
  const entry = { ...source, directory: folder };
  await preparePlatform(entry, pins, () => assert.fail('unexpected macOS build'));
  const { extracted } = packTarball(entry, scratch(t), scratch(t));
  const dist = join(extracted, 'dist');
  assert.match(
    readFileSync(join(dist, 'NOTICE'), 'utf8'),
    /See runtime\/LICENSE\.txt and dist\/THIRD-PARTY-NOTICES\.txt for the applicable terms\./,
  );
  const file = join(dist, supplement);
  const text = readFileSync(file, 'utf8');
  assert.equal(text, readFileSync(join(source.directory, supplement), 'utf8'));
  assert.match(text, /D3 7\.8\.5 \(ISC\)\nCopyright 2010-2023 Mike Bostock\n\nPermission to use/);
  // The invented runtime has its own pins. Check the two notices independently of those bytes.
  const notices = () =>
    checkPacked(extracted, entry, entry.manifest.version).filter((line) => line.includes('NOTICE'));
  assert.deepEqual(notices(), []);
  rmSync(file);
  assert.deepEqual(notices(), [KEEPER + ': missing dist/THIRD-PARTY-NOTICES.txt']);
});

test('a platform package passes only with every runtime file and the script byte-equal to their pins', (t) => {
  const { folder, pins } = inventedPlatform(t);
  assert.deepEqual(platformContentProblems(folder, pins), []);
  writeFileSync(join(folder, 'runtime/a.dll'), 'invented A');
  writeFileSync(join(folder, 'runtime/c.exe'), 'not pinned');
  rmSync(join(folder, 'runtime/b.pyd'));
  writeFileSync(join(folder, 'keeper.py'), '# another keeper\n');
  assert.deepEqual(platformContentProblems(folder, pins), [
    'changed keeper.py',
    'changed runtime/a.dll',
    'missing runtime/b.pyd',
    'unexpected runtime/c.exe',
  ]);
  rmSync(join(folder, 'runtime'), { recursive: true });
  rmSync(join(folder, 'keeper.py'));
  assert.deepEqual(platformContentProblems(folder, pins), ['missing keeper.py', 'missing runtime']);
  // A folder in place of a pinned file is irregular, never read.
  const second = inventedPlatform(t);
  rmSync(join(second.folder, 'runtime/a.dll'));
  mkdirSync(join(second.folder, 'runtime/a.dll'));
  assert.deepEqual(platformContentProblems(second.folder, second.pins), [
    'irregular runtime/a.dll',
  ]);
});

test('the packed CLI ships a node binary named temrax', (t) => {
  const directory = join(scratch(t), 'cli');
  mkdirSync(join(directory, 'src'), { recursive: true });
  writeFileSync(join(directory, 'src/main.ts'), '#!/usr/bin/env node\nexport {};\n');
  const manifest = fixturePackage('cli', { files: ['dist'] }).manifest;
  const source = { folder: 'cli', directory, manifest };
  const files = [
    'dist/LICENSE',
    'dist/NOTICE',
    'dist/src/conda-owner.js',
    'dist/src/main.d.ts',
    'dist/src/main.js',
    'package.json',
  ];
  const packed = join(scratch(t), 'package');
  for (const file of files) {
    mkdirSync(join(packed, file, '..'), { recursive: true });
    writeFileSync(join(packed, file), '#!/usr/bin/env node\nexport {};\n');
  }
  const write = (bin: unknown) =>
    writeFileSync(
      join(packed, 'package.json'),
      JSON.stringify({
        name: 'temrax',
        version: '0.1.0',
        description: manifest.description,
        homepage: manifest.homepage,
        bugs: manifest.bugs,
        keywords: manifest.keywords,
        bin,
      }),
    );
  write({ temrax: './dist/src/main.js' });
  assert.deepEqual(checkPacked(packed, source, '0.1.0'), []);
  write({ temrax: './src/main.ts' });
  assert.ok(checkPacked(packed, source, '0.1.0').some((line) => line.includes('bin temrax')));
  write({ temrax: './dist/src/main.js' });
  writeFileSync(join(packed, 'dist/src/main.js'), 'export {};\n');
  assert.ok(checkPacked(packed, source, '0.1.0').some((line) => line.includes('shebang')));
});

// ---- Tarballs before npm ----

function release(t: test.TestContext, privateFlag = false): string {
  const from = scratch(t);
  mkdirSync(join(from, 'tarballs'));
  const tarball = join(from, 'tarballs', 'temrax-lantern-0.1.0.tgz');
  writeFileSync(tarball, 'invented tarball bytes');
  writeFileSync(
    join(from, 'release.json'),
    JSON.stringify({
      format: 1,
      packages: [
        {
          folder: 'lantern',
          name: '@temrax/lantern',
          version: '0.1.0',
          private: privateFlag,
          tarball: 'temrax-lantern-0.1.0.tgz',
          sha512: sha512(tarball),
          files: ['package.json'],
          entries: [],
        },
      ],
    }),
  );
  return from;
}

test('a tarball that differs from release.json never reaches npm', (t) => {
  assert.equal(readRelease(release(t)).packages.length, 1);
  const changedBytes = release(t);
  writeFileSync(join(changedBytes, 'tarballs/temrax-lantern-0.1.0.tgz'), 'invented tarball bytez');
  assert.throws(() => readRelease(changedBytes), /differs from release.json/);
  const extra = release(t);
  writeFileSync(join(extra, 'tarballs/other-0.1.0.tgz'), 'x');
  assert.throws(() => readRelease(extra), /does not list/);
  const renamed = release(t);
  const manifest = JSON.parse(readFileSync(join(renamed, 'release.json'), 'utf8'));
  manifest.packages[0].tarball = '..\\temrax-lantern-0.1.0.tgz';
  writeFileSync(join(renamed, 'release.json'), JSON.stringify(manifest));
  assert.throws(() => readRelease(renamed), /unexpected tarball/);
});

test('a private package is refused before npm runs', (t) => {
  assert.throws(() => publish(release(t, true), false), /Private packages are never published/);
});

test("npm's registry answer is read as published, unpublished or refused", () => {
  const integrity = 'sha512-' + 'A'.repeat(86) + '==';
  const answer = (status: number | null, stdout: string, stderr = '') => ({
    status,
    stdout,
    stderr,
  });
  assert.deepEqual(registryState(answer(0, JSON.stringify(integrity) + '\n')), {
    published: true,
    integrity,
  });
  // The name exists, the version does not: npm prints nothing.
  assert.deepEqual(registryState(answer(0, '')), { published: false });
  assert.deepEqual(registryState(answer(0, '\n')), { published: false });
  // The name does not exist: npm's E404, as JSON on stdout or as its error line on stderr.
  assert.deepEqual(
    registryState(answer(1, JSON.stringify({ error: { code: 'E404', summary: 'Not Found' } }))),
    { published: false },
  );
  assert.deepEqual(registryState(answer(1, '', 'npm error code E404\nnpm error 404 Not Found\n')), {
    published: false,
  });
  assert.deepEqual(registryState(answer(1, '', 'npm ERR! code E404\n')), { published: false });
  assert.deepEqual(registryState(answer(1, '', 'npm error code E404 \r\n')), { published: false });
  assert.deepEqual(
    registryState(
      answer(
        1,
        JSON.stringify({ error: { code: 'E404', summary: 'Not Found' } }),
        'npm error code E404\nnpm error 404 Not Found - GET https://registry.invalid/x\n',
      ),
    ),
    { published: false },
  );
  // Anything else is no answer: never read as an empty registry.
  for (const unread of [
    answer(1, JSON.stringify({ error: { code: 'ECONNREFUSED' } })),
    answer(1, '', 'npm error code ETIMEDOUT\n'),
    answer(1, '', 'npm error the registry said E404 somewhere\n'),
    answer(null, ''),
    answer(null, JSON.stringify({ error: { code: 'E404' } }), 'npm error code E404\n'),
    // Contradicting codes are no answer: any error besides E404 wins.
    answer(1, JSON.stringify({ error: { code: 'ECONNREFUSED' } }), 'npm error code E404\n'),
    answer(1, JSON.stringify({ error: { code: 'E404' } }), 'npm error code ETIMEDOUT\n'),
    answer(1, '', 'npm error code E404\nnpm error code EAI_AGAIN\n'),
    // A code line in any spacing counts, and what follows `code` is the code.
    answer(1, '', 'npm error code E404\nnpm error code ECONNREFUSED \n'),
    answer(1, '', 'npm error code E404\r\nnpm error code ECONNREFUSED\r\n'),
    answer(1, '', 'npm error code E404\nnpm error  code\tETIMEDOUT\n'),
    answer(1, '', 'npm error code E404\n  npm ERR! code EPERM\n'),
    answer(1, '', 'npm error code E404\nnpm error code E404 ECONNRESET\n'),
    answer(1, '', 'npm error code E404\nnpm error code\n'),
    answer(1, '', 'npm error code E404\rECONNREFUSED\n'),
    answer(1, 'partial output', 'npm error code E404\n'),
    answer(1, JSON.stringify({ error: { summary: 'no code' } }), 'npm error code E404\n'),
    answer(0, '"sha1-abc"'),
    answer(0, JSON.stringify([integrity])),
    answer(0, 'not json'),
    answer(0, JSON.stringify({ error: { code: 'E404' } })),
  ])
    assert.throws(() => registryState(unread), /no readable answer/, JSON.stringify(unread));
});

function packedEntry(name: string, sha: string): PackedPackage {
  const folder = name.replace('@temrax/', '');
  return {
    folder,
    name,
    version: '0.1.0',
    private: false,
    tarball: `temrax-${folder}-0.1.0.tgz`,
    sha512: sha,
    files: ['package.json'],
    entries: [],
  } as unknown as PackedPackage;
}

test('a publication publishes what npm does not hold, skips what it holds with the checked digest and refuses another digest', () => {
  const one = 'sha512-' + 'a'.repeat(86) + '==';
  const two = 'sha512-' + 'b'.repeat(86) + '==';
  const manifest: ReleaseManifest = {
    format: 1,
    packages: [packedEntry('@temrax/schema', one), packedEntry('@temrax/core', two)],
  };
  const [schema, core] = manifest.packages as [PackedPackage, PackedPackage];
  const state = (
    entries: [string, { published: false } | { published: true; integrity: string }][],
  ) => new Map(entries);
  assert.deepEqual(
    pendingPackages(
      manifest,
      state([
        ['@temrax/schema', { published: false }],
        ['@temrax/core', { published: false }],
      ]),
    ),
    [schema, core],
  );
  // A publication that stopped after the first package resumes with the second.
  assert.deepEqual(
    pendingPackages(
      manifest,
      state([
        ['@temrax/schema', { published: true, integrity: one }],
        ['@temrax/core', { published: false }],
      ]),
    ),
    [core],
  );
  assert.deepEqual(
    pendingPackages(
      manifest,
      state([
        ['@temrax/schema', { published: true, integrity: one }],
        ['@temrax/core', { published: true, integrity: two }],
      ]),
    ),
    [],
  );
  assert.throws(
    () =>
      pendingPackages(
        manifest,
        state([
          ['@temrax/schema', { published: false }],
          ['@temrax/core', { published: true, integrity: one }],
        ]),
      ),
    /@temrax\/core@0\.1\.0 is on npm with sha512-a+==, not the checked sha512-b+==/,
  );
  assert.throws(
    () => pendingPackages(manifest, state([['@temrax/schema', { published: false }]])),
    /@temrax\/core: the registry was not asked/,
  );
});

test("npm's answer about a name is read as known, unknown or refused", () => {
  const answer = (status: number | null, stdout: string, stderr = '') => ({
    status,
    stdout,
    stderr,
  });
  const name = '@temrax/review';
  assert.equal(nameState(answer(0, JSON.stringify(name) + '\n'), name), 'known');
  assert.equal(
    nameState(answer(1, '', 'npm error code E404\nnpm error 404 Not Found - GET\n'), name),
    'unknown',
  );
  assert.equal(nameState(answer(1, '', 'npm ERR! code E404\n'), name), 'unknown');
  assert.equal(
    nameState(answer(1, JSON.stringify({ error: { code: 'E404', summary: 'Not Found' } })), name),
    'unknown',
  );
  for (const unread of [
    answer(0, ''), // no name came back: nothing says the registry does not know it
    answer(0, JSON.stringify('@temrax/other')), // another name
    answer(0, JSON.stringify({ name })),
    answer(1, '', 'npm error code E403\n'),
    answer(1, '', 'npm error code E404\nnpm error code ETIMEDOUT\n'),
    answer(1, '', 'npm error code E401\n'),
    answer(1, '', ''),
    answer(1, 'not json', 'npm error code E404\n'),
    answer(null, '', 'npm error code E404\n'),
    answer(0, '', 'npm error code E404\n'),
  ])
    assert.throws(() => nameState(unread, name), /no readable answer/, JSON.stringify(unread));
});

test('a mixed release hand-publishes the new names only and leaves the rest to trusted publishing', () => {
  const one = 'sha512-' + 'a'.repeat(86) + '==';
  const two = 'sha512-' + 'b'.repeat(86) + '==';
  const three = 'sha512-' + 'c'.repeat(86) + '==';
  const manifest: ReleaseManifest = {
    format: 1,
    packages: [
      packedEntry('@temrax/schema', one),
      packedEntry('@temrax/review', two),
      packedEntry('temrax', three),
    ],
  };
  const [schema, review, cli] = manifest.packages as [PackedPackage, PackedPackage, PackedPackage];
  const names = (entries: [string, NameState][]) => new Map(entries);
  // Only the name npm does not know is chosen, whatever its place in the release order.
  assert.deepEqual(
    newNamePackages(
      manifest,
      names([
        ['@temrax/schema', 'known'],
        ['@temrax/review', 'unknown'],
        ['temrax', 'known'],
      ]),
    ),
    [review],
  );
  assert.deepEqual(
    newNamePackages(
      manifest,
      names([
        ['@temrax/schema', 'unknown'],
        ['@temrax/review', 'unknown'],
        ['temrax', 'known'],
      ]),
    ),
    [schema, review],
  );
  // A release of existing names only has nothing to publish by hand.
  assert.deepEqual(
    newNamePackages(
      manifest,
      names([
        ['@temrax/schema', 'known'],
        ['@temrax/review', 'known'],
        ['temrax', 'known'],
      ]),
    ),
    [],
  );
  assert.throws(
    () => newNamePackages(manifest, names([['@temrax/schema', 'known']])),
    /not asked for: @temrax\/review, temrax/,
  );
  // The approved `publish` job then skips the hand-published name, which npm holds with the
  // checked digest, and publishes the others.
  const afterHandPublish = new Map<
    string,
    { published: false } | { published: true; integrity: string }
  >([
    ['@temrax/schema', { published: false }],
    ['@temrax/review', { published: true, integrity: two }],
    ['temrax', { published: false }],
  ]);
  assert.deepEqual(pendingPackages(manifest, afterHandPublish), [schema, cli]);
  // A hand-published name whose digest is not the checked one stops the job.
  afterHandPublish.set('@temrax/review', { published: true, integrity: one });
  assert.throws(
    () => pendingPackages(manifest, afterHandPublish),
    /@temrax\/review@0\.1\.0 is on npm with/,
  );
});

test('the digest record lists each tarball once, in release order', () => {
  const manifest: ReleaseManifest = {
    format: 1,
    packages: [packedEntry('@temrax/schema', 'sha512-x'), packedEntry('@temrax/core', 'sha512-y')],
  };
  assert.deepEqual(digestLines(manifest), [
    'sha512-x  temrax-schema-0.1.0.tgz  @temrax/schema@0.1.0',
    'sha512-y  temrax-core-0.1.0.tgz  @temrax/core@0.1.0',
  ]);
});

test('npm qualifies for trusted publishing from 11.5.1', () => {
  for (const version of ['11.5.1', '11.10.0', '12.0.0', '11.5.1\n'])
    assert.equal(npmQualifies(version), true, version);
  for (const version of ['11.5.0', '10.9.4', '11.4.99'])
    assert.equal(npmQualifies(version), false, version);
});

test("npm's dry-run report is read in both known shapes and refused in any other", () => {
  const inner = { name: '@temrax/lantern', version: '0.1.0', files: [{ path: 'package.json' }] };
  assert.deepEqual(dryRunReport(JSON.stringify(inner), '@temrax/lantern'), inner);
  assert.deepEqual(
    dryRunReport(JSON.stringify({ '@temrax/lantern': inner }), '@temrax/lantern'),
    inner,
  );
  for (const other of [
    { '@temrax/other': inner },
    { '@temrax/lantern': inner, '@temrax/other': inner },
    { '@temrax/lantern': 'text' },
    {},
  ])
    assert.throws(() => dryRunReport(JSON.stringify(other), '@temrax/lantern'), /unknown shape/);
});

test('the dry-run report names every entry point and the binary', () => {
  assert.deepEqual(
    entryLines({
      name: 'temrax',
      version: '0.1.0',
      exports: {
        '.': { types: './dist/src/index.d.ts', default: './dist/src/index.js' },
        './data.json': './dist/data.json',
      },
      bin: { temrax: './dist/src/main.js' },
    }),
    [
      'export . -> types ./dist/src/index.d.ts, default ./dist/src/index.js',
      'export ./data.json -> ./dist/data.json',
      'bin temrax -> ./dist/src/main.js',
    ],
  );
});

// ---- Version and arguments ----

test('version sets the release set to one version, pins it and drops private', (t) => {
  const workspace = scratch(t);
  const write = (folder: string, manifest: object) => {
    mkdirSync(join(workspace, 'packages', folder), { recursive: true });
    writeFileSync(
      join(workspace, 'packages', folder, 'package.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    );
  };
  write('cli', {
    name: 'temrax',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.0.0' },
  });
  write('router', { name: '@temrax/router', version: '0.0.0', private: true });
  write('bench', {
    name: '@temrax/bench',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.0.0' },
  });
  assert.throws(() => setVersion(workspace, '0.0.0'), /not a release version/);
  assert.throws(() => setVersion(workspace, '1.0'), /not a release version/);
  assert.deepEqual(setVersion(workspace, '0.1.0').sort(), [
    'packages/bench/package.json',
    'packages/cli/package.json',
    'packages/router/package.json',
  ]);
  const read = (folder: string) =>
    JSON.parse(readFileSync(join(workspace, 'packages', folder, 'package.json'), 'utf8'));
  assert.deepEqual(read('cli'), {
    name: 'temrax',
    version: '0.1.0',
    dependencies: { '@temrax/router': 'workspace:0.1.0' },
  });
  assert.deepEqual(read('router'), { name: '@temrax/router', version: '0.1.0' });
  assert.deepEqual(read('bench'), {
    name: '@temrax/bench',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.1.0' },
  });
});

test('version sets the optional platform package to the release version, as the manifest check requires', (t) => {
  const workspace = scratch(t);
  const write = (folder: string, manifest: object) => {
    mkdirSync(join(workspace, 'packages', folder), { recursive: true });
    writeFileSync(
      join(workspace, 'packages', folder, 'package.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    );
  };
  write('cli', {
    name: 'temrax',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.0.0' },
  });
  write('router', {
    name: '@temrax/router',
    version: '0.0.0',
    private: true,
    optionalDependencies: { [KEEPER]: 'workspace:0.0.0', 'toy-dep': '1.2.3' },
  });
  write('keeper-win32-x64', { name: KEEPER, version: '0.0.0', private: true, os: ['win32'] });
  assert.deepEqual(setVersion(workspace, '0.4.0').sort(), [
    'packages/cli/package.json',
    'packages/keeper-win32-x64/package.json',
    'packages/router/package.json',
  ]);
  const read = (folder: string) =>
    JSON.parse(readFileSync(join(workspace, 'packages', folder, 'package.json'), 'utf8'));
  assert.deepEqual(read('router').optionalDependencies, {
    [KEEPER]: 'workspace:0.4.0',
    'toy-dep': '1.2.3',
  });
  assert.deepEqual(read('keeper-win32-x64'), { name: KEEPER, version: '0.4.0', os: ['win32'] });
  // Run twice, nothing changes.
  assert.deepEqual(setVersion(workspace, '0.4.0'), []);
});

test('version moves the development dependency pins on release packages and leaves the others', (t) => {
  const workspace = scratch(t);
  const write = (folder: string, manifest: object) => {
    mkdirSync(join(workspace, 'packages', folder), { recursive: true });
    writeFileSync(
      join(workspace, 'packages', folder, 'package.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    );
  };
  write('cli', {
    name: 'temrax',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.0.0' },
    devDependencies: { '@temrax/bench': 'workspace:0.0.0' },
  });
  write('router', { name: '@temrax/router', version: '0.0.0', private: true });
  write('bench', {
    name: '@temrax/bench',
    version: '0.0.0',
    private: true,
    devDependencies: {
      '@temrax/router': 'workspace:0.0.0',
      '@temrax/other': 'workspace:*',
      'toy-dev': '^1.2.3',
    },
  });
  assert.deepEqual(setVersion(workspace, '0.5.0').sort(), [
    'packages/bench/package.json',
    'packages/cli/package.json',
    'packages/router/package.json',
  ]);
  const read = (folder: string) =>
    JSON.parse(readFileSync(join(workspace, 'packages', folder, 'package.json'), 'utf8'));
  // The private package outside the release set keeps its own version, so its pin stays.
  assert.deepEqual(read('cli').devDependencies, { '@temrax/bench': 'workspace:0.0.0' });
  assert.deepEqual(read('bench').devDependencies, {
    '@temrax/router': 'workspace:0.5.0',
    '@temrax/other': 'workspace:*',
    'toy-dev': '^1.2.3',
  });
  assert.deepEqual(setVersion(workspace, '0.5.0'), []);
});

test('the suite job runs every part on each Node line, and a part taken out or doubled is refused', () => {
  const refused = 'job suite must run parts 1 to 4 on each Node line, each exactly once';
  const part = (line: string, node: string, number: number) =>
    `          - line: '${line}'\n            node: ${node}\n            part: ${number}\n`;
  for (const [from, to] of [
    // A part less, one twice, a fifth, another count in the name, a part from elsewhere.
    [part('26', '26.13.1', 4), ''],
    [part('24.12', '24.12.0', 2), part('24.12', '24.12.0', 1)],
    [part('26', '26.13.1', 4), part('26', '26.13.1', 4) + part('26', '26.13.1', 5)],
    [part('24.12', '24.12.0', 3), part('26', '26.13.1', 3)],
    ['part ${{ matrix.part }} of 4)', 'part ${{ matrix.part }} of 3)'],
    ['          SUITE_PART: ${{ matrix.part }}\n', "          SUITE_PART: '1'\n"],
    ['      fail-fast: false\n', '      fail-fast: true\n'],
  ] as const) {
    assert.ok(checkReleaseWorkflow(changed(releaseYml, from, to)).includes(refused), to);
    assert.ok(checkCandidateWorkflow(changed(candidateYml, from, to)).includes(refused), to);
  }
  // The command must hand on the part it is given, with the same count.
  const whole = changed(releaseYml, '--part "$SUITE_PART/4"', '--part "1/1"');
  assert.ok(checkReleaseWorkflow(whole).some((line) => line.includes('release.ts suite')));
});

test('the suite is dealt into parts that hold every test file exactly once, by measured time', () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(
    (name) => `packages/x/test/${name}.test.ts`,
  );
  const times = Object.fromEntries(files.map((file, at) => [file, (at + 1) * 1000]));
  for (const count of [1, 2, 3, 4, 7]) {
    const parts = suiteParts(files, count, times);
    assert.equal(parts.length, count);
    assert.deepEqual(parts.flat().sort(), files, String(count));
    assert.equal(suitePartsProblem(parts, files), undefined, String(count));
  }
  // Longest first to the lightest part: 7 | 6 | 5 | 4 with 1, then 3 and 2 where the sums are least.
  assert.deepEqual(
    suiteParts(files, 4, times).map((part) => part.map((file) => file.slice(16, 17)).join('')),
    ['g', 'af', 'be', 'cd'],
  );
  // The dealing does not depend on the order the files are found in, and a file without a time
  // weighs as an unmeasured one, never nothing.
  assert.deepEqual(suiteParts([...files].reverse(), 4, times), suiteParts(files, 4, times));
  // Every job of a run deals alike: measured, unmeasured and equally heavy files give the same
  // four parts when the listing is reversed and names every file twice.
  const mixed = ['packages/x/test/new.test.ts', 'packages/x/test/other.test.ts', ...files];
  const alike = { ...times, [files[0]!]: times[files[2]!]! };
  assert.deepEqual(
    suiteParts([...mixed, ...mixed].reverse(), 4, alike),
    suiteParts(mixed, 4, alike),
  );
  assert.deepEqual(
    suiteParts(['packages/x/test/new.test.ts', ...files], 2, times).map((part) => part.length),
    [1, 7],
  );
  // Each refusal names what is wrong: the file and both parts, the file that is missing, the
  // file that does not belong, the part that is empty.
  const [a, b, c] = files as [string, string, string];
  assert.equal(suitePartsProblem([[a], [b], [a]], [a, b]), `${a} is in parts 1 and 3`);
  assert.equal(suitePartsProblem([[a, a], [b]], [a, b]), `${a} is in parts 1 and 1`);
  assert.equal(suitePartsProblem([[a]], [a, b]), `${b} is in no part`);
  assert.equal(
    suitePartsProblem([[a], [c]], [a, b]),
    `${c} in part 2 is not a test file of the suite`,
  );
  // More parts than files leaves a part empty, and a job that runs nothing proves nothing.
  assert.equal(
    suitePartsProblem(suiteParts([a, b], 3, times), [a, b]),
    'part 3 holds no test file',
  );
  assert.equal(suitePartsProblem([[a], [], [b]], [a, b]), 'part 2 holds no test file');
  assert.equal(suitePartsProblem([[a], [b]], [a, b]), undefined);
  assert.deepEqual(parsePart('3/4'), { part: 3, of: 4 });
  for (const text of ['0/4', '5/4', '1/0', '1/17', '1', '1/4/2', ' 1/4', '-1/4', '1.5/4'])
    assert.throws(() => parsePart(text), /is not a part/, text);
});

test('the parts the suite command runs are the test files of the shipped packages with modules, each once', () => {
  // The shipped packages with modules, and an own walk of their test folders.
  const shipped = releaseSet(readWorkspace(root)).filter(
    (entry) => !PLATFORM_PINS.has(entry.manifest.name),
  );
  const walked: string[] = [];
  const walk = (folder: string, path: string) => {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      if (entry.isDirectory()) walk(folder, path + '/' + entry.name);
      else if (entry.name.endsWith('.test.ts')) walked.push(path + '/' + entry.name);
    }
  };
  for (const entry of shipped)
    if (existsSync(join(root, 'packages', entry.folder, 'test')))
      walk(entry.folder, `packages/${entry.folder}/test`);
  const folders = shipped.map((entry) => entry.folder);
  const asked = [1, 2, 3, 4].map((part) => suitePartFiles(root, folders, part, 4).own);
  assert.ok(asked.every((part) => part.length > 0));
  assert.equal(new Set(asked.flat()).size, asked.flat().length);
  assert.deepEqual(asked.flat().sort(), walked.sort());
  // A package that is not shipped has tests too, and none of them is in a part.
  assert.ok(walked.length > 0 && !walked.some((file) => file.startsWith('packages/bench/')));
  // Fewer test files than parts stops before anything runs.
  assert.throws(() => suitePartFiles(root, ['stack-python'], 1, 4), /cannot be dealt into 4 parts/);
});

test('a part is held to the packed files of every package whose tests it runs', () => {
  const packages = ['a', 'b', 'c', 'bare'].map((folder) => ({ name: '@temrax/' + folder, folder }));
  const files = ['a', 'b', 'c'].map((folder) => `packages/${folder}/test/one.test.ts`);
  const own = files.slice(0, 2);
  // The tests of a and b run here; c is held in another part, and the package without tests in
  // the first.
  assert.deepEqual(unloadedPackages(packages, files, own, 2, ['a/src/x.ts', 'b/src/y.ts']), {
    held: 2,
    missing: [],
  });
  assert.deepEqual(unloadedPackages(packages, files, own, 2, ['a/src/x.ts']), {
    held: 2,
    missing: ['@temrax/b'],
  });
  // A name that only begins alike is another package, and a load of c serves nobody here.
  assert.deepEqual(
    unloadedPackages(packages, files, own, 2, ['a/src/x.ts', 'bare/src/z.ts', 'c/src/c.ts'])
      .missing,
    ['@temrax/b'],
  );
  assert.deepEqual(unloadedPackages(packages, files, own, 1, ['a/src/x.ts', 'b/src/y.ts']), {
    held: 3,
    missing: ['@temrax/bare'],
  });
  assert.deepEqual(unloadedPackages(packages, files, [files[2]!], 3, []).missing, ['@temrax/c']);
});

test('the release command accepts only its own forms', () => {
  assert.deepEqual(parseArguments(['pack', '--out', 'out']), {
    verb: 'pack',
    directory: 'out',
    argument: '',
    dryRun: false,
    newNamesOnly: false,
    part: '',
  });
  assert.deepEqual(parseArguments(['publish', '--from', 'out', '--dry-run']), {
    verb: 'publish',
    directory: 'out',
    argument: '',
    dryRun: true,
    newNamesOnly: false,
    part: '',
  });
  assert.deepEqual(parseArguments(['publish', '--from', 'out', '--new-names-only', '--dry-run']), {
    verb: 'publish',
    directory: 'out',
    argument: '',
    dryRun: true,
    newNamesOnly: true,
    part: '',
  });
  assert.equal(parseArguments(['check-tag', 'v0.1.0']).argument, 'v0.1.0');
  assert.equal(parseArguments(['check-candidate', 'v0.1.0-rc.1']).argument, 'v0.1.0-rc.1');
  assert.equal(parseArguments(['digests', '--from', 'out']).directory, 'out');
  assert.equal(parseArguments(['check-workflows']).verb, 'check-workflows');
  assert.equal(parseArguments(['suite', '--from', 'out', '--part', '2/4']).part, '2/4');
  assert.equal(parseArguments(['suite', '--from', 'out', '--part', '1/4']).part, '1/4');
  assert.equal(parseArguments(['suite', '--from', 'out', '--part', '4/4']).part, '4/4');
  assert.equal(parseArguments(['suite', '--part', '4/4', '--from', 'out']).directory, 'out');
  for (const args of [
    [],
    ['deploy'],
    ['pack'],
    ['pack', '--out'],
    ['pack', '--out', '--dry-run'],
    ['pack', '--out', 'a', '--out', 'b'],
    ['pack', '--out', 'a', '--dry-run'],
    ['publish', '--from', 'a', '--dry-run', '--dry-run'],
    ['publish', '--from', 'a', '--new-names-only', '--new-names-only'],
    ['pack', '--out', 'a', '--new-names-only'],
    ['digests', '--from', 'a', '--new-names-only'],
    ['publish', '--from', 'a', '--registry', 'https://registry.invalid'],
    ['suite', '--from', 'a', 'extra'],
    // The suite runs only as a named part: without one it would have to be the whole.
    ['suite', '--from', 'a'],
    ['suite', '--from', 'a', '--part'],
    ['suite', '--from', 'a', '--part', 'all'],
    // A part that does not exist is refused as the command is read, before anything is unpacked.
    ['suite', '--from', 'a', '--part', '0/4'],
    ['suite', '--from', 'a', '--part', '5/4'],
    ['suite', '--from', 'a', '--part', '1/0'],
    ['suite', '--from', 'a', '--part', '1.5/4'],
    ['suite', '--from', 'a', '--part', '1/4', '--part', '2/4'],
    ['digests', '--from', 'a', '--part', '1/4'],
    ['check-tag'],
    ['check-tag', 'v0.1.0', 'v0.2.0'],
    ['check-tag', '--force'],
    ['check-candidate'],
    ['check-candidate', 'v0.1.0-rc.1', '--dry-run'],
    ['digests', '--from', 'a', '--dry-run'],
    ['digests', 'a'],
    ['check-workflows', 'x'],
  ])
    assert.throws(() => parseArguments(args), /Usage/, JSON.stringify(args));
  assert.equal(parseInstallArguments(['--from', 'out']), join(process.cwd(), 'out'));
  for (const args of [[], ['--from'], ['--from', '--x'], ['--from', 'a', 'b'], ['--out', 'a']])
    assert.throws(() => parseInstallArguments(args), /usage/, JSON.stringify(args));
});

// ---- The Windows install proof ----

const STORE = join(tmpdir(), 'invented-store');
const VERSION = join(STORE, 'win32-x64-python', 'c'.repeat(64));
function doctorReport(helper: Record<string, unknown>, launcher = 'passed'): DoctorReport {
  return {
    checks: [
      { id: 'native.helper', status: 'passed', reason: null, ...helper },
      { id: 'native.launcher', status: launcher, reason: null },
      { id: 'jobs.native', status: 'passed', reason: null },
    ],
  } as DoctorReport;
}
const ranKeeper = {
  detail: {
    artifacts: [
      {
        place: 'store',
        executable: join(VERSION, 'python.exe'),
        steps: ['provision', 'birth', 'identity', 'cleanup', 'job'],
        failure: null,
      },
    ],
  },
};

test('the install proof accepts only a doctor report whose keeper ran one job from the fresh store', () => {
  assert.deepEqual(keeperStartProblems(doctorReport(ranKeeper), STORE), []);
  const artifact = ranKeeper.detail.artifacts[0] as Record<string, unknown>;
  const variant = (fields: Record<string, unknown>, launcher = 'passed') =>
    keeperStartProblems(
      doctorReport({ detail: { artifacts: [{ ...artifact, ...fields }] } }, launcher),
      STORE,
    );
  assert.ok(
    variant({ steps: ['provision', 'birth', 'identity', 'cleanup'] }).some((l) =>
      l.includes('ran'),
    ),
  );
  assert.ok(
    variant({
      executable: join(tmpdir(), 'elsewhere', 'win32-x64-python', 'c'.repeat(64), 'python.exe'),
    }).some((l) => l.includes('fresh helper store')),
  );
  assert.ok(
    variant({ executable: join(VERSION, 'keeper.exe') }).some((l) =>
      l.includes('fresh helper store'),
    ),
  );
  assert.ok(
    variant({ executable: join(STORE, 'win32-x64', 'c'.repeat(64), 'python.exe') }).some((l) =>
      l.includes('fresh helper store'),
    ),
  );
  assert.ok(variant({ executable: null }).some((l) => l.includes('nowhere')));
  assert.ok(variant({}, 'blocked').includes('native.launcher is blocked'));
  assert.ok(
    keeperStartProblems(doctorReport({ ...ranKeeper, status: 'blocked' }), STORE).includes(
      'native.helper is blocked',
    ),
  );
  assert.ok(keeperStartProblems({ checks: [] }, STORE).includes('native.helper is missing'));
});

test('the twin of the install proof accepts only a refusal for the missing keeper runtime', () => {
  const refusal = (call: string, detail: string | null, launcher = 'blocked') =>
    doctorReport(
      {
        status: 'blocked',
        reason: 'helper_start_failed',
        detail: {
          artifacts: [
            { place: 'store', executable: null, steps: [], failure: { cause: { call, detail } } },
          ],
        },
      },
      launcher,
    );
  assert.deepEqual(missingKeeperProblems(refusal('provision', 'helper-runtime-missing')), []);
  assert.ok(missingKeeperProblems(refusal('provision', 'helper-runtime-changed')).length > 0);
  assert.ok(missingKeeperProblems(refusal('owner-check', 'helper-runtime-missing')).length > 0);
  assert.ok(missingKeeperProblems(refusal('provision', null)).length > 0);
  assert.ok(
    missingKeeperProblems(refusal('provision', 'helper-runtime-missing', 'passed')).includes(
      'native.launcher passed without a keeper',
    ),
  );
  assert.ok(missingKeeperProblems(doctorReport(ranKeeper)).includes('native.helper is passed'));
});

test('an install holds exactly the release packages, with the platform package equal to its pins', (t) => {
  const project = scratch(t);
  const install = (name: string, version = '0.1.0') => {
    const folder = join(project, 'node_modules', ...name.split('/'));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version }));
  };
  const expected = [
    packedEntry('@temrax/schema', 'sha512-x'),
    { ...packedEntry('temrax', 'sha512-y'), name: 'temrax' },
  ];
  install('@temrax/schema');
  install('temrax');
  assert.deepEqual(installedProblems(project, expected), []);
  install('@temrax/core');
  assert.deepEqual(installedProblems(project, expected), [
    'installed [@temrax/core, @temrax/schema, temrax], expected [@temrax/schema, temrax]',
  ]);
  rmSync(join(project, 'node_modules/@temrax/core'), { recursive: true });
  // The installed files are the tarball's checked list: a file added on install is refused, and a
  // package nested by npm inside another is not part of it.
  writeFileSync(join(project, 'node_modules/temrax/replaced.js'), 'export {};\n');
  mkdirSync(join(project, 'node_modules/temrax/node_modules/x'), { recursive: true });
  writeFileSync(join(project, 'node_modules/temrax/node_modules/x/package.json'), '{}');
  assert.deepEqual(installedProblems(project, expected), ['temrax: unexpected replaced.js']);
  rmSync(join(project, 'node_modules/temrax/replaced.js'));
  rmSync(join(project, 'node_modules/@temrax/schema/package.json'));
  writeFileSync(join(project, 'node_modules/@temrax/schema/other.json'), '{}');
  assert.deepEqual(installedProblems(project, expected), [
    '@temrax/schema: missing package.json',
    '@temrax/schema: unexpected other.json',
  ]);
  install('@temrax/schema');
  rmSync(join(project, 'node_modules/@temrax/schema/other.json'));
  install('temrax', '0.0.9');
  assert.deepEqual(installedProblems(project, expected), ['temrax: installed temrax@0.0.9']);
  // The installed platform package is held to the real pins: one without its runtime fails.
  install('temrax');
  install(KEEPER);
  const withKeeper = [...expected, packedEntry(KEEPER, 'sha512-z')];
  assert.deepEqual(installedProblems(project, withKeeper), [
    `${KEEPER}: missing keeper.py`,
    `${KEEPER}: missing runtime`,
  ]);
});

test('Windows keeps macOS entries in the registry lock but never on disk', (t) => {
  const project = scratch(t);
  const cli = packedEntry('temrax', 'sha512-cli');
  const keepers = [
    packedEntry('@temrax/keeper-darwin-arm64', 'sha512-arm'),
    packedEntry('@temrax/keeper-darwin-x64', 'sha512-x64'),
  ];
  const packages = [cli, ...keepers];
  const windows = packedEntry(KEEPER, 'sha512-win');
  function lock(entries: PackedPackage[]) {
    const rows = entries.map(({ name, version, sha512 }) => [
      'node_modules/' + name,
      { version, integrity: sha512, resolved: 'https://registry.npmjs.org/' + name },
    ]);
    writeFileSync(
      join(project, 'package-lock.json'),
      JSON.stringify({ packages: Object.fromEntries(rows) }),
    );
  }
  function put({ name, version }: PackedPackage) {
    const folder = join(project, 'node_modules', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version }));
    return folder;
  }
  put(cli);
  lock(packages);
  checkRegistryInstall(project, packages);
  for (const mac of keepers) {
    lock(packages.filter((p) => p !== mac));
    assert.throws(() => checkRegistryInstall(project, packages), /lock mismatch/);
    lock(packages.map((p) => (p === mac ? { ...p, sha512: 'sha512-wrong' } : p)));
    assert.throws(() => checkRegistryInstall(project, packages), /lock mismatch/);
    lock(packages);
    const folder = put(mac);
    assert.throws(() => checkRegistryInstall(project, packages), /unexpected macOS package/);
    rmSync(folder, { recursive: true });
  }
  const full = [...packages, windows];
  lock(full);
  assert.throws(() => checkRegistryInstall(project, full), /missing installed package/);
  put(windows);
  checkRegistryInstall(project, full);
});

// ---- Declarations of both compilers ----

test('declarations of both compilers match only when every file is byte-equal', (t) => {
  const base = scratch(t);
  const write = (side: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(base, side, name, '..'), { recursive: true });
      writeFileSync(join(base, side, name), text);
    }
    return join(base, side);
  };
  const same = { 'src/index.d.ts': 'export declare const a = 1;\n', 'src/index.js': 'x' };
  assert.deepEqual(
    compareDeclarations(write('a', same), write('b', { ...same, 'src/index.js': 'y' })),
    [],
  );
  const quotes = write('c', { ...same, 'src/index.d.ts': "export declare const a: 'x';\n" });
  const doubled = write('d', { ...same, 'src/index.d.ts': 'export declare const a: "x";\n' });
  assert.deepEqual(compareDeclarations(quotes, doubled), ['src/index.d.ts']);
  const extra = write('e', { ...same, 'src/inner/more.d.ts': 'export {};\n' });
  assert.deepEqual(compareDeclarations(write('f', same), extra), ['src/inner/more.d.ts']);
});

// ---- The suite against the built package ----

test('the suite replaces shipped sources by the packed files and refuses a missing one', (t) => {
  const base = scratch(t);
  const packagesRoot = join(base, 'packages');
  const extracted = join(base, 'consumer/node_modules/@temrax/lantern');
  mkdirSync(join(extracted, 'dist/src'), { recursive: true });
  writeFileSync(join(extracted, 'dist/src/index.js'), 'export {};\n');
  writeFileSync(join(extracted, 'helper.js'), 'export {};\n');
  writeFileSync(join(extracted, 'dist/data.json'), '{}');
  const built = { packagesRoot, folders: { lantern: extracted }, log: join(base, 'log') };
  const source = (path: string) => join(packagesRoot, 'lantern', path);
  assert.equal(builtTarget(source('src/index.ts'), built), join(extracted, 'dist/src/index.js'));
  assert.equal(builtTarget(source('helper.js'), built), join(extracted, 'helper.js'));
  assert.equal(builtTarget(source('data.json'), built), join(extracted, 'dist/data.json'));
  assert.equal(builtTarget(source('test/index.test.ts'), built), undefined);
  assert.equal(builtTarget(join(packagesRoot, 'bench/src/replay.ts'), built), undefined);
  assert.equal(builtTarget(join(base, 'elsewhere.ts'), built), undefined);
  assert.throws(() => builtTarget(source('src/missing.ts'), built), /Not shipped/);
});
