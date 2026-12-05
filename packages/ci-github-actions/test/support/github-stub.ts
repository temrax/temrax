// An invented GitHub for the tests: it answers `gh api` argument vectors in memory, holds one
// repository with branches, workflow runs and artifacts, and runs a toy CI job per shard that
// writes its artifact folder with the CI-artifact evidence store. No process, no network.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CiDispatchRecord, CiShardResult } from '@temrax/core/ci';
import type { GhAnswer, GhRunner } from '../../src/gh.ts';
import { artifactEvidenceStore, writeShardResult } from '../../src/artifact-store.ts';
import { writeZip, type ZipEntry } from './zip.ts';

export const repository = 'toy-owner/toy-repo';
export const workflow = 'temrax-verify.yml';
export const head = 'a1'.repeat(20);
export const otherHead = 'b2'.repeat(20);
export const step = (digit: string) => digit.repeat(64);
export const binding = { repository, workflow, ref: 'main', shards: 2 };
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const encode = (text: string) => new TextEncoder().encode(text);

export interface StubArtifact {
  id: number;
  name: string;
  bytes: Uint8Array;
  expired: boolean;
  run: number | null;
  head: string;
}
export interface StubRun {
  id: number;
  repository: string;
  path: string;
  event: string;
  head: string;
  branch: string | null;
  title: string;
  attempt: number;
  status: string;
  conclusion: string | null;
  artifacts: StubArtifact[];
  request: CiDispatchRecord | null;
}
export interface Call {
  readonly args: readonly string[];
  readonly input: string | null;
}
export type Outcome = 'passed' | 'failed' | 'blocked';

const fixedArgs = [
  'api',
  '--hostname',
  'github.com',
  '--method',
  'GET',
  '--header',
  'Accept: application/vnd.github+json',
  '--header',
  'X-GitHub-Api-Version: 2022-11-28',
];

export class GitHubStub implements GhRunner {
  readonly calls: Call[] = [];
  readonly unexpected: Call[] = [];
  readonly branches = new Map<string, string>([['main', head]]);
  readonly runs: StubRun[] = [];
  /** Replaces the answer of the next calls whose endpoint matches. */
  readonly answers: { match: RegExp; answer: GhAnswer | (() => GhAnswer) }[] = [];
  private nextId = 47_000_000_001;
  /** What a dispatch creates; by default one queued run at the branch's head. */
  dispatched: (body: { ref: string; inputs: Record<string, string> }, path: string) => void = (
    body,
    path,
  ) => {
    this.addRun({
      path,
      // A dispatch of a full branch reference runs that branch; anything else is not a branch.
      branch: body.ref.startsWith('refs/heads/') ? body.ref.slice(11) : null,
      head: this.branches.get(body.ref.replace(/^refs\/heads\//, '')) ?? otherHead,
      title: `temrax verify ${body.inputs.nonce}`,
      request: JSON.parse(body.inputs.request!),
    });
  };

  addRun(fields: Partial<StubRun>): StubRun {
    const run: StubRun = {
      id: this.nextId++,
      repository,
      path: `.github/workflows/${workflow}`,
      event: 'workflow_dispatch',
      head,
      branch: 'main',
      title: 'temrax verify ' + '0'.repeat(32),
      attempt: 1,
      status: 'queued',
      conclusion: null,
      artifacts: [],
      request: null,
      ...fields,
    };
    this.runs.push(run);
    return run;
  }

  addArtifact(run: StubRun, name: string, bytes: Uint8Array, fields: Partial<StubArtifact> = {}) {
    const artifact = {
      id: this.nextId++,
      name,
      bytes,
      expired: false,
      run: run.id,
      head: run.head,
      ...fields,
    };
    run.artifacts.push(artifact);
    return artifact;
  }

  /**
   * Ends `run` with `conclusion`; for `success` and `failure` each shard's toy job writes its
   * artifact, unless `skip` names the shard. `outcome` decides each step; `change` edits a
   * shard's result before it is written.
   */
  complete(
    run: StubRun,
    conclusion: string,
    options: {
      outcome?: (step: string) => Outcome;
      skip?: readonly number[];
      change?: (result: Record<string, any>, index: number) => void;
    } = {},
  ): void {
    run.status = 'completed';
    run.conclusion = conclusion;
    const request = run.request;
    if (!request || (conclusion !== 'success' && conclusion !== 'failure')) return;
    for (const [slot, steps] of request.shards.entries()) {
      const index = slot + 1;
      if (options.skip?.includes(index)) continue;
      const bytes = toyJob(request, String(run.id), index, steps, options);
      this.addArtifact(run, `temrax-${request.nonce}-${index}`, bytes);
    }
  }

  async run(args: readonly string[], input: Uint8Array | null, limit: number): Promise<GhAnswer> {
    const call = {
      args: [...args],
      input: input === null ? null : new TextDecoder().decode(input),
    };
    this.calls.push(call);
    const endpoint = args.at(-1)!;
    const post = args[4] === 'POST';
    const expected = post
      ? [...fixedArgs.slice(0, 4), 'POST', ...fixedArgs.slice(5), '--input', '-', endpoint]
      : [...fixedArgs, endpoint];
    if (args.length !== expected.length || args.some((arg, index) => arg !== expected[index])) {
      this.unexpected.push(call);
      return { exit: 1, stdout: new Uint8Array() };
    }
    const replaced = this.answers.findIndex(({ match }) => match.test(endpoint));
    if (replaced >= 0) {
      const { answer } = this.answers.splice(replaced, 1)[0]!;
      return typeof answer === 'function' ? answer() : answer;
    }
    const answer = this.route(endpoint, post, call.input);
    if (answer === null) {
      this.unexpected.push(call);
      return { exit: 1, stdout: new Uint8Array() };
    }
    return answer.stdout.length > limit ? { exit: null, stdout: new Uint8Array() } : answer;
  }

  private route(endpoint: string, post: boolean, input: string | null): GhAnswer | null {
    const base = `repos/${repository}`;
    if (!endpoint.startsWith(base + '/')) return null;
    const path = endpoint.slice(base.length);
    const json = (value: unknown) => ({ exit: 0, stdout: encode(JSON.stringify(value)) });
    let match: RegExpExecArray | null;
    if ((match = /^\/git\/ref\/heads\/(.+)$/.exec(path)) && !post) {
      const sha = this.branches.get(match[1]!);
      if (sha === undefined) return { exit: 1, stdout: new Uint8Array() };
      return json({
        ref: `refs/heads/${match[1]}`,
        node_id: 'toy',
        url: 'https://api.github.com/toy',
        object: { sha, type: 'commit', url: 'https://api.github.com/toy' },
      });
    }
    if ((match = /^\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path)) && post) {
      const body = JSON.parse(input!);
      this.dispatched(body, `.github/workflows/${match[1]}`);
      return { exit: 0, stdout: new Uint8Array() };
    }
    match =
      /^\/actions\/workflows\/([^/]+)\/runs\?event=workflow_dispatch&head_sha=([0-9a-f]{40})&per_page=100$/.exec(
        path,
      );
    if (match && !post) {
      const runs = this.runs.filter(
        (run) => run.path === `.github/workflows/${match![1]}` && run.head === match![2],
      );
      return json({ total_count: runs.length, workflow_runs: runs.map(runAnswer) });
    }
    if ((match = /^\/actions\/runs\/([0-9]+)\/artifacts\?per_page=100$/.exec(path)) && !post) {
      const run = this.runs.find(({ id }) => String(id) === match![1]);
      if (!run) return { exit: 1, stdout: new Uint8Array() };
      return json({
        total_count: run.artifacts.length,
        artifacts: run.artifacts.map(artifactAnswer),
      });
    }
    if ((match = /^\/actions\/artifacts\/([0-9]+)\/zip$/.exec(path)) && !post) {
      const artifact = this.runs
        .flatMap(({ artifacts }) => artifacts)
        .find(({ id }) => String(id) === match![1]);
      if (!artifact || artifact.expired) return { exit: 1, stdout: new Uint8Array() };
      return { exit: 0, stdout: artifact.bytes };
    }
    return null;
  }

  /** The endpoints called, in order, without the fixed arguments. */
  endpoints(): string[] {
    return this.calls.map(({ args }) => `${args[4]} ${args.at(-1)}`);
  }
}

function runAnswer(run: StubRun) {
  return {
    id: run.id,
    name: 'temrax-verify',
    node_id: 'toy',
    head_branch: run.branch,
    head_sha: run.head,
    path: run.path,
    display_title: run.title,
    run_number: 7,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    workflow_id: 99,
    run_attempt: run.attempt,
    url: 'https://api.github.com/toy',
    created_at: '2026-12-01T10:00:00Z',
    repository: { id: 1, full_name: run.repository, private: false },
    head_repository: { id: 1, full_name: run.repository },
  };
}

function artifactAnswer(artifact: StubArtifact) {
  return {
    id: artifact.id,
    node_id: 'toy',
    name: artifact.name,
    size_in_bytes: artifact.bytes.length,
    url: 'https://api.github.com/toy',
    archive_download_url: 'https://api.github.com/toy/zip',
    expired: artifact.expired,
    created_at: '2026-12-01T10:05:00Z',
    workflow_run:
      artifact.run === null
        ? null
        : {
            id: artifact.run,
            repository_id: 1,
            head_repository_id: 1,
            head_branch: 'main',
            head_sha: artifact.head,
          },
  };
}

/** A toy report of one step: invented bytes, different per step and outcome. */
export const toyReport = (step: string, outcome: Outcome) =>
  encode(
    `<testsuites><testsuite name="toy ${step.slice(0, 8)}" outcome="${outcome}"/></testsuites>\n`,
  );

/**
 * One shard job as the template runs it: each step's toy report goes into the shard's artifact
 * folder through the CI-artifact evidence store, then the shard's result; the folder is archived
 * as GitHub archives an uploaded artifact.
 */
export function toyJob(
  request: CiDispatchRecord,
  run: string,
  index: number,
  steps: readonly string[],
  options: {
    outcome?: (step: string) => Outcome;
    change?: (result: Record<string, any>, index: number) => void;
  } = {},
): Uint8Array {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-ci-job-'));
  try {
    const store = artifactEvidenceStore(folder);
    const obligations = [];
    for (const step of steps) {
      const outcome = options.outcome?.(step) ?? 'passed';
      const digest = sha256(toyReport(step, outcome));
      if (outcome !== 'blocked') void store.put(toyReport(step, outcome));
      obligations.push({ step, outcome, evidence: outcome === 'blocked' ? [] : [digest] });
    }
    const result: Record<string, any> = {
      schemaVersion: 1,
      kind: 'ci-shard-result',
      repository: request.repository,
      head: request.head,
      nonce: request.nonce,
      run,
      shard: index,
      shards: request.shards.length,
      obligations,
    };
    options.change?.(result, index);
    writeShardResult(folder, JSON.stringify(result));
    return archiveFolder(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The folder's `manifest.json` and `evidence/*` as an archive, names relative to the folder. */
export function archiveFolder(folder: string): Uint8Array {
  const entries: ZipEntry[] = [
    { name: 'manifest.json', bytes: readFileSync(join(folder, 'manifest.json')) },
  ];
  const evidence = join(folder, 'evidence');
  for (const name of existsSync(evidence) ? readdirSync(evidence).sort() : [])
    entries.push({ name: `evidence/${name}`, bytes: readFileSync(join(folder, 'evidence', name)) });
  return writeZip(entries);
}

/** A shard's archive written directly, for shapes the toy job cannot produce. */
export function shardArchive(
  result: CiShardResult | Record<string, any>,
  evidence: readonly Uint8Array[],
  extra: readonly ZipEntry[] = [],
): Uint8Array {
  return writeZip([
    { name: 'manifest.json', bytes: encode(JSON.stringify(result)) },
    ...evidence.map((bytes) => ({ name: `evidence/${sha256(bytes)}`, bytes })),
    ...extra,
  ]);
}

/** An evidence store in memory, as a caller's local store would hold it. */
export function memoryStore() {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    destination: 'local' as const,
    async put(bytes: Uint8Array) {
      const digest = sha256(bytes);
      entries.set(digest, new Uint8Array(bytes));
      return digest;
    },
    async get(digest: string) {
      return entries.get(digest) ?? null;
    },
  };
}
