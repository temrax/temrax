// Counter-test of V's postgres pull in the required queue gate. The step "Pull the planned postgres
// image by digest" of .github/workflows/queue-gate.yml points Docker at a registry mirror and pulls
// the planned image by its digest, retrying a refused pull a bounded number of times. The oracle is
// written as literals from that order alone, not from the step's text: the mirror
// https://mirror.gcr.io merged into Docker's settings with every other key kept, a missing settings
// file created with the mirror only, the unchanged reference `postgres:<version>@sha256:<digest>`,
// at most three pulls with waits of 20 s and 60 s, and the tool line only after a pull.
//
// Each case runs the step's own `run` text the way GitHub runs a bash step, with stub sudo,
// systemctl, docker and sleep first on PATH in the case's private temporary folder. The stub sudo
// runs every program unchanged and moves only the settings file /etc/docker/daemon.json into that
// folder, so the step's bytes run as on the runner. The stub Docker daemon reads that file when
// systemctl restarts it and answers `docker info` from what it read.
//
// Time and processes: about two seconds for the file. Each case starts one bash, which starts at
// most about fifteen short processes (the stubs, coreutils and two Node processes). The step runs
// only on Linux runners, so the file runs only on Linux.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const WORKFLOW_TEXT = readFileSync(path.join(ROOT, '.github/workflows/queue-gate.yml'), 'utf8');
const FORM_LINE = '# prettier-ignore\n';
const STEP_NAME = 'Pull the planned postgres image by digest';
const LINUX_ONLY =
  process.platform !== 'linux' &&
  'the step runs only on Linux runners, with bash, sudo and systemd';

const VERSION = '17.2';
const DIGEST = '0123456789abcdef'.repeat(4);
const REFERENCE = 'postgres:17.2@sha256:' + DIGEST;
const TOOL_LINE = 'tool=postgres@17.2:' + DIGEST + '\n';
/** The settings GitHub's Ubuntu image ships in /etc/docker/daemon.json: two keys. */
const RUNNER_SETTINGS =
  '{ "exec-opts": ["native.cgroupdriver=cgroupfs"], "cgroup-parent": "/actions_job" }\n';

// ---- The stubs -------------------------------------------------------------------------------------

const SUDO = `#!/usr/bin/env bash
printf 'sudo %s\\n' "$*" >> "$STUB_LOG"
args=()
for arg in "$@"; do
  if [ "$arg" = /etc/docker/daemon.json ]; then args+=("$STUB_DAEMON_FILE"); else args+=("$arg"); fi
done
exec "\${args[@]}"
`;

// The restarted daemon reads the settings file; a daemon that keeps its old settings does not.
const SYSTEMCTL = `#!/usr/bin/env bash
printf 'systemctl %s\\n' "$*" >> "$STUB_LOG"
[ "$*" = 'restart docker' ] || exit 2
case "$STUB_DOCKER" in
  does-not-start) rm -f "$STUB_STATE/loaded.json"; exit 1 ;;
  keeps-old-settings) exit 0 ;;
  *) cp "$STUB_DAEMON_FILE" "$STUB_STATE/loaded.json" ;;
esac
`;

// `docker info` answers like dockerd, which lists each mirror with a closing slash.
const DOCKER = `#!/usr/bin/env bash
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
case "$1" in
  info)
    [ "$*" = 'info --format {{range .RegistryConfig.Mirrors}}{{println .}}{{end}}' ] || exit 2
    [ -e "$STUB_STATE/loaded.json" ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
    node -e 'const settings = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); for (const mirror of settings["registry-mirrors"] ?? []) console.log(mirror.replace(/\\/*$/u, "/"));' "$STUB_STATE/loaded.json"
    echo
    ;;
  pull)
    count=$(( $(cat "$STUB_STATE/pulls") + 1 ))
    echo "$count" > "$STUB_STATE/pulls"
    read -r -a outcomes <<< "$STUB_PULLS"
    if [ "\${outcomes[$((count - 1))]}" = pulled ]; then echo "Status: Downloaded newer image for $2"; exit 0; fi
    echo 'Error response from daemon: toomanyrequests: You have reached your unauthenticated pull rate limit' >&2
    exit 1
    ;;
  *) exit 2 ;;
esac
`;

const SLEEP = `#!/usr/bin/env bash
printf 'sleep %s\\n' "$*" >> "$STUB_LOG"
`;

// ---- Running the step ------------------------------------------------------------------------------

interface WorkflowStep {
  readonly id?: string;
  readonly name?: string;
  readonly shell?: string;
  readonly 'working-directory'?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly run?: string;
}

function postgresStep(): WorkflowStep {
  assert.ok(WORKFLOW_TEXT.startsWith(FORM_LINE), 'the workflow starts with its form line');
  const document = JSON.parse(WORKFLOW_TEXT.slice(FORM_LINE.length)) as {
    jobs: { verify: { steps: WorkflowStep[] } };
  };
  const steps = document.jobs.verify.steps.filter((step) => step.id === 'postgres');
  assert.equal(steps.length, 1, 'V has one postgres step');
  return steps[0]!;
}

interface Case {
  /** The settings file before the step, or undefined when there is none. */
  readonly settings: string | undefined;
  readonly docker?: 'restarts' | 'does-not-start' | 'keeps-old-settings';
  /** What each pull in turn answers. */
  readonly pulls: readonly ('refused' | 'pulled')[];
}

interface Outcome {
  readonly exitCode: number | null;
  /** Every stub call in order, as `program arguments`. */
  readonly calls: readonly string[];
  /** The settings file after the step, or undefined when there is none. */
  readonly settings: string | undefined;
  readonly output: string;
  readonly trace: string;
}

function writeProgram(folder: string, name: string, text: string): void {
  writeFileSync(path.join(folder, name), text, { mode: 0o755 });
}

function runStep(input: Case): Outcome {
  const step = postgresStep();
  const folder = mkdtempSync(path.join(tmpdir(), 'temrax-postgres-pull-'));
  try {
    const bin = path.join(folder, 'bin');
    const state = path.join(folder, 'state');
    const runnerTemp = path.join(folder, 'runner-temp');
    for (const created of [bin, state, runnerTemp]) mkdirSync(created);
    writeProgram(bin, 'sudo', SUDO);
    writeProgram(bin, 'systemctl', SYSTEMCTL);
    writeProgram(bin, 'docker', DOCKER);
    writeProgram(bin, 'sleep', SLEEP);
    const daemonFile = path.join(folder, 'etc', 'docker', 'daemon.json');
    if (input.settings !== undefined) {
      mkdirSync(path.dirname(daemonFile), { recursive: true });
      writeFileSync(daemonFile, input.settings);
    }
    writeFileSync(path.join(state, 'loaded.json'), input.settings ?? '{}');
    writeFileSync(path.join(state, 'pulls'), '0\n');
    const log = path.join(folder, 'calls.log');
    writeFileSync(log, '');
    const output = path.join(folder, 'github-output');
    writeFileSync(output, '');
    const script = path.join(folder, 'step.sh');
    writeFileSync(script, step.run!);
    // GitHub runs a bash step as `bash --noprofile --norc -eo pipefail {0}`.
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: runnerTemp,
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: [bin, path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
        HOME: folder,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: output,
        VERSION,
        DIGEST,
        STUB_LOG: log,
        STUB_STATE: state,
        STUB_DAEMON_FILE: daemonFile,
        STUB_DOCKER: input.docker ?? 'restarts',
        STUB_PULLS: input.pulls.join(' '),
      },
    });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    return {
      exitCode: result.status,
      calls,
      settings: existsSync(daemonFile) ? readFileSync(daemonFile, 'utf8') : undefined,
      output: readFileSync(output, 'utf8'),
      trace: [`exit ${result.status}`, ...calls, result.stdout, result.stderr].join('\n'),
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const pullsOf = (outcome: Outcome) =>
  outcome.calls.filter((call) => call.startsWith('docker pull'));
const sleepsOf = (outcome: Outcome) => outcome.calls.filter((call) => call.startsWith('sleep'));
const restartAt = (outcome: Outcome) => outcome.calls.indexOf('systemctl restart docker');
const infoAt = (outcome: Outcome) =>
  outcome.calls.findIndex((call) => call.startsWith('docker info'));

// ---- The cases -------------------------------------------------------------------------------------

test(
  'the step is the bash step of V with the planned version and digest',
  { skip: LINUX_ONLY },
  () => {
    const step = postgresStep();
    assert.equal(step.name, STEP_NAME);
    assert.equal(step.shell, 'bash');
    assert.equal(step['working-directory'], '${{ runner.temp }}');
    assert.deepEqual(step.env, {
      VERSION: '${{ matrix.tools.postgres.version }}',
      DIGEST: '${{ matrix.tools.postgres.digest }}',
    });
    assert.equal(typeof step.run, 'string');
  },
);

test(
  'a settings file with two keys keeps both and gains the mirror before Docker restarts and one pull',
  { skip: LINUX_ONLY },
  () => {
    const outcome = runStep({ settings: RUNNER_SETTINGS, pulls: ['pulled'] });
    assert.equal(outcome.exitCode, 0, outcome.trace);
    assert.deepEqual(JSON.parse(outcome.settings!), {
      'exec-opts': ['native.cgroupdriver=cgroupfs'],
      'cgroup-parent': '/actions_job',
      'registry-mirrors': ['https://mirror.gcr.io'],
    });
    assert.ok(restartAt(outcome) >= 0, outcome.trace);
    assert.ok(restartAt(outcome) < infoAt(outcome), outcome.trace);
    assert.ok(infoAt(outcome) < outcome.calls.indexOf('docker pull ' + REFERENCE), outcome.trace);
    assert.deepEqual(pullsOf(outcome), ['docker pull ' + REFERENCE]);
    assert.deepEqual(sleepsOf(outcome), []);
    assert.equal(outcome.output, TOOL_LINE);
  },
);

test('a missing settings file is created with the mirror only', { skip: LINUX_ONLY }, () => {
  const outcome = runStep({ settings: undefined, pulls: ['pulled'] });
  assert.equal(outcome.exitCode, 0, outcome.trace);
  assert.deepEqual(JSON.parse(outcome.settings!), {
    'registry-mirrors': ['https://mirror.gcr.io'],
  });
  assert.deepEqual(pullsOf(outcome), ['docker pull ' + REFERENCE]);
  assert.equal(outcome.output, TOOL_LINE);
});

test(
  'a settings file that already names a mirror keeps it first and gains the second',
  { skip: LINUX_ONLY },
  () => {
    const outcome = runStep({
      settings: '{ "registry-mirrors": ["https://mirror.example"], "debug": false }',
      pulls: ['pulled'],
    });
    assert.equal(outcome.exitCode, 0, outcome.trace);
    assert.deepEqual(JSON.parse(outcome.settings!), {
      'registry-mirrors': ['https://mirror.example', 'https://mirror.gcr.io'],
      debug: false,
    });
    assert.equal(outcome.output, TOOL_LINE);
  },
);

test(
  'a settings file whose mirrors are null stops the step before the settings are installed or Docker restarts',
  { skip: LINUX_ONLY },
  () => {
    const settings = '{ "registry-mirrors": null, "debug": false }\n';
    const outcome = runStep({ settings, pulls: ['pulled'] });
    assert.notEqual(outcome.exitCode, 0, outcome.trace);
    assert.equal(outcome.settings, settings);
    assert.deepEqual(
      outcome.calls.filter((call) => call.startsWith('sudo install')),
      [],
      outcome.trace,
    );
    assert.equal(restartAt(outcome), -1, outcome.trace);
    assert.deepEqual(pullsOf(outcome), []);
    assert.equal(outcome.output, '');
  },
);

test(
  'two refused pulls and a third that succeeds exit 0 after exactly three pulls and write the tool line once',
  { skip: LINUX_ONLY },
  () => {
    const outcome = runStep({ settings: RUNNER_SETTINGS, pulls: ['refused', 'refused', 'pulled'] });
    assert.equal(outcome.exitCode, 0, outcome.trace);
    assert.deepEqual(pullsOf(outcome), [
      'docker pull ' + REFERENCE,
      'docker pull ' + REFERENCE,
      'docker pull ' + REFERENCE,
    ]);
    assert.deepEqual(sleepsOf(outcome), ['sleep 20', 'sleep 60']);
    assert.equal(outcome.output, TOOL_LINE);
  },
);

test(
  'a pull that always fails exits non-zero after exactly three pulls and writes no tool line',
  { skip: LINUX_ONLY },
  () => {
    // A fourth pull would succeed: only the bound stops the step.
    const outcome = runStep({
      settings: RUNNER_SETTINGS,
      pulls: ['refused', 'refused', 'refused', 'pulled'],
    });
    assert.notEqual(outcome.exitCode, 0, outcome.trace);
    assert.deepEqual(pullsOf(outcome), [
      'docker pull ' + REFERENCE,
      'docker pull ' + REFERENCE,
      'docker pull ' + REFERENCE,
    ]);
    assert.deepEqual(sleepsOf(outcome), ['sleep 20', 'sleep 60']);
    assert.equal(outcome.output, '');
  },
);

test(
  'Docker that does not come back after the restart stops the step before any pull',
  { skip: LINUX_ONLY },
  () => {
    const outcome = runStep({
      settings: RUNNER_SETTINGS,
      docker: 'does-not-start',
      pulls: ['pulled'],
    });
    assert.notEqual(outcome.exitCode, 0, outcome.trace);
    assert.ok(restartAt(outcome) >= 0, outcome.trace);
    assert.deepEqual(pullsOf(outcome), []);
    assert.equal(outcome.output, '');
  },
);

test(
  'Docker that runs without the mirror stops the step before any pull',
  { skip: LINUX_ONLY },
  () => {
    const outcome = runStep({
      settings: RUNNER_SETTINGS,
      docker: 'keeps-old-settings',
      pulls: ['pulled'],
    });
    assert.notEqual(outcome.exitCode, 0, outcome.trace);
    assert.ok(infoAt(outcome) > restartAt(outcome), outcome.trace);
    assert.deepEqual(pullsOf(outcome), []);
    assert.equal(outcome.output, '');
  },
);

test(
  'a settings file that is not an object stops the step before Docker restarts and stays as it was',
  { skip: LINUX_ONLY },
  () => {
    const settings = '["native.cgroupdriver=cgroupfs"]\n';
    const outcome = runStep({ settings, pulls: ['pulled'] });
    assert.notEqual(outcome.exitCode, 0, outcome.trace);
    assert.equal(outcome.settings, settings);
    assert.equal(restartAt(outcome), -1, outcome.trace);
    assert.deepEqual(pullsOf(outcome), []);
    assert.equal(outcome.output, '');
  },
);
