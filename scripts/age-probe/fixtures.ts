/**
 * Deterministic private-directory fixture builders for the age probe.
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
import { parseVerifyRecord, type GreenRecord } from '../../packages/schema/src/verify.ts';
import { canonicalJson } from '../../packages/verify/src/canonical.ts';
import {
  readGreenPointer,
  journalLine,
  loadJournal,
  readExecutionRecord,
} from '../../packages/verify/src/index.ts';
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
  environment.XDG_DATA_HOME = join(home, 'share');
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

/** `verdicts-read` & `verdicts-history`: N canonical review-verdict-v4 records. */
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

/** `decisions`: N canonical direct-delivery gate-decision v2 records. */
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
  return {
    repo,
    count: String(count),
    tip: runGit(git, repo, ['rev-parse', 'refs/temrax/decisions']),
  };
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

// One side branch gives observe distinct, resolvable commits without growing main.
async function priorCandidates(work: string, git: string, base: string, count: number) {
  if (!count) return [];
  const ref = 'refs/heads/prior';
  await fastImport(git, work, async (send) => {
    for (let i = 0; i < count; i++) {
      const stamp = `Age Probe <age-probe@temrax.invalid> ${1700000000 + i} +0000`;
      const body = String(i);
      const parent = i === 0 ? `from ${base}\n` : '';
      await send(
        `commit ${ref}\ncommitter ${stamp}\ndata 5\nprior\n${parent}M 100644 inline history.txt\ndata ${body.length}\n${body}\n`,
      );
    }
  });
  const commits = runGit(git, work, ['log', '--format=%H %T', base + '..' + ref]).split(/\r?\n/u);
  if (commits.length !== count) throw new Error('Missing prior commits');
  return commits.map((line) => {
    const [head, tree] = line.split(' ');
    return { head: head!, tree: tree! };
  });
}

// deliveryGreen checks the original and indexes every earlier dispatch, receipt and execution.
function journalTemplate(root: string, evidence: string, seed: GreenRecord) {
  const read = (digest: string) => readFileSync(join(evidence, digest.slice(0, 2), digest), 'utf8');
  const steps = loadJournal(root, seed.run).dispatches.map(({ dispatch, terminal }) => {
    if (terminal?.entry !== 'end') throw new Error('Missing seed completion');
    const record = parseVerifyRecord(read(terminal.record), 'step-record');
    if (record.origin !== 'fresh' || record.outcome !== 'passed')
      throw new Error('Expected fresh seed pass');
    return {
      dispatch: parseVerifyRecord(read(dispatch), 'dispatch'),
      record,
      execution: readExecutionRecord(read(terminal.execution)),
    };
  });
  if (!steps.length || steps.length !== seed.steps.length)
    throw new Error('Incomplete seed journal');
  const buckets = new Set<string>();
  function store(value: unknown) {
    const text = canonicalJson(value);
    const digest = hex(text);
    const folder = join(evidence, digest.slice(0, 2));
    if (!buckets.has(folder)) {
      mkdirSync(folder, { recursive: true });
      buckets.add(folder);
    }
    writeFileSync(join(folder, digest), text);
    return digest;
  }
  return (
    run: string,
    candidate: { head: string; tree: string },
    timing: { startedAt: string; endedAt: string },
  ) => {
    const binding = { ...seed.binding, ...candidate };
    const folder = join(root, run);
    mkdirSync(folder);
    let journal = journalLine({ entry: 'run', schemaVersion: 1, run });
    const priorSteps = steps.map((step) => {
      const { sequence } = step.dispatch;
      const dispatch = store({ ...step.dispatch, run, binding, startedAt: timing.startedAt });
      const record = store({
        ...step.record,
        run,
        receipt: { ...step.record.receipt, dispatch, endedAt: timing.endedAt },
      });
      const execution = store({ ...step.execution, dispatch, endedAt: timing.endedAt });
      journal += journalLine({ entry: 'start', sequence, dispatch });
      journal += journalLine({ entry: 'end', sequence, dispatch, record, execution });
      return { step: step.record.step, record };
    });
    const green = store({ ...seed, run, binding, steps: priorSteps, finishedAt: timing.endedAt });
    writeFileSync(join(folder, 'journal'), journal);
    writeFileSync(join(folder, 'green'), canonicalJson({ green }) + '\n');
  };
}

export function seedVerifyError(exit: number, lines: readonly string[]): Error {
  const last = lines.at(-1) || 'no answer';
  let detail = last;
  try {
    const answer = JSON.parse(last) as Record<string, unknown>;
    const code = answer.refusal ?? answer.code ?? answer.reason ?? answer.failure;
    if (typeof code === 'string') detail = code;
  } catch {
    // Keep a non-JSON diagnostic instead of replacing it with a parse error.
  }
  return new Error(`Seed verify run failed (${exit}): ${detail}`, { cause: lines });
}

export async function buildRunsFixture(
  dir: string,
  git: string,
  count: number,
  candidates: 'known' | 'unknown' = 'known',
): Promise<Record<string, string>> {
  const origin = join(dir, 'origin');
  const work = join(dir, 'work');
  const home = join(dir, 'home');
  mkdirSync(origin, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(home, { recursive: true });
  createPrivateFolder(join(home, '.temrax'), process.platform, process.env);
  runGit(git, origin, ['init', '--quiet', '--initial-branch=main', '--template=']);
  writeSampleNodeProject(origin);
  runGit(git, origin, ['add', '-A']);
  runGit(git, origin, ['commit', '--quiet', '-m', 'Initial project']);
  runGit(git, dir, ['clone', '--quiet', origin, work]);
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
  if (exit !== 0) throw seedVerifyError(exit, lines);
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

  const known = candidates === 'known';
  const commits = known ? await priorCandidates(work, git, base, count - 1) : [];
  const replicate = known ? journalTemplate(journalStoreDir, places.evidence, seedGreen) : null;
  // The real seed counts toward the known population. Replace its result for the all-foreign row.
  for (let i = known ? 1 : 0; i < count; i++) {
    const run = hex(`prior-run-${i}`).slice(0, 32);
    const resultRun = i === 0 ? seedRunId : hex(run);
    const candidate = known
      ? commits[i - 1]!
      : { head: hex(`prior-head-${i}`, 40), tree: hex(`prior-tree-${i}`, 40) };
    const startedMs = 1700000000000 + i * 2000;
    const timing = {
      startedAt: new Date(startedMs).toISOString(),
      endedAt: new Date(startedMs + 500).toISOString(),
    };
    const text = canonicalJson({
      ...seedResult,
      run: resultRun,
      candidate: candidate.head,
      tree: candidate.tree,
      timing,
    });
    if (i <= 1 || i === count - 1) parseVerifyResult(text);
    const folder = join(places.results, resultRun);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'verify-result.json'), text);
    replicate?.(run, candidate, timing);
  }

  const obsRoot = join(dir, 'obs');
  const emptyClaude = join(dir, 'claude-empty');
  const emptyCodex = join(dir, 'codex-empty');
  mkdirSync(obsRoot, { recursive: true });
  mkdirSync(emptyClaude, { recursive: true });
  mkdirSync(emptyCodex, { recursive: true });
  return {
    work,
    home,
    base,
    head,
    obsRoot,
    emptyClaude,
    emptyCodex,
    journalStoreDir,
    green: parsed.green,
    expected: String(known ? count : 0),
  };
}

/** `jobs`: N retired supervisor generation folders in shared `places.gitJobDirectory`. */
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
    throw new Error(`Seed readView failed: ${seedView.cause}`, { cause: seedView.failure });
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
  return { work, home, base, candidate, count: String(Math.max(count, existing.length)) };
}

/** `commits`: N linear commits on main + the exact same 1-file delivery branch. */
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
  const head = runGit(git, work, ['rev-parse', 'HEAD']);
  const obsRoot = join(dir, 'obs');
  const emptyClaude = join(dir, 'claude-empty');
  const emptyCodex = join(dir, 'codex-empty');
  mkdirSync(obsRoot, { recursive: true });
  mkdirSync(emptyClaude, { recursive: true });
  mkdirSync(emptyCodex, { recursive: true });
  return { work, home, base, head, obsRoot, emptyClaude, emptyCodex };
}
