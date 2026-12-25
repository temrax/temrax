// Environment-variable and tracked `.env*` setup notes for `temrax init` (V1.167).
// Inspects tracked CI workflows, root test helper scripts, contributor guides, and tracked `.env*`
// filenames only. Never reads `.env*` files, never emits values, and never names secret-like vars.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { commandWords } from '../commands/command-line.ts';

const DOTENV_BASENAME = /^\.env(?:\.|$)/iu;
const DOTENV_NON_EXAMPLE = /^\.env(?:\.(?:test|testing|ci|local|development|dev|defaults?))?$/iu;
const DOTENV_TEST_ONLY =
  /^\.env(?:\.[^/]*)?\.(?:test|testing|ci)(?:\.|$)|^\.env\.(?:test|testing|ci)$/iu;
const DOTENV_EXAMPLE = /^\.env\.(?:example|sample|template)$/iu;

const IGNORED_ENV_DIR =
  /(?:^|\/)(?:node_modules|vendor|third_party|testdata|fixtures|examples?|samples?|docs|docker|deploy|deployments|infra|k8s|helm|benchmarks?|e2e|\.github|\.local)(?:\/|$)/iu;

const NON_TEST_WORKFLOW =
  /(?:^|\/)(?:release|publish|deploy|docker|pages|docs|stale|label|triage|lock|greet|welcome|sponsor|fund|sync|backport|rebase|merge|dependabot|renovate|codeql|scorecard|security|lint|format|style|spell|bench|perf|nightly-release|draft-release|create-release|bump|version|tag|changelog|announce|issue|pr-agent|needs-attention|close-pr|stale-bot|autorebase|cache-reaper|format-report|meta-import-risk|on-issue-labeled|retry-workflow|upload-test-results|validate-)/iu;
const TEST_WORKFLOW_NAME = /(?:^|[^a-z])(?:test|tests|ci|check|verify|unit|spec)(?:$|[^a-z])/iu;

const TEST_HELPER_SCRIPT = /^(?:scripts\/)?(?:test|run[-_]?tests?)(?:\.(?:sh|bash))?$/iu;
const CONTRIBUTING_GUIDE = /^(?:(?:docs|\.github)\/)?contributing\.md$/iu;

const TEST_RUN_COMMAND =
  /\b(?:npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|yarn\s+(?:run\s+)?test\b|bun\s+(?:run\s+)?test\b|jest\b|vitest\b|mocha\b|playwright\s+test\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|go\s+test\b|cargo\s+(?:nextest\s+run|test)\b|(?:mvn|\.?\/mvnw)\s+[^\n]*\btest\b|(?:gradle|\.?\/gradlew)\s+[^\n]*\btest\b|dotnet\s+test\b|(?:bundle\s+exec\s+)?rspec\b|phpunit\b|ctest\b|swift\s+test\b|dart\s+test\b|flutter\s+test\b|sbt\s+[^\n]*\btest\b|tox\b|make\s+(?:test|check)\b|\.?\/?scripts\/test(?:\.sh)?\b)/iu;

const SECRET_WORD =
  /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|APIKEY|PRIVATE|CERT|SIGNING|LICENSE|LICENCE/u;
const SECRET_PARTS = new Set([
  'KEY',
  'KEYS',
  'PAT',
  'PWD',
  'AUTH',
  'COOKIE',
  'CRED',
  'CREDS',
  'JWT',
  'BEARER',
  'OAUTH',
  'GPG',
  'SSH',
  'NPMRC',
  'WEBHOOK',
  'DSN',
]);
const SECRET_VALUE_PREFIX =
  /^(?:ghp_|github_pat_|gho_|ghu_|ghs_|sk-|AKIA[0-9A-Z]{16}|xox[baprs]-|AIza|Bearer\s)/u;

const WITHHELD_RUNTIME_NAME = /^(?:NODE_OPTIONS$|LD_|DYLD_)/u;

// Already forwarded by verify-plan.ts (`POSIX_NAMES` / `WINDOWS_NAMES`) or standard shell vars.
const ALWAYS_ALLOWED_OR_SHELL = new Set([
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOGNAME',
  'PATH',
  'TMPDIR',
  'USER',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'TEMP',
  'TMP',
  'LOCALAPPDATA',
  'APPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMFILES',
  'COMMONPROGRAMFILES',
  'SYSTEMDRIVE',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'TERM',
  'COLORTERM',
  'SHELL',
  'PWD',
  'OLDPWD',
  'SHLVL',
]);

// CI, runner, color, telemetry, and toolchain variables handled by presets or irrelevant to tests.
const IGNORED_EXACT = new Set([
  'CI',
  'CONTINUOUS_INTEGRATION',
  'FORCE_COLOR',
  'NO_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'DEBIAN_FRONTEND',
  'NONINTERACTIVE',
  'COLUMNS',
  'LINES',
  'DO_NOT_TRACK',
  'HUSKY',
  'HUSKY_SKIP_INSTALL',
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
  'PLAYWRIGHT_BROWSERS_PATH',
  'PNPM_HOME',
  'VIRTUAL_ENV',
  'GOPATH',
  'GOMODCACHE',
  'GOCACHE',
  'GOROOT',
  'GOBIN',
  'CGO_ENABLED',
  'RUST_BACKTRACE',
  'RUST_LOG',
  'RUSTFLAGS',
  'JAVA_HOME',
  'M2_HOME',
  'CC',
  'CXX',
  'CFLAGS',
  'CXXFLAGS',
  'LDFLAGS',
  'MAKEFLAGS',
  'KUBECONFIG',
  'DEBUG',
  'VERBOSE',
  'QUIET',
  'SILENT',
  'LOG_LEVEL',
  'SHARD',
  'SHARDS',
  'CHUNK',
  'CHUNKS',
  'GOARCH',
  'GOOS',
  'GOARM',
  'GOMIPS',
  'GOAMD64',
  'ANSICON',
  'HOST',
  'PORT',
  'VERSION',
  'NODE_VERSION',
  'PYTHON_VERSION',
  'GO_VERSION',
  'RUST_VERSION',
  'JAVA_VERSION',
  'RUBY_VERSION',
  'PHP_VERSION',
  'DOTNET_VERSION',
  'PNPM_VERSION',
  'YARN_VERSION',
  'NPM_VERSION',
  'BUN_VERSION',
  'CLANG_VERSION',
  'GCC_VERSION',
  'CMAKE_VERSION',
  'GRADLE_VERSION',
  'XCODE_VERSION',
  'FLUTTER_VERSION',
  'DART_VERSION',
]);

const IGNORED_PREFIX =
  /^(?:TEMRAX_|GITHUB_|GH_|RUNNER_|ACTIONS_|FORCE_JAVASCRIPT_ACTIONS_TO_NODE|GITLAB_|CIRCLE_|TRAVIS_|BUILD_|SYSTEM_|AGENT_|AZURE_|TF_|CODECOV_|COVERALLS_|SONAR_|SENTRY_|TELEMETRY_|NEXT_TELEMETRY_|ASTRO_TELEMETRY_|NUXT_TELEMETRY_|TURBO_TELEMETRY_|COREPACK_|NPM_CONFIG_|YARN_|VOLTA_|FNM_|NVM_|ASDF_|MISE_|HOMEBREW_|PIP_|PIPENV_|POETRY_|UV_|CONDA_|PYENV_|RUSTUP_|CARGO_|SCCACHE_|GRADLE_|MAVEN_|ANDROID_|DOTNET_|NUGET_|MSBUILD|BUNDLE_|GEM_|RBENV_|COMPOSER_|CYPRESS_|PUPPETEER_|ELECTRON_|CMAKE_|NINJA_|VCPKG_|DOCKER_|COMPOSE_|MINIKUBE_|TESTCONTAINERS_|MATRIX_|JOB_|STEP_|WORKFLOW_|PR_|PULL_REQUEST_|BASE_|HEAD_|COMMIT_|RELEASE_|DEPLOY_|PUBLISH_|ARTIFACT_|UPLOAD_|CACHE_|GHA_)/u;

const IGNORED_SUFFIX =
  /_(?:VERSION|VER|DEBVERSION|TAG|BRANCH|SHA|SHA1|SHA256|SHA256SUM|SHA512|MD5|CHECKSUM|DIGEST|HASH|COMMIT_ID|REF|REPO|REPOSITORY|REGISTRY|IMAGE|URL|URI|ENDPOINT|HOST|HOSTNAME|PORT|USER|USERNAME|EMAIL|DIR|DIRECTORY|PATH|ROOT|HOME|CACHE|CACHE_DIR|PREFIX|BIN|ARCH|OS|PLATFORM|TARGET|MATRIX|SHARD|SHARDS|WORKERS|JOBS|CONCURRENCY|TIMEOUT|RETRIES|LOG_LEVEL|TELEMETRY|DISABLED|ENABLED_TELEMETRY)$/u;

const PRIORITY_NAMES: readonly string[] = [
  'TZ',
  'NODE_ENV',
  'PYTHONPATH',
  'PYTHONUTF8',
  'PYTHONHASHSEED',
  'GOFLAGS',
  'GOWORK',
  'RAILS_ENV',
  'RACK_ENV',
  'APP_ENV',
  'ASPNETCORE_ENVIRONMENT',
  'SPRING_PROFILES_ACTIVE',
];

const MAX_LISTED_VARS = 6;
const MAX_LISTED_ENV_FILES = 3;

function isDotenvPath(path: string): boolean {
  return DOTENV_BASENAME.test(posix.basename(path));
}

function safeRead(read: (path: string) => string | null, path: string): string | null {
  if (isDotenvPath(path) || /(?:^|\/)\.local(?:\/|$)/iu.test(path)) return null;
  return read(path);
}

function isValidEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name);
}

export function isSecretLikeEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return SECRET_WORD.test(upper) || upper.split('_').some((part) => SECRET_PARTS.has(part));
}

function isWithheldRuntimeEnvName(name: string): boolean {
  return WITHHELD_RUNTIME_NAME.test(name.toUpperCase());
}

function isIgnoredNonSecretEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    ALWAYS_ALLOWED_OR_SHELL.has(upper) ||
    IGNORED_EXACT.has(upper) ||
    IGNORED_PREFIX.test(upper) ||
    IGNORED_SUFFIX.test(upper)
  );
}

function isStaticNonSecretValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;
  if (/\$\{\{|\$\(|`/u.test(trimmed)) return false;
  const unquoted = trimmed.replace(/^(['"])(.*)\1$/u, '$2').trim();
  if (!unquoted) return false;
  if (SECRET_VALUE_PREFIX.test(unquoted)) return false;
  return true;
}

function stripYamlComment(value: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/u.test(value[i - 1]!))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function parseShellEnvAssignments(
  script: string,
  requireTestCommand: boolean,
): Map<string, string> {
  const result = new Map<string, string>();
  const exports = new Map<string, string>();
  let sawTestCommand = false;

  for (const rawLine of script.split(/\r?\n/u)) {
    const line = rawLine.replace(/(?:^|\s)#.*$/u, '').trim();
    if (!line) continue;

    // `export VAR=val ...`
    const exportMatch = /^export\s+(.+)$/u.exec(line);
    if (exportMatch) {
      for (const token of commandWords(exportMatch[1]!) ?? []) {
        const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(token);
        if (assign && isStaticNonSecretValue(assign[2]!)) {
          exports.set(assign[1]!, assign[2]!);
        }
      }
      continue;
    }

    const lineIsTest = TEST_RUN_COMMAND.test(line);
    if (lineIsTest) sawTestCommand = true;

    // Inline `VAR=val ... <command>` on test lines (or any line when script itself is a test helper).
    if (lineIsTest || !requireTestCommand) {
      const words = commandWords(line);
      if (!words) continue;
      let idx = 0;
      const inlineFound: [string, string][] = [];
      while (idx < words.length) {
        const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(words[idx]!);
        if (!assign) break;
        if (isStaticNonSecretValue(assign[2]!)) inlineFound.push([assign[1]!, assign[2]!]);
        idx += 1;
      }
      const rest = words.slice(idx).join(' ');
      if (
        inlineFound.length > 0 &&
        rest.length > 0 &&
        (!requireTestCommand || TEST_RUN_COMMAND.test(rest))
      ) {
        for (const [k, v] of inlineFound) result.set(k, v);
      }
    }
  }

  if (!requireTestCommand || sawTestCommand) {
    for (const [k, v] of exports) result.set(k, v);
  }
  return result;
}

function indentOf(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}

function collectYamlEnvBlock(
  lines: readonly string[],
  startIndex: number,
  blockIndent: number,
): { readonly vars: Map<string, string>; readonly nextIndex: number } {
  const vars = new Map<string, string>();
  let i = startIndex;
  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const ind = indentOf(raw);
    if (ind <= blockIndent) break;
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/u.exec(trimmed);
    if (kv) {
      const rawVal = stripYamlComment(kv[2]!);
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        i += 1;
        while (i < lines.length) {
          const sub = lines[i]!;
          if (sub.trim() && indentOf(sub) <= ind) break;
          i += 1;
        }
        continue;
      }
      if (isStaticNonSecretValue(rawVal)) {
        vars.set(kv[1]!, rawVal);
      }
    }
    i += 1;
  }
  return { vars, nextIndex: i };
}

function collectGithubWorkflowVars(content: string): Map<string, string> {
  const found = new Map<string, string>();
  const lines = content.split(/\r?\n/u);
  const workflowEnv = new Map<string, string>();

  let inJobs = false;
  let jobsIndent = -1;
  let currentJobIndent = -1;
  let jobChildIndent = -1;
  let jobEnv = new Map<string, string>();
  let jobHasTestStep = false;
  let workflowHasTestStep = false;
  let skipUntilIndent = -1;

  const mergeIntoFound = (map: ReadonlyMap<string, string>) => {
    for (const [k, v] of map) found.set(k, v);
  };

  const flushJob = () => {
    if (jobHasTestStep) {
      workflowHasTestStep = true;
      mergeIntoFound(jobEnv);
    }
    jobEnv = new Map();
    jobHasTestStep = false;
    jobChildIndent = -1;
  };

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const ind = indentOf(raw);

    if (skipUntilIndent >= 0) {
      if (ind > skipUntilIndent) {
        i += 1;
        continue;
      }
      skipUntilIndent = -1;
    }

    // Top-level sections
    if (ind === 0) {
      if (inJobs && currentJobIndent >= 0) flushJob();
      if (/^env\s*:\s*$/u.test(trimmed)) {
        const block = collectYamlEnvBlock(lines, i + 1, 0);
        for (const [k, v] of block.vars) workflowEnv.set(k, v);
        i = block.nextIndex;
        continue;
      }
      if (/^jobs\s*:\s*$/u.test(trimmed)) {
        inJobs = true;
        jobsIndent = 0;
        currentJobIndent = -1;
        jobChildIndent = -1;
        jobEnv = new Map();
        jobHasTestStep = false;
        i += 1;
        continue;
      }
      inJobs = false;
      currentJobIndent = -1;
      i += 1;
      continue;
    }

    if (!inJobs) {
      i += 1;
      continue;
    }

    // New job header directly under `jobs:`
    if (currentJobIndent === -1 || ind === currentJobIndent) {
      if (/^[A-Za-z0-9_-]+\s*:\s*$/u.test(trimmed) && ind > jobsIndent) {
        if (currentJobIndent >= 0) flushJob();
        currentJobIndent = ind;
        i += 1;
        continue;
      }
    }

    if (currentJobIndent >= 0 && ind > currentJobIndent) {
      if (jobChildIndent === -1) jobChildIndent = ind;

      // Skip `services:` and `container:` blocks inside jobs completely (avoids DB/service env vars).
      if (ind === jobChildIndent && /^(?:services|container)\s*:/u.test(trimmed)) {
        skipUntilIndent = ind;
        i += 1;
        continue;
      }

      // Job-level `env:` (works whether placed before or after `steps:`).
      if (ind === jobChildIndent && /^env\s*:\s*$/u.test(trimmed)) {
        const block = collectYamlEnvBlock(lines, i + 1, ind);
        for (const [k, v] of block.vars) jobEnv.set(k, v);
        i = block.nextIndex;
        continue;
      }

      // `steps:` inside a job
      if (ind === jobChildIndent && /^steps\s*:\s*$/u.test(trimmed)) {
        const stepsIndent = ind;
        i += 1;
        let stepIndent = -1;
        let stepEnv = new Map<string, string>();
        let stepRun = '';

        const flushStep = () => {
          if (stepRun && TEST_RUN_COMMAND.test(stepRun)) {
            jobHasTestStep = true;
            mergeIntoFound(stepEnv);
            mergeIntoFound(parseShellEnvAssignments(stepRun, true));
          }
          stepEnv = new Map();
          stepRun = '';
        };

        while (i < lines.length) {
          const sRaw = lines[i]!;
          const sTrimmed = sRaw.trim();
          if (!sTrimmed || sTrimmed.startsWith('#')) {
            i += 1;
            continue;
          }
          const sInd = indentOf(sRaw);
          if (sInd <= stepsIndent) break;

          if (sTrimmed.startsWith('- ')) {
            if (stepIndent === -1 || sInd === stepIndent) {
              flushStep();
              stepIndent = sInd;
            }
          }

          const stepBody =
            sTrimmed.startsWith('- ') && sInd === stepIndent ? sTrimmed.slice(2).trim() : sTrimmed;
          const keyIndent = sTrimmed.startsWith('- ') && sInd === stepIndent ? sInd + 2 : sInd;

          if (/^env\s*:\s*$/u.test(stepBody)) {
            const block = collectYamlEnvBlock(lines, i + 1, keyIndent);
            for (const [k, v] of block.vars) stepEnv.set(k, v);
            i = block.nextIndex;
            continue;
          }

          const runMatch = /^run\s*:\s*(.*)$/u.exec(stepBody);
          if (runMatch) {
            const rhs = stripYamlComment(runMatch[1]!);
            if (/^[|>][+-]?$/u.test(rhs)) {
              const runLines: string[] = [];
              i += 1;
              while (i < lines.length) {
                const rRaw = lines[i]!;
                if (rRaw.trim() && indentOf(rRaw) <= keyIndent) break;
                runLines.push(rRaw);
                i += 1;
              }
              stepRun = runLines.join('\n');
              continue;
            }
            stepRun = rhs.replace(/^(['"])(.*)\1$/u, '$2');
          }
          i += 1;
        }
        flushStep();
        continue;
      }
    }

    i += 1;
  }

  if (inJobs && currentJobIndent >= 0) flushJob();
  if (workflowHasTestStep) mergeIntoFound(workflowEnv);

  return found;
}

function collectOtherCiVars(content: string): Map<string, string> {
  if (!TEST_RUN_COMMAND.test(content)) return new Map();
  const found = new Map<string, string>();
  const lines = content.split(/\r?\n/u);
  let skipUntilIndent = -1;
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const ind = indentOf(raw);
    if (skipUntilIndent >= 0) {
      if (ind > skipUntilIndent) {
        i += 1;
        continue;
      }
      skipUntilIndent = -1;
    }
    if (/^(?:services|image|docker)\s*:/u.test(trimmed)) {
      skipUntilIndent = ind;
      i += 1;
      continue;
    }
    if (/^(?:variables|environment)\s*:\s*$/u.test(trimmed)) {
      const block = collectYamlEnvBlock(lines, i + 1, ind);
      for (const [k, v] of block.vars) found.set(k, v);
      i = block.nextIndex;
      continue;
    }
    i += 1;
  }
  for (const [k, v] of parseShellEnvAssignments(content, true)) found.set(k, v);
  return found;
}

function collectContributingVars(content: string): Map<string, string> {
  const found = new Map<string, string>();
  // Fenced code blocks
  for (const block of content.matchAll(/```[^\n]*\r?\n([\s\S]*?)```/gu)) {
    for (const [k, v] of parseShellEnvAssignments(block[1]!, true)) {
      found.set(k, v);
    }
  }
  // Inline backticked shell commands (e.g. `TZ=America/New_York npm test`)
  for (const inline of content.matchAll(/`([^`\r\n]+)`/gu)) {
    const snippet = inline[1]!.trim();
    if (!TEST_RUN_COMMAND.test(snippet)) continue;
    for (const [k, v] of parseShellEnvAssignments(snippet, true)) {
      found.set(k, v);
    }
  }
  return found;
}

function projectDeclaresDotenvLoader(
  paths: readonly string[],
  read: (path: string) => string | null,
): boolean {
  for (const file of paths) {
    const base = posix.basename(file);
    if (IGNORED_ENV_DIR.test(posix.dirname(file))) continue;
    if (base === 'package.json') {
      const text = safeRead(read, file);
      if (text && /"dotenv(?:-cli)?"\s*:/u.test(text)) return true;
    } else if (
      base === 'pyproject.toml' ||
      /^requirements(?:[-_.]dev|[-_.]test)?\.txt$/iu.test(base)
    ) {
      const text = safeRead(read, file);
      if (text && /\b(?:python-dotenv|pytest-dotenv|pytest-env)\b/iu.test(text)) return true;
    } else if (base === 'go.mod') {
      const text = safeRead(read, file);
      if (text && /\bgodotenv\b/u.test(text)) return true;
    } else if (base === 'Gemfile' || base === 'composer.json' || base === 'Cargo.toml') {
      const text = safeRead(read, file);
      if (text && /\b(?:dotenv|dotenvy|phpdotenv)\b/iu.test(text)) return true;
    }
  }
  return false;
}

function collectTrackedDotenvFiles(
  configured: readonly TestCommandConfig[],
  paths: readonly string[],
  read: (path: string) => string | null,
): string[] {
  const activeDirs = new Set<string>(['.']);
  for (const cmd of configured) {
    activeDirs.add(cmd.cwd ?? '.');
  }
  const hasDotenvLoader = projectDeclaresDotenvLoader(paths, read);
  const found: string[] = [];
  for (const file of paths) {
    const dir = posix.dirname(file);
    const base = posix.basename(file);
    if (!DOTENV_BASENAME.test(base)) continue;
    if (IGNORED_ENV_DIR.test(dir)) continue;
    if (!activeDirs.has(dir)) continue;
    if (
      DOTENV_TEST_ONLY.test(base) ||
      DOTENV_NON_EXAMPLE.test(base) ||
      (hasDotenvLoader && DOTENV_EXAMPLE.test(base))
    ) {
      found.push(file);
    }
  }
  return [...new Set(found)].sort();
}

function collectNonPortableInlineScriptEnv(
  configured: readonly TestCommandConfig[],
  paths: readonly string[],
  read: (path: string) => string | null,
): { readonly scriptKey: string; readonly names: readonly string[] } | null {
  const isYarnBerry = paths.includes('.yarnrc.yml') || paths.includes('.yarnrc.yaml');
  for (const cmd of configured) {
    if (cmd.tool !== 'npm' && cmd.tool !== 'pnpm' && !(cmd.tool === 'yarn' && !isYarnBerry)) {
      continue;
    }
    const args = cmd.args ?? [];
    const runIndex = args.indexOf('run');
    if (runIndex === -1) continue;
    const scriptKey = args[runIndex + 1];
    if (!scriptKey || scriptKey.startsWith('-')) continue;
    const pkgPath = cmd.cwd && cmd.cwd !== '.' ? `${cmd.cwd}/package.json` : 'package.json';
    const rawPkg = safeRead(read, pkgPath);
    if (!rawPkg) continue;
    let scriptValue: string | null = null;
    try {
      const parsed = JSON.parse(rawPkg) as { scripts?: Record<string, unknown> };
      const val = parsed?.scripts?.[scriptKey];
      if (typeof val === 'string') scriptValue = val.trim();
    } catch {
      continue;
    }
    if (!scriptValue) continue;
    const words = commandWords(scriptValue);
    if (!words || words.length < 2) continue;
    const names: string[] = [];
    for (const token of words) {
      const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(token);
      if (!assign) break;
      const name = assign[1]!;
      if (!isSecretLikeEnvName(name) && !names.includes(name)) names.push(name);
    }
    if (names.length > 0) {
      return { scriptKey, names };
    }
  }
  return null;
}

function sortByPriority(names: Iterable<string>): string[] {
  const unique = [...new Set(names)];
  const rank = (name: string) => {
    const idx = PRIORITY_NAMES.indexOf(name.toUpperCase());
    return idx === -1 ? PRIORITY_NAMES.length : idx;
  };
  return unique.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

function formatNameList(names: readonly string[], limit: number): string {
  if (names.length <= limit) return names.join(', ');
  const shown = names.slice(0, limit).join(', ');
  return `${shown}, and ${names.length - limit} more`;
}

/**
 * Returns one-line `temrax init` notes for environment variables set outside Temrax's configured
 * test command (CI workflows, root test helper scripts, contributor guides, tracked `.env*` file
 * names, and inline POSIX prefixes in Windows-incompatible npm/pnpm/Yarn 1 scripts).
 */
export function environmentSetupNotes(
  configured: readonly TestCommandConfig[],
  paths: readonly string[],
  read: (path: string) => string | null,
): string[] {
  if (configured.length === 0) return [];

  const collected = new Map<string, string>();
  const recordAll = (entries: ReadonlyMap<string, string>) => {
    for (const [k, v] of entries) {
      if (!isValidEnvName(k) || !isStaticNonSecretValue(v)) continue;
      if (isSecretLikeEnvName(k)) continue;
      if (!collected.has(k)) collected.set(k, v);
    }
  };

  for (const file of [...paths].sort()) {
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/iu.test(file)) {
      const base = posix.basename(file);
      if (NON_TEST_WORKFLOW.test(base) && !TEST_WORKFLOW_NAME.test(base)) continue;
      const content = safeRead(read, file);
      if (content) recordAll(collectGithubWorkflowVars(content));
    } else if (/^(?:\.gitlab-ci\.yml|\.circleci\/config\.yml|\.travis\.yml)$/u.test(file)) {
      const content = safeRead(read, file);
      if (content) recordAll(collectOtherCiVars(content));
    } else if (TEST_HELPER_SCRIPT.test(file)) {
      const content = safeRead(read, file);
      if (content) recordAll(parseShellEnvAssignments(content, false));
    } else if (CONTRIBUTING_GUIDE.test(file)) {
      const content = safeRead(read, file);
      if (content) recordAll(collectContributingVars(content));
    }
  }

  const passable: string[] = [];
  const withheldRuntime: string[] = [];
  for (const name of collected.keys()) {
    if (isWithheldRuntimeEnvName(name)) {
      withheldRuntime.push(name);
    } else if (!isIgnoredNonSecretEnvName(name)) {
      passable.push(name);
    }
  }

  const lines: string[] = [];
  const sortedPassable = sortByPriority(passable);
  if (sortedPassable.length === 1) {
    lines.push(
      `CI or test helper scripts set an environment variable that Temrax does not take over: ${sortedPassable[0]!}. Set it in your shell and add it to "evidence.stack.environment" in temrax.config.json (or pass --test-environment) if the tests require it.`,
    );
  } else if (sortedPassable.length > 1) {
    lines.push(
      `CI or test helper scripts set environment variables that Temrax does not take over: ${formatNameList(sortedPassable, MAX_LISTED_VARS)}. Set them in your shell and add needed names to "evidence.stack.environment" in temrax.config.json (or pass --test-environment) if the tests require them.`,
    );
  }

  const sortedWithheld = sortByPriority(withheldRuntime);
  if (sortedWithheld.length > 0) {
    lines.push(
      `CI or test helper scripts set ${formatNameList(sortedWithheld, MAX_LISTED_VARS)}, which Temrax withholds from "evidence.stack.environment". Move needed flags into the test script or runner configuration if the tests require them.`,
    );
  }

  const dotenvFiles = collectTrackedDotenvFiles(configured, paths, read);
  if (dotenvFiles.length > 0) {
    const label = dotenvFiles.length === 1 ? 'file' : 'files';
    lines.push(
      `Tracked environment ${label} (${formatNameList(dotenvFiles, MAX_LISTED_ENV_FILES)}) present; Temrax does not read .env files. Set needed variables in your shell and add their names to "evidence.stack.environment" in temrax.config.json if the tests require them.`,
    );
  }

  const inlinePosix = collectNonPortableInlineScriptEnv(configured, paths, read);
  if (inlinePosix) {
    lines.push(
      `Test script "${inlinePosix.scriptKey}" sets inline POSIX environment variables (${formatNameList(inlinePosix.names, MAX_LISTED_VARS)}), which fail in Windows cmd.exe under npm, pnpm, or Yarn 1; use cross-env for cross-platform runs.`,
    );
  }

  return lines;
}
