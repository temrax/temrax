/**
 * Deterministic private-directory fixture builders for all five age axes.
 * Everything here runs strictly outside the measured interval.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalGovernanceText,
  parseGovernanceRecord,
} from '../../packages/schema/src/governance.ts';
import type { DirectGateDecision, Verdict } from '../../packages/schema/src/governance.ts';
import { parseVerifyResult } from '../../packages/schema/src/verify-result.ts';
import { parseVerifyRecord } from '../../packages/schema/src/verify.ts';
import { canonicalJson } from '../../packages/verify/src/canonical.ts';
import { readGreenPointer } from '../../packages/verify/src/index.ts';
import { run } from '../../packages/cli/src/cli.ts';
import { processHost } from '../../packages/cli/src/host.ts';
import { readView } from '../../packages/cli/src/job-run.ts';
import { createPrivateFolder, placesOf } from '../../packages/cli/src/places.ts';
import { verifyPlaces } from '../../packages/cli/src/verify-plan.ts';

function hex(seed: string, length: 40 | 64 = 64): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, length);
}

function runGit(git: string, cwd: string, args: readonly string[]): string {
  return execFileSync(git, ['-C', cwd, '-c', 'core.autocrlf=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Age Probe',
      GIT_AUTHOR_EMAIL: 'age-probe@temrax.invalid',
      GIT_COMMITTER_NAME: 'Age Probe',
      GIT_COMMITTER_EMAIL: 'age-probe@temrax.invalid',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function fastImport(
  git: string,
  repo: string,
  write: (send: (chunk: string | Buffer) => Promise<void>) => Promise<void>,
): Promise<void> {
  const child = spawn(git, ['-C', repo, 'fast-import', '--quiet', '--done'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const send = (chunk: string | Buffer) =>
    new Promise<void>((resolve, reject) => {
      child.stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
    });
  await write(send);
  child.stdin.end('done\n');
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (code !== 0) throw new Error(`git fast-import failed (${code}): ${stderr}`);
}

export function resolveGitExecutable(): string {
  const candidate =
    process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
  return existsSync(candidate) ? candidate : 'git';
}

export function createSilentHost(home: string) {
  const lines: string[] = [];
  const base = processHost();
  const environment: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base.environment)) {
    if (key.startsWith('TEMRAX_')) continue;
    environment[key] = value;
  }
  environment.HOME = home;
  environment.USERPROFILE = home;
  environment.APPDATA = join(home, 'AppData', 'Roaming');
  environment.LOCALAPPDATA = join(home, 'AppData', 'Local');
  environment.XDG_CONFIG_HOME = join(home, '.config');
  environment.XDG_DATA_HOME = join(home, '.local', 'share');
  delete environment.CODEX_HOME;
  delete environment.CLAUDE_CONFIG_DIR;
  delete environment.GITHUB_TOKEN;
  delete environment.GH_TOKEN;
  const host = {
    ...base,
    home,
    environment,
    write: (line: string) => {
      lines.push(line);
    },
    output: () => {},
  };
  return { host, lines };
}

/** Axis 1 (`verdicts-read` & `verdicts-history`): N canonical review-verdict-v4 records. */
export async function buildVerdictFixture(
  dir: string,
  git: string,
  count: number,
  pathCount = 400,
): Promise<Record<string, string>> {
  const repo = join(dir, 'repo.git');
  mkdirSync(repo, { recursive: true });
  runGit(git, repo, ['init', '--quiet', '--bare', '--template=']);
  const sharedPaths = Array.from(
    { length: pathCount },
    (_, index) =>
      `packages/mod-${String(Math.floor(index / 25)).padStart(2, '0')}/src/unit-${String(index).padStart(4, '0')}.ts`,
  );
  const rules = hex('rules');
  const order = hex('order');
  const profileDigest = hex('profile');
  const baseObj = hex('base-oid', 40);
  await fastImport(git, repo, async (send) => {
    for (let i = 0; i < count; i += 1) {
      const verdict: Verdict = {
        schemaVersion: 4,
        kind: 'verdict',
        binding: {
          repository: 'example/age-probe',
          pullRequest: 1000 + i,
          base: baseObj,
          head: hex(`head-${i}`, 40),
          view: {
            sha256: hex(`view-${i}`),
            paths: sharedPaths,
          },
          diff: hex(`diff-${i}`),
          request: hex(`req-${i}`),
          attachments: [],
          omissions: [],
          authors: [{ kind: 'author', family: 'gemini', model: 'probe-author' }],
          assignment: { role: 'review', round: 1 },
        },
        profile: {
          requested: 'openai-review',
          used: {
            id: 'openai-review',
            provider: 'openai',
            family: 'gpt',
            model: 'probe-reviewer',
            effort: 'high',
          },
          switches: [],
        },
        job: { id: `job-${i}`, result: hex(`job-result-${i}`) },
        readProfile: 'strict',
        familyMode: 'cross-family',
        verdictLine: 'VERDICT: APPROVE',
        findings: { blocker: 0, major: 0, minor: 0 },
        team: null,
        contentKey: {
          judged: [
            { path: sharedPaths[0] ?? 'src/a.ts', base: hex(`b-${i}`), candidate: hex(`c-${i}`) },
          ],
          imports: [],
          rules,
          order,
          profile: profileDigest,
        },
        toolRevision: '1.3.0',
      };
      const text = canonicalGovernanceText(verdict);
      if (i === 0) parseGovernanceRecord(text, 'verdict');
      const body = Buffer.from(text, 'utf8');
      const name = createHash('sha256').update(body).digest('hex');
      const stamp = `Temrax verify <verify@temrax.invalid> ${1700000000 + i} +0000`;
      await send(
        `commit refs/temrax/verdicts\nauthor ${stamp}\ncommitter ${stamp}\ndata 15\ntemrax verdict\n\nM 100644 inline ${name}\ndata ${body.length}\n`,
      );
      await send(body);
      await send('\n');
    }
  });
  return { repo, count: String(count) };
}

/** Axis 2 (`decisions`): N canonical direct-delivery gate-decision v2 records. */
export async function buildDecisionFixture(
  dir: string,
  git: string,
  count: number,
): Promise<Record<string, string>> {
  const repo = join(dir, 'repo.git');
  mkdirSync(repo, { recursive: true });
  runGit(git, repo, ['init', '--quiet', '--bare', '--template=']);
  await fastImport(git, repo, async (send) => {
    for (let i = 0; i < count; i += 1) {
      const decision: DirectGateDecision = {
        schemaVersion: 2,
        kind: 'gate-decision',
        decision: 'merge',
        effectLevel: 'required',
        subject: {
          host: 'gitbox.invalid',
          port: null,
          path: 'team/age-probe',
          target: 'main',
          base: hex(`dec-base-${i}`, 40),
          head: hex(`dec-head-${i}`, 40),
          tree: hex(`dec-tree-${i}`, 40),
        },
        inputs: { verify: hex(`dec-verify-${i}`) },
      };
      const text = canonicalGovernanceText(decision);
      if (i === 0) parseGovernanceRecord(text, 'gate-decision');
      const body = Buffer.from(text, 'utf8');
      const name = createHash('sha256').update(body).digest('hex');
      const stamp = `Temrax verify <verify@temrax.invalid> ${1700000000 + i} +0000`;
      await send(
        `commit refs/temrax/decisions\nauthor ${stamp}\ncommitter ${stamp}\ndata 21\ntemrax gate-decision\n\nM 100644 inline ${name}\ndata ${body.length}\n`,
      );
      await send(body);
      await send('\n');
    }
  });
  return { repo, count: String(count) };
}

function writeSampleNodeProject(work: string): void {
  mkdirSync(join(work, 'src'), { recursive: true });
  mkdirSync(join(work, 'test'), { recursive: true });
  writeFileSync(
    join(work, 'package.json'),
    JSON.stringify(
      {
        name: 'age-probe-fixture',
        version: '1.0.0',
        private: true,
        type: 'module',
        scripts: { test: 'node --test' },
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(
    join(work, 'package-lock.json'),
    JSON.stringify(
      {
        name: 'age-probe-fixture',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: { '': { name: 'age-probe-fixture', version: '1.0.0' } },
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(join(work, 'src', 'math.mjs'), 'export function add(a, b) { return a + b; }\n');
  writeFileSync(
    join(work, 'test', 'math.test.mjs'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from '../src/math.mjs';\ntest('adds', () => assert.equal(add(2, 3), 5));\n",
  );
  writeFileSync(
    join(work, 'temrax.config.json'),
    JSON.stringify(
      {
        schemaVersion: 10,
        operation: { mode: 'single-user' },
        evidence: {
          verify: { effectLevel: 'required', stateDir: 'verify' },
          stack: { adapter: 'node', checks: [] },
        },
        observation: {
          destination: 'file',
          namespace: 'observation',
          freeText: false,
          paths: 'shorten',
        },
      },
      null,
      2,
    ) + '\n',
  );
}

/** Axis 3 (`runs`): N prior completed verify runs in journal/evidence/results. */
export async function buildRunsFixture(
  dir: string,
  git: string,
  count: number,
): Promise<Record<string, string>> {
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const home = join(dir, 'home');
  mkdirSync(origin, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  createPrivateFolder(join(home, '.temrax'), process.platform, process.env);
  runGit(git, origin, ['init', '--quiet', '--bare', '--initial-branch=main']);
  runGit(git, work, ['init', '--quiet', '--initial-branch=main']);
  runGit(git, work, ['remote', 'add', 'origin', origin]);
  writeSampleNodeProject(work);
  runGit(git, work, ['add', '-A']);
  runGit(git, work, ['commit', '--quiet', '-m', 'Initial project']);
  runGit(git, work, ['push', '--quiet', '-u', 'origin', 'main']);
  runGit(git, work, ['remote', 'set-head', 'origin', 'main']);
  const base = runGit(git, work, ['rev-parse', 'HEAD']);

  // Seed one real verify run on a branch so we replicate real canonical artifacts.
  runGit(git, work, ['switch', '--quiet', '-c', 'feat/delivery']);
  writeFileSync(
    join(work, 'src', 'math.mjs'),
    'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a * b; }\n',
  );
  runGit(git, work, ['add', 'src/math.mjs']);
  runGit(git, work, ['commit', '--quiet', '-m', 'Add mul']);
  const head = runGit(git, work, ['rev-parse', 'HEAD']);

  const { host, lines } = createSilentHost(home);
  const exit = await run(
    ['verify', 'run', '--repository', work, '--base', base, '--git', git],
    host,
  );
  if (exit !== 0) throw new Error(`Seed verify run failed (${exit}): ${lines.join('\n')}`);
  const parsed = JSON.parse(lines.at(-1)!) as { resultFile: string; green: string };

  const places = verifyPlaces(placesOf(home).state);
  const seedResult = parseVerifyResult(readFileSync(parsed.resultFile, 'utf8'));
  const seedRunId = seedResult.run;
  const seedGreenFile = join(places.evidence, parsed.green.slice(0, 2), parsed.green);
  const seedGreen = parseVerifyRecord(readFileSync(seedGreenFile, 'utf8'), 'green-record');

  // Locate the exact journal store directory that holds the seed run (`journal/<store>/<run>/green`).
  let journalStoreDir = places.journal;
  if (!existsSync(join(places.journal, seedGreen.run, 'green'))) {
    const storeDirs = readdirSync(places.journal, { withFileTypes: true }).filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(places.journal, entry.name, seedGreen.run, 'green')),
    );
    if (storeDirs.length !== 1) {
      throw new Error(`Expected one journal store directory for seed run ${seedGreen.run}`);
    }
    journalStoreDir = join(places.journal, storeDirs[0]!.name);
  }
  if (readGreenPointer(journalStoreDir, seedGreen.run) !== parsed.green) {
    throw new Error('Seed green pointer unreadable through production reader');
  }

  for (let i = 1; i < count; i += 1) {
    const journalRunId = hex(`prior-run-${i}`).slice(0, 32);
    const resultRunId = hex(journalRunId);
    const priorCandidate = hex(`prior-head-${i}`, 40);
    const priorTree = hex(`prior-tree-${i}`, 40);
    const startedMs = 1700000000000 + i * 2000;
    const priorResult = {
      ...seedResult,
      run: resultRunId,
      candidate: priorCandidate,
      tree: priorTree,
      timing: {
        startedAt: new Date(startedMs).toISOString(),
        endedAt: new Date(startedMs + 500).toISOString(),
      },
    };
    const priorResultText = canonicalJson(priorResult);
    if (i === 1 || i === count - 1) parseVerifyResult(priorResultText);
    const resultFolder = join(places.results, resultRunId);
    mkdirSync(resultFolder, { recursive: true });
    writeFileSync(join(resultFolder, 'verify-result.json'), priorResultText);

    const priorGreen = {
      ...seedGreen,
      run: journalRunId,
      binding: {
        ...seedGreen.binding,
        head: priorCandidate,
        tree: priorTree,
      },
    };
    const priorGreenText = canonicalJson(priorGreen);
    if (i === 1 || i === count - 1) parseVerifyRecord(priorGreenText, 'green-record');
    const greenBytes = Buffer.from(priorGreenText, 'utf8');
    const greenDigest = createHash('sha256').update(greenBytes).digest('hex');
    const evidenceBucket = join(places.evidence, greenDigest.slice(0, 2));
    mkdirSync(evidenceBucket, { recursive: true });
    writeFileSync(join(evidenceBucket, greenDigest), greenBytes);

    const journalFolder = join(journalStoreDir, journalRunId);
    mkdirSync(journalFolder, { recursive: true });
    writeFileSync(join(journalFolder, 'green'), `${canonicalJson({ green: greenDigest })}\n`);
    if (i === 1 || i === count - 1) {
      if (readGreenPointer(journalStoreDir, journalRunId) !== greenDigest) {
        throw new Error(`Replicated green pointer unreadable for ${journalRunId}`);
      }
    }
  }

  // Keep the real seed run intact so deliveryGreen / observe scan all N runs.
  if (!existsSync(join(places.results, seedRunId, 'verify-result.json'))) {
    throw new Error('Seed verify result missing after fixture setup');
  }
  const obsRoot = join(dir, 'obs');
  const emptyClaude = join(dir, 'claude-empty');
  const emptyCodex = join(dir, 'codex-empty');
  mkdirSync(obsRoot, { recursive: true });
  mkdirSync(emptyClaude, { recursive: true });
  mkdirSync(emptyCodex, { recursive: true });
  return { work, home, base, head, obsRoot, emptyClaude, emptyCodex, journalStoreDir };
}

/** Axis 4 (`jobs`): N retired supervisor generation folders in shared `places.gitJobDirectory`. */
export async function buildJobsFixture(
  dir: string,
  git: string,
  count: number,
): Promise<Record<string, string>> {
  const work = join(dir, 'work');
  const home = join(dir, 'home');
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  const places = placesOf(home);
  createPrivateFolder(places.root, process.platform, process.env);
  createPrivateFolder(places.state, process.platform, process.env);
  createPrivateFolder(places.gitJobDirectory, process.platform, process.env);

  runGit(git, work, ['init', '--quiet', '--initial-branch=main']);
  writeSampleNodeProject(work);
  runGit(git, work, ['add', '-A']);
  runGit(git, work, ['commit', '--quiet', '-m', 'Base commit']);
  const base = runGit(git, work, ['rev-parse', 'HEAD']);
  writeFileSync(
    join(work, 'src', 'math.mjs'),
    'export function add(a, b) { return a + b; }\nexport const version = 2;\n',
  );
  runGit(git, work, ['add', 'src/math.mjs']);
  runGit(git, work, ['commit', '--quiet', '-m', 'Candidate commit']);
  const candidate = runGit(git, work, ['rev-parse', 'HEAD']);

  // Run one real review/preliminary Git read so the platform supervisor creates generation-1.
  const { host } = createSilentHost(home);
  const seedView = await readView(
    host,
    places,
    { repository: work, base, candidate, git },
    { exclude: [], secretPatterns: [] },
    Date.now() + 60_000,
  );
  if (!('view' in seedView)) {
    throw new Error(`Seed readView failed: ${JSON.stringify(seedView)}`);
  }

  const existing = readdirSync(places.gitJobDirectory)
    .filter((name) => name.startsWith('generation-'))
    .sort((a, b) => Number(a.slice(11)) - Number(b.slice(11)));
  if (existing.length === 0) throw new Error('Seed readView created no generation folder');
  const templateFolder = join(places.gitJobDirectory, existing.at(-1)!);
  const startGen = existing.length + 1;
  for (let gen = startGen; gen <= count; gen += 1) {
    cpSync(templateFolder, join(places.gitJobDirectory, `generation-${gen}`), { recursive: true });
  }
  return { work, home, base, candidate };
}

/** Axis 5 (`commits`): N linear commits on main + the exact same 1-file delivery branch. */
export async function buildCommitsFixture(
  dir: string,
  git: string,
  count: number,
): Promise<Record<string, string>> {
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const home = join(dir, 'home');
  mkdirSync(origin, { recursive: true });
  mkdirSync(home, { recursive: true });
  createPrivateFolder(join(home, '.temrax'), process.platform, process.env);
  runGit(git, origin, ['init', '--quiet', '--bare', '--initial-branch=main']);

  // Seed base project files in commit 1, then N-1 lightweight history commits via fast-import.
  const pkgJson = Buffer.from(
    JSON.stringify(
      {
        name: 'age-probe-commits',
        version: '1.0.0',
        private: true,
        type: 'module',
        scripts: { test: 'node --test' },
      },
      null,
      2,
    ) + '\n',
  );
  const lockJson = Buffer.from(
    JSON.stringify(
      {
        name: 'age-probe-commits',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: { '': { name: 'age-probe-commits', version: '1.0.0' } },
      },
      null,
      2,
    ) + '\n',
  );
  const mathSrc = Buffer.from('export function add(a, b) { return a + b; }\n');
  const mathTest = Buffer.from(
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from '../src/math.mjs';\ntest('adds', () => assert.equal(add(2, 3), 5));\n",
  );
  const configJson = Buffer.from(
    JSON.stringify(
      {
        schemaVersion: 10,
        operation: { mode: 'single-user' },
        evidence: {
          verify: { effectLevel: 'required', stateDir: 'verify' },
          stack: { adapter: 'node', checks: [] },
        },
        observation: {
          destination: 'file',
          namespace: 'observation',
          freeText: false,
          paths: 'shorten',
        },
      },
      null,
      2,
    ) + '\n',
  );

  await fastImport(git, origin, async (send) => {
    const stamp0 = `Age Probe <age-probe@temrax.invalid> 1700000000 +0000`;
    await send(
      `commit refs/heads/main\nauthor ${stamp0}\ncommitter ${stamp0}\ndata 15\nInitial project\n`,
    );
    for (const [path, body] of [
      ['package.json', pkgJson],
      ['package-lock.json', lockJson],
      ['src/math.mjs', mathSrc],
      ['test/math.test.mjs', mathTest],
      ['temrax.config.json', configJson],
    ] as const) {
      await send(`M 100644 inline ${path}\ndata ${body.length}\n`);
      await send(body);
      await send('\n');
    }
    for (let i = 1; i < count; i += 1) {
      const stamp = `Age Probe <age-probe@temrax.invalid> ${1700000000 + i} +0000`;
      const entry = Buffer.from(`commit-${i}\n`);
      await send(
        `commit refs/heads/main\nauthor ${stamp}\ncommitter ${stamp}\ndata 12\nHistory step\nM 100644 inline history.txt\ndata ${entry.length}\n`,
      );
      await send(entry);
      await send('\n');
    }
  });

  runGit(git, dir, ['clone', '--quiet', origin, work]);
  const base = runGit(git, work, ['rev-parse', 'HEAD']);
  runGit(git, work, ['switch', '--quiet', '-c', 'feat/delivery']);
  writeFileSync(
    join(work, 'src', 'math.mjs'),
    'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n',
  );
  runGit(git, work, ['add', 'src/math.mjs']);
  runGit(git, work, ['commit', '--quiet', '-m', 'Add sub']);
  runGit(git, work, ['push', '--quiet', '-u', 'origin', 'feat/delivery']);
  const head = runGit(git, work, ['rev-parse', 'HEAD']);
  const obsRoot = join(dir, 'obs');
  const emptyClaude = join(dir, 'claude-empty');
  const emptyCodex = join(dir, 'codex-empty');
  mkdirSync(obsRoot, { recursive: true });
  mkdirSync(emptyClaude, { recursive: true });
  mkdirSync(emptyCodex, { recursive: true });
  return { work, home, base, head, obsRoot, emptyClaude, emptyCodex };
}
