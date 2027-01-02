// PHP (`docs/technologies/php.md`): Composer projects with PHPUnit or Pest. Both write standard
// JUnit XML with `--log-junit`, so no new report reader is needed. The preset reads only tracked
// files, passes `--do-not-cache-result` to keep the checkout clean, and pins the tracked
// `--configuration` file so an untracked local `phpunit.xml` cannot drop test suites.
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'PHP';
export const markers = ['composer.json'];

type Manifest = Readonly<Record<string, unknown>>;

const example =
  'Name its test command, for example --test-command "php vendor/bin/phpunit --do-not-cache-result --log-junit {reports}/phpunit.xml" --test-reports "{reports}/phpunit.xml".';

// PHPUnit's own precedence order when choosing a configuration file.
const phpunitConfigs = ['phpunit.xml', 'phpunit.dist.xml', 'phpunit.xml.dist'] as const;
const conventionalTestFolders = ['tests', 'test'] as const;
/** Packages that install PHPUnit, so its program lies in the bin folder of Composer. */
const phpunitPackages = [
  'phpunit/phpunit',
  'brianium/paratest',
  'codeception/codeception',
  'drupal/core-dev',
  'orchestra/testbench',
  'symfony/test-pack',
  'typo3/testing-framework',
  'yoast/phpunit-polyfills',
];
/** It brings no PHPUnit but `simple-phpunit`, which installs one of its own at the first start. */
const phpunitBridge = 'symfony/phpunit-bridge';
/** Where a project keeps a script named like PHPUnit, as Symfony and its applications do. */
const launcherPlaces = ['phpunit', 'bin/phpunit'] as const;
const vendorPath = /(?:^|\/)vendor\//u;
const testFile = /(?:^|\/)tests?\/.*\.php$|Test\.php$/u;
const unsafeArg = /["%!^&|<>]/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonObject(read: PresetProject['read'], path: string): Manifest | null {
  const text = read(path);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function manifestDependencies(manifest: Manifest): ReadonlySet<string> {
  const names = new Set<string>();
  for (const field of ['require', 'require-dev']) {
    const entries = manifest[field];
    if (!isRecord(entries)) continue;
    for (const name of Object.keys(entries)) names.add(name.toLowerCase());
  }
  return names;
}

function lockDependencies(read: PresetProject['read']): ReadonlySet<string> {
  const names = new Set<string>();
  const lock = readJsonObject(read, 'composer.lock');
  if (lock === null) return names;
  for (const field of ['packages', 'packages-dev']) {
    const list = lock[field];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (isRecord(entry) && typeof entry['name'] === 'string')
        names.add(entry['name'].toLowerCase());
    }
  }
  return names;
}

function binDirOf(
  manifest: Manifest,
): { readonly outcome: 'ok'; readonly dir: string } | { readonly outcome: 'refused' } {
  const config = manifest['config'];
  if (!isRecord(config) || config['bin-dir'] === undefined)
    return { outcome: 'ok', dir: 'vendor/bin' };
  const raw = config['bin-dir'];
  if (typeof raw !== 'string') return { outcome: 'refused' };
  const normalized = raw
    .replaceAll('\\', '/')
    .replace(/^\.\/(?=.)/u, '')
    .replace(/\/+$/u, '');
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.split('/').some((part) => part === '' || part === '.' || part === '..') ||
    unsafeArg.test(normalized)
  )
    return { outcome: 'refused' };
  return { outcome: 'ok', dir: normalized };
}

interface Runner {
  readonly name: 'pest' | 'phpunit';
  /** The program below the project folder that `php` starts. */
  readonly program: string;
  readonly environment: readonly string[];
}

/** The program that Composer or the project puts in place, or why none is known. */
function runnerOf(
  deps: ReadonlySet<string>,
  binDir: string,
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
): Runner | string {
  if (deps.has('pestphp/pest')) return { name: 'pest', program: `${binDir}/pest`, environment: [] };
  if (phpunitPackages.some((name) => deps.has(name)))
    return { name: 'phpunit', program: `${binDir}/phpunit`, environment: [] };
  const launcher = launcherPlaces.find((path) => tracked.has(path));
  const startsBridge = launcher !== undefined && /\bsimple-phpunit\b/u.test(read(launcher) ?? '');
  if (deps.has(phpunitBridge) && (launcher === undefined || startsBridge))
    return {
      name: 'phpunit',
      program: launcher ?? `${binDir}/simple-phpunit`,
      // They decide which PHPUnit the bridge looks for and where Composer keeps its files.
      environment: ['COMPOSER_HOME', 'SYMFONY_PHPUNIT_VERSION'],
    };
  return launcher === undefined
    ? `Its composer.json names no package that installs PHPUnit, so ${binDir}/phpunit may not exist. If it does after "composer install", name it yourself. ${example}`
    : `"${launcher}" is a launcher of your own. Name the command that runs the tests and writes a report with --test-command and --test-reports.`;
}

// Keep the script names for matching a plan without printing its script bodies.
export const composerScripts = new WeakMap<NotRun, readonly string[]>();

export function scriptNotice(names: readonly string[]): NotRun {
  const reason =
    `defines Composer test script${names.length === 1 ? '' : 's'} ` +
    names.map((name) => JSON.stringify(name)).join(', ');
  const note = { folder: '.', file: 'composer.json', reason };
  composerScripts.set(note, names);
  return note;
}

function testScripts(manifest: Manifest) {
  const scripts = manifest['scripts'];
  if (!isRecord(scripts)) return [];
  return Object.keys(scripts)
    .filter((name) => {
      if (
        !/^[a-z0-9][a-z0-9:._-]*$/iu.test(name) ||
        !/(?:^|[:._-])(?:tests?|unit|integration|e2e|spec)(?:$|[:._-])/iu.test(name)
      )
        return false;
      const body = scripts[name];
      return (Array.isArray(body) ? body : [body]).some(
        (line) => typeof line === 'string' && line.trim(),
      );
    })
    .sort((a, b) => (a === 'test' ? -1 : b === 'test' ? 1 : a.localeCompare(b)));
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const manifest = readJsonObject(read, 'composer.json');
  if (manifest === null) return `Its composer.json is unreadable. ${example}`;

  // Ignore tracked vendor/ files so committed dependencies never look like repository tests.
  const ownPaths = paths.filter((path) => !vendorPath.test(path));
  const tracked = new Set(ownPaths);

  const deps = new Set(manifestDependencies(manifest));
  if (tracked.has('composer.lock')) {
    for (const name of lockDependencies(read)) deps.add(name);
  }

  const configFile = phpunitConfigs.find((name) => tracked.has(name));
  // A composer.json without a supported test runner stops nobody else in a mixed repository.
  if (!['pestphp/pest', phpunitBridge, ...phpunitPackages].some((name) => deps.has(name))) {
    const scripts = testScripts(manifest);
    if (scripts.length) return { commands: [], environment: [], notRun: [scriptNotice(scripts)] };
    if (configFile === undefined) return { commands: [], environment: [] };
  }

  const testFolder = conventionalTestFolders.find((folder) =>
    ownPaths.some((path) => path.startsWith(`${folder}/`) && path.endsWith('.php')),
  );
  const outside = ownPaths.find(
    (path) =>
      testFile.test(path) && (testFolder === undefined || !path.startsWith(`${testFolder}/`)),
  );
  if (testFolder === undefined && outside === undefined) return { commands: [], environment: [] };
  if (configFile === undefined && outside !== undefined)
    return testFolder === undefined
      ? `"${outside}" is outside tests/ and test/, so name the full suite with --test-command and --test-reports.`
      : `"${outside}" is outside "${testFolder}/", so track a PHPUnit configuration that includes all test locations.`;

  const binDir = binDirOf(manifest);
  if (binDir.outcome === 'refused')
    return `Its composer.json configures an unsupported bin-dir. ${example}`;

  const runner = runnerOf(deps, binDir.dir, tracked, read);
  if (typeof runner === 'string') return runner;
  const reportFile = `{reports}/${runner.name}.xml`;
  const args: string[] = [
    runner.program,
    '--do-not-cache-result',
    ...(configFile !== undefined ? ['--configuration', configFile] : []),
    '--log-junit',
    reportFile,
    ...(configFile === undefined && testFolder !== undefined ? [testFolder] : []),
  ];

  const command: PresetCommand = {
    name: runner.name,
    tool: 'php',
    args,
    format: 'junit-xml',
    reports: [{ files: reportFile }],
  };
  return { commands: [command], environment: runner.environment };
}
