// The release rules of the workflows, checked by `node scripts/release.ts check-workflows` and the
// release tests.
//
// - release.yml publishes: only a final tag runs it, and only its job `publish` may request an
//   OIDC token, in the protected environment `npm-release`, after the build, the packed suite and
//   the Windows install proof.
// - release-candidate.yml publishes nothing: a release-candidate tag or a pull request that changes
//   the release tooling runs it; no job requests a token, reads a secret or uses an environment, and
//   its packed suite and Windows install proof are the very jobs of release.yml.
// - ci.yml never requests a token, reads a secret or publishes.
//
// The rules read a workflow line by line, so each release workflow must keep to a plain subset of
// YAML in which every line means what it shows: plain keys, plain or single-quoted values, flow
// lists of plain words, and `|` blocks. A quoted key, an escape, a flow mapping, an anchor, an
// alias, a tag, a folded value or a value continued on the next line is refused, as is any layout
// the rules do not recognise. The commands that prove and publish must stand as whole command lines.
// Beyond the rules, the text of both release workflows is pinned by its digest below: a change to
// either one changes this file with it, so no edit reaches the release path unseen.

import { createHash } from 'node:crypto';

/**
 * The SHA-256 of each release workflow's text (LF line ends) that these rules were checked against.
 * Change a workflow, check it with these rules, then put its new digest here in the same change.
 */
export const PINNED_WORKFLOWS: Readonly<Record<string, string>> = {
  'release.yml': 'a092b60b424adb236dc4c103516b048e097d2a6891d2fb7be30da53c40e8f38e',
  'release-candidate.yml': '744891b9a3c4207c7a0c36911aff520df234d3f2f7563bae6c0cf2aba5ac0864',
};

const PINNED_ACTION = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._/-]+)?@[0-9a-f]{40}$/;
const FORBIDDEN: readonly [RegExp, string][] = [
  [/\bsecrets\./, 'reads a secret'],
  [/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url/, 'uses an npm token'],
  [
    /pull_request_target|workflow_run|workflow_dispatch|workflow_call|issue_comment|repository_dispatch/,
    'has an untrusted or manual trigger',
  ],
  [/self-hosted|ubicloud/, 'runs on a runner other than ubuntu-latest and windows-latest'],
  [/\$\{\{\s*github\.(event|head_ref)/, 'expands event data into the workflow'],
  [/provenance-file|--no-provenance|NPM_CONFIG_PROVENANCE/i, 'changes npm provenance'],
  // A failure that counts as success would let a job that needs the proof run without it.
  [/continue-on-error/, 'lets a failed step or job pass'],
  [/\b(?:npm|pnpm|yarn)\s+publish\b/, 'publishes outside scripts/release.ts'],
];

const RELEASE_JOBS = ['build', 'suite', 'windows-install', 'publish', 'registry'];
const CANDIDATE_JOBS = ['scope', 'build', 'suite', 'windows-install'];
/** The jobs both release workflows run line for line alike. */
const SHARED_JOBS = ['suite', 'windows-install'];
const WINDOWS_JOB = 'windows-install';

const RELEASE_FOLDER = '"$RUNNER_TEMP/release"';
/** The parts the packed suite runs in on each Node line, and the lines with their Node versions. */
export const SUITE_PARTS = 4;
const SUITE_LINES = [
  ['24.12', '24.12.0'],
  ['26', '26.13.1'],
] as const;
/** The only two command lines that name a publication: the dry run, and the publication itself. */
const DRY_RUN = `node scripts/release.ts publish --from ${RELEASE_FOLDER} --dry-run`;
const PUBLISH = `node scripts/release.ts publish --from ${RELEASE_FOLDER}`;
/** The command lines each job must run, exactly, so that no job drops its proof unnoticed. */
const REQUIRED_RUNS: Readonly<Record<string, readonly string[]>> = {
  build: [`node scripts/release.ts pack --out ${RELEASE_FOLDER}`],
  registry: ['node scripts/release-check/registry.ts verify'],
  scope: ['node scripts/ci/version.ts'],
  suite: [
    `node scripts/release.ts suite --from ${RELEASE_FOLDER} --part "$SUITE_PART/${SUITE_PARTS}"`,
  ],
  'windows-install': ['node scripts/release-install.ts --from "$env:RUNNER_TEMP\\release"'],
  publish: [PUBLISH],
};

/**
 * The lines of the job `suite` that deal it into parts: its name, its matrix and the part its
 * command is given. The matrix names every part of each Node line once; a part that is missing
 * here would leave its test files out of the run.
 */
export function suitePartLines(): string[] {
  return [
    `    name: suite (\${{ matrix.line }}, part \${{ matrix.part }} of ${SUITE_PARTS})`,
    '    strategy:',
    '      fail-fast: false',
    '      matrix:',
    '        include:',
    ...SUITE_LINES.flatMap(([line, node]) =>
      Array.from({ length: SUITE_PARTS }, (_, at) => [
        `          - line: '${line}'`,
        `            node: ${node}`,
        `            part: ${at + 1}`,
      ]).flat(),
    ),
  ];
}

const RELEASE_TRIGGER = ['on:', '  push:', '    tags:', "      - 'v*'", "      - '!v*-*'"];
const CANDIDATE_TRIGGER = ['on:', '  push:', '    tags:', "      - 'v*-rc.*'", '  pull_request:'];
const CANDIDATE_PULL_REQUEST = [
  /^ {4}types: \[opened, synchronize, reopened, ready_for_review\]$/,
  /^ {4}paths:$/,
  /^ {6}- '[A-Za-z0-9._/*-]+'$/,
];
/** A draft pull request starts nothing, as in ci.yml. */
const SCOPE_CONDITION =
  "    if: github.event_name == 'pull_request' && !github.event.pull_request.draft";
const CANDIDATE_BUILD_CONDITION =
  "    if: (github.event_name == 'push' || (needs.scope.result == 'success' && needs.scope.outputs.version-only == 'false')) && !cancelled()";
/** Steps of the candidate's build that only a tag runs. */
const CANDIDATE_TAG_STEPS = [
  'run: git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main',
  'run: node scripts/release.ts check-candidate "$GITHUB_REF_NAME"',
];

// ---- The plain layout ----

/** A plain key, optionally as a list item, with an optional value after `: `. */
const KEY_LINE = /^( *)(- )?([A-Za-z][A-Za-z0-9_-]*):(?: (.*))?$/;
/** A list item that is a value. */
const ITEM_LINE = /^( *)- (.+)$/;
const SINGLE_QUOTED = /^'(?:[^']|'')*'$/;
const FLOW_LIST = /^\[[A-Za-z0-9_ ,.-]*\]$/;
/** Characters that open anything but a plain value: quotes, flow mappings, anchors, tags, blocks. */
const NOT_PLAIN_START = /^["'{[&*!|>?%@`]/;

/** Why a value is not plain, or undefined when it is. */
function valueProblem(key: string | undefined, value: string): string | undefined {
  // A pinned action keeps its version as a comment; a comment anywhere else could hide text.
  const bare = key === 'uses' ? value.replace(/ +#[^']*$/, '') : value;
  if (bare === '{}' && key === 'permissions') return undefined;
  if (SINGLE_QUOTED.test(bare) || FLOW_LIST.test(bare)) return undefined;
  if (NOT_PLAIN_START.test(bare)) return 'not a plain value';
  if (/ #/.test(bare)) return 'a comment after a value';
  if (/: /.test(bare)) return 'a mapping inside a value';
  return undefined;
}

/**
 * Every line of a workflow that leaves the plain layout: one problem per line. A `|` block holds
 * free text (a command), recognised by its indentation; everything else is a plain key or list item.
 */
export function layoutProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  if (text.startsWith('﻿')) problems.push(`${file} starts with a byte order mark`);
  let block: number | undefined;
  text.split('\n').forEach((line, index) => {
    const at = `${file}:${index + 1}`;
    if (/[\r\t\u0085\u2028\u2029]/u.test(line)) {
      problems.push(`${at} holds a tab or a line break other than LF`);
      return;
    }
    const indent = line.length - line.trimStart().length;
    if (block !== undefined) {
      if (line.trim() === '' || indent > block) return;
      block = undefined;
    }
    if (line.trim() === '' || /^ *#/.test(line)) return;
    const key = KEY_LINE.exec(line);
    const item = key === null ? ITEM_LINE.exec(line) : null;
    if (key === null && item === null) {
      problems.push(`${at} is neither a plain key nor a list item`);
      return;
    }
    const value = key !== null ? key[4] : item?.[2];
    if (key !== null && value === '|') {
      block = (key[1] as string).length + (key[2] === undefined ? 0 : 2);
      return;
    }
    const problem = value === undefined ? undefined : valueProblem(key?.[3], value);
    if (problem !== undefined) problems.push(`${at} has ${problem}: ${line.trim()}`);
  });
  return problems;
}

// ---- Jobs, permissions and commands ----

function pinProblems(lines: readonly string[]): string[] {
  return lines.flatMap((line) => {
    const match = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line);
    return match !== null && !PINNED_ACTION.test(match[1] as string)
      ? [`action not pinned to a commit: ${match[1]}`]
      : [];
  });
}

interface Job {
  readonly name: string;
  readonly lines: readonly string[];
}

function jobs(lines: readonly string[]): Job[] {
  const start = lines.indexOf('jobs:');
  const found: { name: string; lines: string[] }[] = [];
  for (const line of lines.slice(start + 1)) {
    const header = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (header !== null) found.push({ name: header[1] as string, lines: [] });
    else if (/^\S/.test(line)) break;
    else found.at(-1)?.lines.push(line);
  }
  return found;
}

/** The job's permissions; every entry must be read exactly, or the block is refused. */
function permissions(job: Job): Map<string, string> | string {
  const index = job.lines.indexOf('    permissions:');
  if (index === -1) return 'has no permissions block';
  const granted = new Map<string, string>();
  for (const line of job.lines.slice(index + 1)) {
    if (!line.startsWith('      ')) break;
    const entry = /^ {6}([a-z-]+): (read|write|none)$/.exec(line);
    if (entry === null || granted.has(entry[1] as string))
      return `has an unreadable permissions entry: ${line.trim()}`;
    granted.set(entry[1] as string, entry[2] as string);
  }
  return granted;
}

/** The command lines of a job: each one-line `run:` value and each line of a `run: |` block. */
function commandLines(job: Job): string[] {
  const commands: string[] = [];
  let block: number | undefined;
  for (const line of job.lines) {
    const indent = line.length - line.trimStart().length;
    if (block !== undefined && indent > block) {
      commands.push(line.trim());
      continue;
    }
    block = undefined;
    const run = /^( *)(- )?run: (.+)$/.exec(line);
    if (run === null) continue;
    if (run[3] === '|') block = (run[1] as string).length + (run[2] === undefined ? 0 : 2);
    else commands.push((run[3] as string).trim());
  }
  return commands;
}

const meaningful = (text: string): string[] =>
  text.split(/\r?\n/).filter((line) => line.trim() !== '' && !/^\s*#/.test(line));

/** The rules both release workflows share: layout, forbidden text, pinned actions and jobs. */
function commonProblems(file: string, text: string, expectedJobs: readonly string[]): string[] {
  const lines = meaningful(text);
  const problems = layoutProblems(file, text);
  for (const [pattern, reason] of FORBIDDEN)
    if (pattern.test(text)) problems.push(`${file} ${reason}`);
  problems.push(...pinProblems(lines).map((line) => `${file}: ${line}`));
  const topLevel = lines.filter((line) => /^\S/.test(line)).map((line) => line.split(':')[0]);
  if (
    JSON.stringify(topLevel) !==
    JSON.stringify(['name', 'on', 'permissions', 'concurrency', 'jobs'])
  )
    problems.push(`${file} top-level keys must be name, on, permissions, concurrency, jobs`);
  const found = jobs(lines);
  if (JSON.stringify(found.map((job) => job.name)) !== JSON.stringify(expectedJobs))
    problems.push(`${file} jobs must be ${expectedJobs.join(', ')}`);
  for (const job of found) {
    if (job.lines.filter((line) => /^\s*permissions:/.test(line)).length !== 1)
      problems.push(`job ${job.name} must have exactly one permissions block`);
    const runner =
      job.name === WINDOWS_JOB || job.name === 'registry' ? 'windows-latest' : 'ubuntu-latest';
    if (!job.lines.includes(`    runs-on: ${runner}`))
      problems.push(`job ${job.name} must run on ${runner}`);
    if (job.lines.some((line) => /^ {4}(container|services):/.test(line)))
      problems.push(`job ${job.name} must not use containers or services`);
    if (job.name === 'suite') {
      // The whole dealing, line for line and in this order. The strategy block ends where the job's
      // next key begins, and every line of it is counted: a key beside `include` would join
      // entries into one job, and a second strategy would replace the first.
      const expected = suitePartLines();
      const strategy = job.lines.indexOf('    strategy:');
      const end = job.lines.findIndex((line, at) => at > strategy && !/^ {5}/.test(line));
      const dealt = [
        ...job.lines.filter((line) => /^ {4}name:/.test(line)),
        ...(strategy === -1 ? [] : job.lines.slice(strategy, end === -1 ? undefined : end)),
      ];
      if (
        JSON.stringify(dealt) !== JSON.stringify(expected) ||
        job.lines.filter((line) => /^ *(?:strategy|matrix|include|exclude):/.test(line)).length !==
          3 ||
        job.lines.filter((line) => line === '          SUITE_PART: ${{ matrix.part }}').length !==
          1 ||
        job.lines.filter((line) => /SUITE_PART:|matrix\.part/.test(line)).length !== 2
      )
        problems.push(
          `job suite must run parts 1 to ${SUITE_PARTS} on each Node line, each exactly once`,
        );
    }
    const commands = commandLines(job);
    for (const command of REQUIRED_RUNS[job.name] ?? [])
      if (!commands.includes(command)) problems.push(`job ${job.name} must run ${command}`);
    // A publication is named only by the two exact command lines, each in its own place.
    const allowed =
      job.name === 'publish'
        ? PUBLISH
        : job.name === 'build' && file === 'release-candidate.yml'
          ? DRY_RUN
          : undefined;
    for (const command of commands)
      if (/\bpublish\b/.test(command) && command !== allowed)
        problems.push(`job ${job.name} names a publication other than ${allowed}: ${command}`);
  }
  return problems;
}

/** The lines from `on:` up to the top-level `permissions`, which must grant nothing. */
function triggerLines(lines: readonly string[]): { trigger: string[]; grantsNothing: boolean } {
  const start = lines.indexOf('on:');
  const end = lines.findIndex((line, index) => index > start && /^permissions:/.test(line));
  return {
    trigger: start === -1 || end === -1 ? [] : lines.slice(start, end),
    grantsNothing: end !== -1 && lines[end] === 'permissions: {}',
  };
}

export function checkReleaseWorkflow(text: string): string[] {
  const file = 'release.yml';
  const lines = meaningful(text);
  const problems = commonProblems(file, text, RELEASE_JOBS);
  const { trigger, grantsNothing } = triggerLines(lines);
  if (JSON.stringify(trigger) !== JSON.stringify(RELEASE_TRIGGER) || !grantsNothing)
    problems.push(
      'release.yml must trigger only on pushed final v* tags, never on a v*-* tag, and grant nothing at the top level',
    );
  const found = jobs(lines);
  const tokenLines = lines.filter((line) => line.includes('id-token'));
  const publishLines = found.find((job) => job.name === 'publish')?.lines ?? [];
  if (tokenLines.length !== 1 || !publishLines.includes(tokenLines[0] as string))
    problems.push('release.yml must name id-token exactly once, in job publish');
  // A condition could run `publish` after a failed need (`always()`) or skip a check: none at all.
  if (lines.some((line) => /^\s*(?:-\s+)?if:/.test(line)))
    problems.push('release.yml must make no job or step conditional');
  const build = found.find((job) => job.name === 'build');
  const buildCommands = build === undefined ? [] : commandLines(build);
  if (
    !buildCommands.includes(
      'node scripts/release-check/registry.ts inputs "$RUNNER_TEMP/release/release.json" >> "$GITHUB_OUTPUT"',
    )
  )
    problems.push('job build must pass package identities to the registry job');
  if (!buildCommands.includes('node scripts/release.ts check-tag "$GITHUB_REF_NAME"'))
    problems.push('job build must check the tag with scripts/release.ts check-tag');
  if (
    !buildCommands.includes('git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main')
  )
    problems.push('job build must require the tagged commit on main');
  for (const job of found) {
    const granted = permissions(job);
    if (typeof granted === 'string') {
      problems.push(`job ${job.name} ${granted}`);
      continue;
    }
    for (const [scope, level] of granted) {
      const allowed = scope === 'id-token' && job.name === 'publish' ? 'write' : 'read';
      if (level !== allowed) problems.push(`job ${job.name} grants ${scope}: ${level}`);
    }
    if (
      job.name === 'registry' &&
      (!job.lines.includes('    needs: [build, publish]') ||
        job.lines.some((line) => /^ +environment:/.test(line)) ||
        JSON.stringify([...granted]) !== JSON.stringify([['contents', 'read']]) ||
        !job.lines.includes('          RELEASE_PACKAGES: ${{ needs.build.outputs.packages }}'))
    )
      problems.push('registry must read only the published build on Windows');
    if (job.name === 'publish') {
      if (granted.get('id-token') !== 'write')
        problems.push('job publish must request id-token: write');
      if (!job.lines.includes('    environment: npm-release'))
        problems.push('job publish must run in environment npm-release');
      if (!job.lines.includes('    needs: [build, suite, windows-install]'))
        problems.push('job publish must need build, suite and windows-install');
      if (job.lines.some((line) => /\bpnpm\b|npm install|npx /.test(line)))
        problems.push('job publish must not install or run package tools');
    }
  }
  return problems;
}

/** Whether a candidate trigger names only rc tags and ready pull requests on listed paths. */
function candidateTriggerHolds(trigger: readonly string[]): boolean {
  const head = trigger.slice(0, CANDIDATE_TRIGGER.length);
  const rest = trigger.slice(CANDIDATE_TRIGGER.length);
  return (
    JSON.stringify(head) === JSON.stringify(CANDIDATE_TRIGGER) &&
    rest[0] !== undefined &&
    (CANDIDATE_PULL_REQUEST[0] as RegExp).test(rest[0]) &&
    rest[1] !== undefined &&
    (CANDIDATE_PULL_REQUEST[1] as RegExp).test(rest[1]) &&
    rest.length > 2 &&
    rest.slice(2).every((line) => (CANDIDATE_PULL_REQUEST[2] as RegExp).test(line))
  );
}

export function checkCandidateWorkflow(text: string): string[] {
  const file = 'release-candidate.yml';
  const lines = meaningful(text);
  const problems = commonProblems(file, text, CANDIDATE_JOBS);
  const { trigger, grantsNothing } = triggerLines(lines);
  if (!candidateTriggerHolds(trigger) || !grantsNothing)
    problems.push(
      `${file} must trigger only on pushed v*-rc.* tags and on pull requests of listed paths, and grant nothing at the top level`,
    );
  if (/id-token/.test(text)) problems.push(`${file} requests an OIDC token`);
  if (/^ *environment:/m.test(text)) problems.push(`${file} uses an environment`);
  const found = jobs(lines);
  for (const job of found) {
    const granted = permissions(job);
    if (typeof granted === 'string') problems.push(`job ${job.name} ${granted}`);
    else if (JSON.stringify([...granted]) !== JSON.stringify([['contents', 'read']]))
      problems.push(`job ${job.name} must grant contents: read and nothing else`);
  }
  const build = found.find((job) => job.name === 'build')?.lines ?? [];
  const scope = found.find((job) => job.name === 'scope');
  if (
    !scope?.lines.includes(SCOPE_CONDITION) ||
    !build.includes(CANDIDATE_BUILD_CONDITION) ||
    !build.includes('    needs: scope')
  )
    problems.push('job build must skip draft and version-only pull requests');
  const commands = commandLines(
    found.find((job) => job.name === 'build') ?? { name: 'build', lines: [] },
  );
  for (const command of [
    DRY_RUN,
    'node scripts/release.ts check-workflows',
    `node scripts/release.ts digests --from ${RELEASE_FOLDER} > "$RUNNER_TEMP/digests.txt"`,
  ])
    if (!commands.includes(command)) problems.push('job build must run ' + command);
  for (const job of found)
    for (const line of job.lines.filter((entry) => /^ {4}if:/.test(entry)))
      if (
        !(job.name === 'scope' && line === SCOPE_CONDITION) &&
        (job.name !== 'build' || line !== CANDIDATE_BUILD_CONDITION)
      )
        problems.push(`job ${job.name} must not have the condition ${line.trim()}`);
  // Each tag step: its `- name:` line, then `if:` on a tag, then `shell:`, then the command.
  for (const step of CANDIDATE_TAG_STEPS) {
    const index = build.indexOf('        ' + step);
    const guard = index < 2 ? undefined : build[index - 2];
    if (guard !== "        if: github.event_name == 'push'")
      problems.push(`job build must run ${step.slice('run: '.length)} on a tag`);
  }
  // A tag must pack the exact version it checked. Only a tooling PR can change that version.
  const version = build.indexOf(
    '        run: node scripts/release.ts version "$GITHUB_RUN_ID.0.0"',
  );
  if (
    version < 2 ||
    build[version - 2] !== "        if: github.event_name == 'pull_request'" ||
    lines.filter((line) => line.includes('release.ts version')).length !== 1
  )
    problems.push('job build must set a disposable version only on a pull request');
  if (build.some((line) => line.includes('release.ts check-tag')))
    problems.push('job build must not accept a final tag');
  return problems;
}

/** The jobs both release workflows share must be the same, line for line. */
export function sharedJobProblems(release: string, candidate: string): string[] {
  const releaseJobs = jobs(meaningful(release));
  const candidateJobs = jobs(meaningful(candidate));
  return SHARED_JOBS.filter((name) => {
    const a = releaseJobs.find((job) => job.name === name)?.lines;
    const b = candidateJobs.find((job) => job.name === name)?.lines;
    return a === undefined || JSON.stringify(a) !== JSON.stringify(b);
  }).map((name) => `job ${name} differs between release.yml and release-candidate.yml`);
}

export function checkCiWorkflow(text: string): string[] {
  const lines = meaningful(text);
  const problems: string[] = [];
  if (/id-token/.test(text)) problems.push('ci.yml requests an OIDC token');
  // `needs.secrets.result` and `outputs.secrets` name the job `secrets`, not the secrets context.
  if (/(?<![\w.-])secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/.test(text))
    problems.push('ci.yml uses a secret or token');
  if (/pull_request_target/.test(text)) problems.push('ci.yml runs on pull_request_target');
  problems.push(...pinProblems(lines).map((line) => `ci.yml: ${line}`));
  for (const line of lines)
    if (
      /\bpublish\b/.test(line) &&
      /release\.ts|npm|pnpm|yarn/.test(line) &&
      !line.includes('--dry-run')
    )
      problems.push('ci.yml publishes');
  return problems;
}

/** The SHA-256 of a workflow's text with LF line ends. */
export const workflowDigest = (text: string): string =>
  createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');

/** A release workflow whose text is not the one these rules were checked against. */
export function pinnedTextProblems(file: string, text: string): string[] {
  const digest = workflowDigest(text);
  return digest === PINNED_WORKFLOWS[file]
    ? []
    : [
        `${file} is not the text these rules were checked against (sha256 ${digest}); ` +
          'check it and pin its digest in scripts/release-workflows.ts in the same change',
      ];
}

/** Every release rule over the three workflows, read by name from `.github/workflows`. */
export function checkWorkflows(read: (file: string) => string): string[] {
  const release = read('release.yml');
  const candidate = read('release-candidate.yml');
  return [
    ...checkReleaseWorkflow(release),
    ...checkCandidateWorkflow(candidate),
    ...sharedJobProblems(release, candidate),
    ...pinnedTextProblems('release.yml', release),
    ...pinnedTextProblems('release-candidate.yml', candidate),
    ...checkCiWorkflow(read('ci.yml')),
  ];
}
