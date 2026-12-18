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
  checkHistory,
  checkLanding,
  download,
  get,
  proof,
  protections,
  type Cut,
  type Get,
} from './release-check/actions.ts';
import { install, older, preflight, reconcile } from './release-check/registry.ts';

export function parseCheck(args: readonly string[]) {
  const [operation, pr, sha, candidate, candidateRun, finalRun] = args;
  assert(
    (operation === 'inspect' && (args.length === 4 || args.length === 5)) ||
      ((operation === 'compare' || operation === 'verify') && args.length === 6),
    'usage: release-check.ts inspect <pr> <sha> <candidate> [candidate-run] | compare|verify <pr> <sha> <candidate> <candidate-run> <final-run>',
  );
  function id(value: string) {
    assert(
      /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)),
      'expected a numeric id',
    );
    return Number(value);
  }
  assert(
    sha &&
      /^[a-f0-9]{40}$/.test(sha) &&
      candidate &&
      /^v\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(candidate),
    'expected full commit and exact candidate',
  );
  return {
    operation,
    cut: {
      pr: id(pr!),
      sha,
      candidate,
      final: candidate.split('-rc.')[0]!,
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

function source(cut: Cut) {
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
  const changes = read('CHANGELOG.md');
  const names = new Set(workspace.map((p) => p.manifest.name));
  assert(names.size === workspace.length, 'duplicate workspace name');
  for (const { manifest } of set) {
    assert(/^(?:temrax|@temrax\/[a-z0-9-]+)$/.test(manifest.name), 'unexpected package name');
    for (const field of ['dependencies', 'optionalDependencies'] as const) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        if (names.has(name) || name.startsWith('@temrax/'))
          assert(names.has(name) && spec === 'workspace:' + manifest.version, 'unpinned ' + name);
      }
    }
  }
  const problems = [
    ...checkManifests(set, JSON.parse(read('package.json')).engines.node),
    ...checkTag(cut.final, set, changes),
    ...checkCandidateTag(cut.candidate, set, changes),
    ...checkWorkflows((file) => read(join('.github/workflows', file))),
  ];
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
  installation: typeof install;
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
  const summary = {
    ...cut,
    started,
    packages: inputs.set.length,
    authority: 'shared login, owner alone approves deployment',
  };
  const stage = operation === 'verify' ? 'published' : 'waiting';
  reads.refs(cut);
  checkLanding(api, cut);
  const access = protections(api);
  const previous =
    operation === 'verify' && cut.final !== 'v0.10.0' ? undefined : checkHistory(api, cut);
  if (previous !== undefined)
    assert(older(previous, cut.final.slice(1)), 'release must advance the version');
  const rc =
    cut.candidateRun === undefined ? undefined : checkedBuild(reads, cut, 'candidate', inputs);
  const final = cut.finalRun === undefined ? undefined : checkedBuild(reads, cut, stage, inputs);
  if (final) {
    // Historical verification need not read the latest release history.
    // Enforce the shared limit on the actual proof pair in every version.
    assert(
      rc!.summary.attempt === 1 || final.summary.attempt === 1,
      'more than one repeated release proof',
    );
    sameBuild(rc!.checked, final.checked);
  }
  function refresh() {
    if (previous !== undefined)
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
  if (operation !== 'verify') {
    const registry = await preflight(
      inputs.set,
      previous!,
      rc?.checked.manifest,
      reads.npm,
      final ? 'compare' : 'inspect',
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
  const publish = final!.result.publish!;
  const end = Date.parse(publish.completed_at);
  assert(Number.isFinite(end), 'missing publication completion');
  checkDeployment(api, cut, 'published', access);
  const packages = final!.checked.manifest.packages;
  const rows = await reconcile(
    inputs.set,
    packages,
    end + 30 * 60_000,
    reads.npm,
    undefined,
    previous,
  );
  let installation = 'not attempted';
  let passed = false;
  if (
    publish.conclusion === 'success' &&
    rows.every((row) => !row.issue || row.issue === 'trusted provenance missing')
  ) {
    try {
      installation = reads.installation(packages);
      passed = rows.every((row) => !row.issue);
    } catch (error) {
      installation = error instanceof Error ? error.message : 'install failed';
    }
  }
  refresh();
  return {
    ...evidence,
    status: passed ? 'VERIFIED' : 'INCOMPLETE',
    publish: publish.conclusion,
    completed: publish.completed_at,
    checkedAt: new Date(now()).toISOString(),
    installation,
    internalEdges: rows.reduce((n, r) => n + (r.edges ?? 0), 0),
    provenanceListed: rows.filter((r) => r.provenance).length,
    manualWithoutProvenance: rows.filter((r) => r.manualWithoutProvenance).map((r) => r.name),
    accountSettings: 'unverified',
    provenanceSignatures: 'not checked',
    rows,
  };
}

if (import.meta.main) {
  try {
    const command = parseCheck(process.argv.slice(2));
    const result = await observe(command, source(command.cut), {
      api: get,
      archive: download,
      refs: remote,
      installation: install,
      now: Date.now,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'INCOMPLETE') process.exitCode = 1;
  } catch (error) {
    console.error(
      'Release check stopped:',
      error instanceof Error ? error.message : 'unexpected response',
    );
    process.exitCode = 1;
  }
}
