// Run from the clean main-history commit under consideration. All remote
// operations are reads. A result is evidence, never an instruction to publish.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkCandidateTag,
  checkTag,
  checkManifests,
  readWorkspace,
  releaseSet,
} from './release.ts';
import { checkWorkflows } from './release-workflows.ts';
import { checkArtifact } from './release-check/artifact.ts';
import {
  checkDeployment,
  deploymentResult,
  checkHistory,
  checkLanding,
  download,
  get,
  proof,
  protections,
  type Cut,
  type Get,
} from './release-check/actions.ts';
import { older, preflight } from './release-check/registry.ts';
import { versionDiff, patchAfter } from '../packages/verify/src/version-diff.ts';

// A minor pull request takes the normal checks, so no pure version diff vouches for its metadata.
const opensMinor = (cut: Cut) => !cut.candidate && cut.final.endsWith('.0');

export function parseCheck(args: readonly string[]) {
  const [operation, pr, sha, tag, id1, id2] = args;
  const direct = !!tag && /^v(0|[1-9]\d*)\.((0|[1-9]\d*)\.[1-9]\d*|[1-9]\d*\.0)$/.test(tag);
  assert(
    sha &&
      /^[a-f0-9]{40}$/.test(sha) &&
      tag &&
      (direct
        ? (operation === 'inspect' && args.length === 4) ||
          ((operation === 'waiting' || operation === 'verify') && args.length === 5)
        : /^v\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(tag) &&
          ((operation === 'inspect' && (args.length === 4 || args.length === 5)) ||
            ((operation === 'compare' || operation === 'verify') && args.length === 6))),
    'expected inspect PR SHA FINAL, waiting|verify PR SHA FINAL RUN or the candidate procedure',
  );
  const candidate = direct ? '' : tag;
  const candidateRun = direct ? undefined : id1,
    finalRun = direct ? id1 : id2;
  function id(value: string) {
    assert(
      /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)),
      'expected a numeric id',
    );
    return Number(value);
  }

  return {
    operation,
    cut: {
      pr: id(pr!),
      sha,
      candidate,
      final: tag.split('-rc.')[0]!,
      candidateRun: candidateRun === undefined ? undefined : id(candidateRun),
      finalRun: finalRun === undefined ? undefined : id(finalRun),
    },
  };
}

function git(...args: string[]) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function checkRefs(cut: Cut, listing: string) {
  const refs = new Map(
    listing.split(/\r?\n/).map((line) => {
      const [sha, ref] = line.split('\t');
      assert(ref && sha && /^[a-f0-9]{40}$/.test(sha), 'unreadable remote refs');
      return [ref, sha];
    }),
  );
  assert(refs.has('refs/heads/main'), 'missing main');
  for (const [tag, id] of [
    [cut.candidate, cut.candidateRun],
    [cut.final, cut.finalRun],
  ] as const) {
    if (!tag) {
      assert(
        ![...refs.keys()].some((ref) => ref.startsWith('refs/tags/' + cut.final + '-rc.')),
        'unexpected patch candidate',
      );
      continue;
    }
    const key = 'refs/tags/' + tag;
    assert(!refs.has('refs/heads/' + tag), 'branch shadows release tag');
    assert(
      (refs.get(key + '^{}') ?? refs.get(key)) === (id === undefined ? undefined : cut.sha),
      'unexpected remote tag state for ' + tag,
    );
  }
  return refs.get('refs/heads/main')!;
}

function remote(cut: Cut) {
  const main = checkRefs(
    cut,
    git('ls-remote', 'origin', 'refs/heads/main', 'refs/heads/v*', 'refs/tags/v*'),
  );
  assert(
    git('rev-list', '--first-parent', main).split(/\r?\n/).includes(cut.sha),
    'release commit missing from main history',
  );
}

function source(cut: Cut, resultOnly: boolean) {
  assert(
    git('rev-parse', 'HEAD') === cut.sha && git('status', '--porcelain') === '',
    'expected a clean release commit',
  );
  for (const args of [['origin'], ['--push', 'origin']])
    assert(
      /^(?:https:\/\/github\.com\/|git@github\.com:)temrax\/temrax(?:\.git)?$/.test(
        git('remote', 'get-url', ...args),
      ),
      'unexpected origin',
    );
  const read = (path: string) => readFileSync(path, 'utf8');
  const workspace = readWorkspace('.');
  const set = releaseSet(workspace);
  const metadata = !!cut.candidate || opensMinor(cut);
  if (resultOnly && !metadata) return { set, notes: '' };
  const changes = read('CHANGELOG.md');
  const names = new Set(workspace.map((p) => p.manifest.name));
  assert(names.size === workspace.length, 'duplicate workspace name');
  if (metadata)
    for (const { manifest } of set) {
      assert(/^(?:temrax|@temrax\/[a-z0-9-]+)$/.test(manifest.name), 'unexpected package name');
      for (const field of ['dependencies', 'optionalDependencies'] as const) {
        for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
          if (names.has(name) || name.startsWith('@temrax/'))
            assert(names.has(name) && spec === 'workspace:' + manifest.version, 'unpinned ' + name);
        }
      }
    }
  const problems = metadata
    ? [
        ...checkManifests(set, JSON.parse(read('package.json')).engines.node),
        ...checkTag(cut.final, set, changes),
        ...(cut.candidate ? checkCandidateTag(cut.candidate, set, changes) : []),
        ...checkWorkflows((file) => read(join('.github/workflows', file))),
      ]
    : [];
  assert(!problems.length, problems.join('\n'));
  const notes = changes
    .split(/(?=^## )/m)
    .find((section) => section.match(/^## \[?([\d.]+)/)?.[1] === cut.final.slice(1));
  assert(notes, 'release notes missing');
  return { set, notes: notes.trim() };
}

type Inputs = ReturnType<typeof source>;
interface Reads {
  api: Get;
  archive: typeof download;
  refs: typeof remote;
  npm?: (url: string) => Promise<Response>;
  version?: typeof mergedVersion;
  now: () => number;
}

function checkedBuild(reads: Reads, cut: Cut, stage: Parameters<typeof proof>[2], inputs: Inputs) {
  const result = proof(reads.api, cut, stage, reads.now());
  const { artifact, run } = result;
  const bytes = reads.archive(artifact.id);
  assert(bytes.length === artifact.size_in_bytes, 'artifact size mismatch');
  const checked = checkArtifact(bytes, artifact.digest, inputs.set);
  return {
    checked,
    result,
    summary: {
      run: run.html_url,
      attempt: run.run_attempt,
      ...(result.recovered ? { recovered: result.recovered } : {}),
      artifact: artifact.id,
      expires: artifact.expires_at,
      zip: artifact.digest,
      manifest: checked.manifestSha256,
    },
  };
}

export function sameBuild(
  candidate: ReturnType<typeof checkArtifact>,
  final: ReturnType<typeof checkArtifact>,
) {
  assert(candidate.manifestSha256 === final.manifestSha256, 'manifest mismatch');
  assert.deepEqual(candidate.digests, final.digests, 'package digests differ');
}

// Read both sides again at handoff. Neither the result nor any caller-supplied
// file can stand in for remote state or the owner's instruction.
export async function observe(
  { operation, cut }: ReturnType<typeof parseCheck>,
  inputs: Inputs,
  reads: Reads,
) {
  const { api, now } = reads;
  const started = new Date(now()).toISOString();
  reads.refs(cut);
  const patch = !cut.candidate && !opensMinor(cut);
  const change = patch ? await reads.version?.(cut.sha) : undefined;
  const pure = change?.version === cut.final.slice(1);
  const ci = checkLanding(api, cut, pure ? change.parent : undefined);
  const summary = {
    ...cut,
    ci,
    started,
    packages: inputs.set.length,
    authority: 'shared login, owner alone approves deployment',
  };
  const stage = operation === 'verify' ? 'published' : 'waiting';
  const access = protections(api);
  const previous = checkHistory(api, cut);
  assert(older(previous, cut.final.slice(1)), 'release must advance the version');
  if (patch) assert(pure, 'expected a pure patch version PR on the published line');
  if (operation === 'verify' || operation === 'waiting') {
    const deployment = deploymentResult(api, cut, stage, now());
    checkDeployment(api, cut, stage, access);
    return {
      ...summary,
      status: stage === 'published' ? 'VERIFIED' : 'WAITING',
      deployment,
      finalProof: undefined,
      accountSettings: 'unverified',
      provenanceSignatures: 'not checked',
    };
  }
  if (!cut.candidate) {
    const registry = await preflight(inputs.set, previous, undefined, reads.npm);
    assert(
      !registry.present && !registry.newNames.length && !registry.setup.length,
      'patch needs existing publishers and unused versions',
    );
    assert.equal(checkHistory(api, cut), previous, 'release history changed');
    assert.deepEqual(protections(api), access, 'deployment protections changed');
    reads.refs(cut);
    return {
      ...summary,
      ...registry,
      status: 'INSPECTED',
      notes: inputs.notes,
      finalProof: undefined,
    };
  }
  const rc =
    cut.candidateRun === undefined ? undefined : checkedBuild(reads, cut, 'candidate', inputs);
  const final = cut.finalRun === undefined ? undefined : checkedBuild(reads, cut, stage, inputs);
  if (final) {
    // Enforce the shared limit on the two original receipts.
    assert(
      rc!.summary.attempt === 1 || final.summary.attempt === 1,
      'more than one repeated release proof',
    );
    sameBuild(rc!.checked, final.checked);
  }
  function refresh() {
    assert(previous === checkHistory(api, cut), 'release history changed');
    assert.deepEqual(protections(api), access, 'deployment protections changed');
    if (rc) {
      const current = proof(api, cut, 'candidate', now());
      assert.equal(current.run.run_attempt, rc.summary.attempt, 'candidate attempt changed');
      assert.deepEqual(current.artifact, rc.result.artifact, 'candidate changed');
    }
    if (final) {
      const current = proof(api, cut, stage, now());
      assert.equal(current.run.run_attempt, final.summary.attempt, 'final attempt changed');
      assert.deepEqual(current.artifact, final.result.artifact, 'final changed');
      checkDeployment(api, cut, stage, access);
    }
    reads.refs(cut);
  }
  const evidence = {
    ...summary,
    candidateProof: rc?.summary,
    finalProof: final?.summary,
    digests: rc?.checked.digests,
  };
  const registry = await preflight(
    inputs.set,
    previous,
    rc?.checked.manifest,
    reads.npm,
    final ? 'compare' : 'inspect',
  );
  assert(
    !patchAfter(previous, cut.final.slice(1)) || registry.newNames.length || registry.setup.length,
    'use a single final tag for a routine patch',
  );
  refresh();
  if (!final)
    return {
      ...evidence,
      ...registry,
      status: rc ? 'CANDIDATE_PASSED' : 'INSPECTED',
      notes: inputs.notes,
      stopOn: 'changed commit, tags, trust, proof or lost consent',
    };
  if (registry.newNames.length)
    return {
      ...evidence,
      ...registry,
      status: 'ONBOARDING_REQUIRED',
      condition:
        'Only the owner can publish the listed new names from the checked final build. Keep deployment waiting and compare again.',
    };
  return {
    ...evidence,
    ...registry,
    status: registry.setup.length ? 'SETUP_REQUIRED' : 'MATCHED',
    deployment: final.summary.run,
    packagePages: registry.setup.map((name) => 'https://www.npmjs.com/package/' + name),
    condition:
      'Owner checks setup and first-use window before approval. Account settings unverified.',
  };
}

export async function mergedVersion(sha: string) {
  const base = git('--no-replace-objects', 'show', '-s', '--format=%P', sha);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const version = await versionDiff(
    async (args) => decoder.decode(execFileSync('git', ['--no-replace-objects', ...args])),
    base,
    sha,
  );
  return version ? { version, parent: base } : null;
}

if (import.meta.main) {
  try {
    const command = parseCheck(process.argv.slice(2));
    const result = await observe(
      command,
      source(command.cut, command.operation === 'verify' || command.operation === 'waiting'),
      {
        api: get,
        archive: download,
        refs: remote,
        version: mergedVersion,
        now: Date.now,
      },
    );
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(
      'Release check stopped:',
      error instanceof Error ? error.message : 'unexpected response',
    );
    process.exitCode = 1;
  }
}
