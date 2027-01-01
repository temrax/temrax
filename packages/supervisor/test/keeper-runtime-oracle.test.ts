// Counter-test of the Windows keeper on the pinned CPython runtime, written from the contract and
// not from the code. Record 0017 (amendment of 2026-12-06) and REQ-DIST-014 say: the runtime's
// files and keeper.py are pinned by SHA-256 and checked before every start; any other file is
// refused before reservation; nothing is compiled and nothing is downloaded in a job path.
// docs/delivery/windows-job-containment.md asks that the verified files be the started files.
// Expected values come from the pins and from Windows itself (the process table), never from the
// supervisor's own answers.
import { freshHelperStore, privateTestFolder } from './support/helper-store.ts';
import { earlierPins } from './support/keeper-3152.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  copyFileSync,
  statSync,
  utimesSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { waitForJob } from './support/job-state.ts';
import type { TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nativeExecution } from '../src/execution.ts';
import { versionKey, pruneHelpers } from '../src/artifact.ts';
import {
  type Ticket,
  helperFailureOf,
  hostSupervisor,
  jobArtifact,
  provisionCurrentHelper,
} from '../src/host.ts';
import { windowsBuilder, checkedWindowsHelper } from '../src/windows/provision.ts';
import { KEEPER_RUNTIME, KEEPER_SCRIPT } from '../src/windows/runtime-pin.ts';

const onWindows = { skip: process.platform !== 'win32' };
const pinned = [...KEEPER_RUNTIME.files, KEEPER_SCRIPT];
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const quick = (cwd: string) => ({
  executable: process.execPath,
  cwd,
  args: ['-e', 'process.stdout.write("ran")'],
  env: {},
  input: '',
});

function slotFolder(t: TestContext, prefix: string): string {
  const folder = privateTestFolder(prefix);
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

const generations = (slot: string) =>
  readdirSync(slot).filter((name) => /^generation-/u.test(name));

// A start refused before any reservation: a helper failure, and no generation in the directory.
async function refusedBeforeReservation(slot: string, what: string): Promise<void> {
  await assert.rejects(
    hostSupervisor.start(slot, { executable: process.execPath, cwd: slot, args: ['-e', ''] }),
    (error) => helperFailureOf(error) !== undefined,
    what,
  );
  assert.deepEqual(generations(slot), [], what + ': nothing reserved');
}

// Frozen independently from the two published layouts. The former script was common to both.
const releases = [
  {
    version: '1.0.0',
    previousFolder: '1fe429b93c7444f828b0cd72e01c9a54c46845b767c001aa27c96f091c8fe4c7',
    digest: '1e4c3f2761c302b56b910b4bcd0cfe3c66b922638cac7e983744ed9003dbfad2',
  },
  {
    version: '1.1.0',
    previousFolder: '7c44669b0a5531e35ec9398832586675c6c201b09db4cbdeadf2685a752ddebc',
    digest: '18edf213322b1bbff64588c091993094911e5528bb48a231a6a6e812c2614661',
  },
];
type Release = (typeof releases)[number];

test('new Windows jobs use only the new keeper manifest and version folder', () => {
  assert.equal(windowsBuilder.authorised?.length, 1);
  for (const { previousFolder, digest } of releases) {
    assert.notEqual(versionKey(windowsBuilder), previousFolder);
    assert.notEqual(windowsBuilder.authorised?.[0], digest);
  }
});

test('the previous Windows manifest and its folder cannot be interchanged with current ones', (t) => {
  const check = t.mock.method(windowsBuilder, 'checkFolder', () =>
    assert.fail('unexpected folder read'),
  );
  const store = privateTestFolder('temrax-pairs-');
  t.after(() => rmSync(store, { recursive: true, force: true }));
  const pairs = [
    ...releases,
    { previousFolder: versionKey(windowsBuilder), digest: windowsBuilder.authorised![0]! },
  ];
  for (const { previousFolder: folder, digest } of pairs) {
    const path = join(store, 'win32-x64-python', folder, 'python.exe');
    for (const { digest: sha256 } of pairs) {
      if (digest !== sha256)
        assert.throws(() => checkedWindowsHelper({ path, sha256 }), /artifact-unavailable/);
    }
  }
  assert.equal(check.mock.callCount(), 0);
});

// Recreate the old release's builder from its authenticated bytes for one real start.
// The supervisor, generation records and references are real. Restore the new builder
// before the first inspection, cancellation or new start.
async function earlierRuntime() {
  const { earlierArchive, upgradeCache, readZip } =
    await import('../../../scripts/keeper-runtime.ts');
  const archive = readFileSync(join(upgradeCache(), earlierArchive.name));
  assert.equal(sha256(archive), 'd012f3aa29cf07436dae8aea1fec0fd195c2612a0b059b1f915ae0afb9ad1f62');
  const files = readZip(archive);
  assert.equal(files.size, 39);
  return files;
}

function installedRuntime() {
  const installed = dirname(
    fileURLToPath(import.meta.resolve('@temrax/keeper-win32-x64/package.json')),
  );
  const folder = join(installed, 'runtime');
  const names = readdirSync(folder);
  assert.equal(names.length, 33);
  return new Map(names.map((name) => [name, readFileSync(join(folder, name))]));
}

async function earlierJob(slot: string, { version, previousFolder, digest }: Release) {
  const files = version === '1.0.0' ? await earlierRuntime() : installedRuntime();
  const names = [...files.keys()].sort();
  files.set('keeper.py', readFileSync(new URL('./support/keeper-1.0.py', import.meta.url)));
  names.push('keeper.py');
  const pins = names.map((name) => [name, sha256(files.get(name)!)] as const);
  if (version === '1.0.0') assert.deepEqual(pins, earlierPins);
  const identity = JSON.stringify(['temrax-python-keeper/1', pins]);
  assert.equal(
    sha256(Buffer.from(JSON.stringify(['temrax-helper/1', 'win32-x64-python', identity]))),
    previousFolder,
  );
  assert.equal(manifest(pins), digest);
  const current = { ...windowsBuilder };
  try {
    Object.assign(windowsBuilder, {
      identity: () => identity,
      files: names,
      authorised: [digest],
      build(folder: string) {
        for (const [name, bytes] of files) writeFileSync(join(folder, name), bytes, { flag: 'wx' });
        return join(folder, 'python.exe');
      },
    });
    return await hostSupervisor.start(slot, {
      executable: process.execPath,
      cwd: slot,
      args: ['-e', 'setTimeout(()=>{},120000)'],
    });
  } finally {
    Object.assign(windowsBuilder, current);
  }
}

function manifest(pins: readonly (readonly [string, string])[]) {
  return sha256(
    Buffer.from(
      pins
        .map(([name, sum]) => name + ' ' + sum + '\n')
        .sort()
        .join(''),
    ),
  );
}

function contents(dir: string) {
  return readdirSync(dir)
    .sort()
    .map((name) => [name, sha256(readFileSync(join(dir, name)))] as const);
}

async function waitFor(ticket: Ticket, state: 'running' | 'confirmed-end') {
  const current = await waitForJob(ticket, state);
  assert.equal(current.state, state);
}

async function checkEarlierCopies(
  t: TestContext,
  ticket: Ticket,
  old: string,
  { previousFolder, digest }: Release,
) {
  const file = join(ticket.slot, 'generation-' + ticket.generation, 'artifact');
  const original = readFileSync(file);
  const priorGenerations = generations(ticket.slot);
  const permissions = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
  for (const change of ['byte', 'added', 'third', 'writable']) {
    const variant = join(slotFolder(t, 'temrax-copy-'), 'win32-x64-python');
    const dir = join(variant, previousFolder);
    windowsBuilder.createFolder(variant);
    windowsBuilder.createFolder(dir);
    for (const name of readdirSync(old)) copyFileSync(join(old, name), join(dir, name));
    const record = { path: join(dir, 'python.exe'), sha256: digest };
    writeFileSync(file, JSON.stringify(record));
    try {
      assert.deepEqual(contents(dir), contents(old));
      // The store checks permissions at first use. Only the writable copy must be
      // changed before that first check.
      if (change === 'writable') {
        execFileSync(permissions, [dir, '/grant', '*S-1-1-0:(OI)(CI)M'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
        if (change === 'added') writeFileSync(join(dir, 'extra.txt'), 'extra');
        else {
          const path = join(dir, 'LICENSE.txt');
          const bytes = readFileSync(path);
          bytes[0]! ^= 1;
          writeFileSync(path, bytes);
          if (change === 'third') {
            record.sha256 = manifest(contents(dir).filter(([name]) => name !== 'sha256'));
            assert.notEqual(record.sha256, digest);
            writeFileSync(join(dir, 'sha256'), record.sha256);
            writeFileSync(file, JSON.stringify(record));
          }
        }
      }
      const state = hostSupervisor.inspect(ticket);
      assert.equal(state.state, 'unconfirmed', change);
      assert.equal(
        state.reason,
        change === 'writable' ? 'helper-failed' : 'artifact-unavailable',
        change,
      );
      await assert.rejects(
        hostSupervisor.start(ticket.slot, {
          executable: process.execPath,
          cwd: ticket.slot,
          args: ['-e', ''],
        }),
        /occupied/,
        change,
      );
      assert.deepEqual(generations(ticket.slot), priorGenerations, change);
      if (change === 'writable') {
        execFileSync(permissions, [dir, '/remove:g', '*S-1-1-0'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } else if (change === 'added') rmSync(join(dir, 'extra.txt'));
      else {
        copyFileSync(join(old, 'LICENSE.txt'), join(dir, 'LICENSE.txt'));
        if (change === 'third') {
          record.sha256 = digest;
          writeFileSync(join(dir, 'sha256'), digest);
          writeFileSync(file, JSON.stringify(record));
        }
      }
      assert.deepEqual(contents(dir), contents(old));
      assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end', change);
      t.diagnostic(change + ' refused without reservation, restored helper confirmed');
    } finally {
      writeFileSync(file, original);
    }
  }
}

for (const release of releases)
  test(
    `Windows: updating from ${release.version} keeps a referenced old version and starts only the new one`,
    onWindows,
    async (t) => {
      const store = freshHelperStore(t);
      windowsBuilder.ownFolder(store);
      const variant = join(store, 'win32-x64-python');
      const { previousFolder, digest } = release;
      const old = join(variant, previousFolder);
      const slot = slotFolder(t, 'temrax-update-');
      windowsBuilder.ownFolder(slot);
      const ticket = await earlierJob(slot, release);
      const snapshot = () =>
        contents(old).map(([name, sum]) => [name, sum, statSync(join(old, name)).mtimeMs]);
      const before = snapshot();
      const reference = join(variant, 'refs', ticket.token);
      const key = versionKey(windowsBuilder);
      try {
        assert.deepEqual(jobArtifact(ticket), { path: join(old, 'python.exe'), sha256: digest });
        assert.deepEqual(JSON.parse(readFileSync(reference, 'utf8')), {
          key: previousFolder,
          job: join(slot, 'generation-' + ticket.generation),
        });
        assert.equal(readFileSync(join(old, 'sha256'), 'utf8'), digest);
        await waitFor(ticket, 'running');
        utimesSync(old, 1, 1);
        assert.equal(provisionCurrentHelper().path, join(variant, key, 'python.exe'));
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(pruneHelpers(variant, key, windowsBuilder, 0), []);
        assert.deepEqual(snapshot(), before);
        assert.ok(existsSync(reference));
        assert.ok(
          !readdirSync(variant).some((name) => name.startsWith('retired-' + previousFolder)),
        );
        assert.ok(!existsSync(join(variant, 'failed-' + previousFolder)));
        assert.equal(hostSupervisor.inspect(ticket).state, 'running');
      } finally {
        hostSupervisor.cancel(ticket);
        await waitFor(ticket, 'confirmed-end');
      }
      assert.deepEqual(snapshot(), before);
      await checkEarlierCopies(t, ticket, old, release);
      const result = await nativeExecution(slot)(quick(slot));
      assert.equal(result.confirmedEnd, true);
      assert.equal(result.stdout, 'ran');
      assert.ok(result.ticket);
      assert.equal(result.ticket.generation, ticket.generation + 1);
      const current = jobArtifact(result.ticket);
      assert.ok(current);
      assert.equal(current.path, join(variant, key, 'python.exe'));
      t.diagnostic(
        'Delivered runtime: ' +
          readdirSync(
            join(
              dirname(fileURLToPath(import.meta.resolve('@temrax/keeper-win32-x64/package.json'))),
              'runtime',
            ),
          )
            .sort()
            .join(', '),
      );
      assert.deepEqual(
        readdirSync(dirname(current.path)).sort(),
        [...pinned.map((file) => file.name), 'sha256'].sort(),
      );
      assert.notEqual(dirname(current.path), old);
      assert.notEqual(current.sha256, digest);
      assert.deepEqual(windowsBuilder.authorised, [current.sha256]);
      assert.deepEqual(snapshot(), before);
      assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
    },
  );

test(
  'Windows: every pinned file changed by one byte, an added file and a missing file refuse the start before reservation',
  onWindows,
  async (t) => {
    freshHelperStore(t);
    const slot = slotFolder(t, 'temrax-oracle-pins-');
    const version = dirname(provisionCurrentHelper().path);
    // The stored version is exactly the pinned files, as the pins name them, beside its record.
    const stored = readdirSync(version).filter((name) => name !== 'sha256');
    assert.deepEqual(stored.sort(), pinned.map((file) => file.name).sort());
    for (const file of pinned)
      assert.equal(sha256(readFileSync(join(version, file.name))), file.sha256, file.name);
    for (const file of pinned) {
      const path = join(version, file.name);
      const bytes = readFileSync(path);
      const changed = Buffer.from(bytes);
      changed[changed.length >> 1]! ^= 0x01;
      writeFileSync(path, changed);
      await refusedBeforeReservation(slot, 'changed ' + file.name);
      writeFileSync(path, bytes);
    }
    for (const name of ['sitecustomize.py', 'python315._pth.bak', 'keeper.pyc']) {
      writeFileSync(join(version, name), 'import os\n');
      await refusedBeforeReservation(slot, 'added ' + name);
      rmSync(join(version, name));
    }
    for (const name of ['python315._pth', KEEPER_SCRIPT.name, 'libffi-8.dll']) {
      renameSync(join(version, name), join(slot, name + '.aside'));
      await refusedBeforeReservation(slot, 'missing ' + name);
      renameSync(join(slot, name + '.aside'), join(version, name));
    }
    // With every file restored the next job runs to a confirmed end.
    const result = await nativeExecution(slot)(quick(slot));
    assert.equal(result.confirmedEnd, true);
    assert.equal(result.stdout, 'ran');
  },
);

test(
  'Windows: the keeper Windows runs is the stored python.exe with the stored keeper.py',
  onWindows,
  async (t) => {
    freshHelperStore(t);
    const slot = slotFolder(t, 'temrax-oracle-image-');
    const ticket = await hostSupervisor.start(slot, {
      executable: process.execPath,
      cwd: slot,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
    });
    try {
      const [token, pid] = readFileSync(
        join(slot, 'generation-' + ticket.generation, 'keeper'),
        'utf8',
      ).split('\n');
      assert.equal(token, ticket.token);
      const record = jobArtifact(ticket)!;
      // Windows' own account of the keeper process, read through CIM; Windows PowerShell gets an
      // environment without a module path another PowerShell may have set.
      const environment = { ...process.env };
      delete environment.PSModulePath;
      const answer = execFileSync(
        join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; ` +
            `$p.ExecutablePath; $p.CommandLine`,
        ],
        { encoding: 'utf8', windowsHide: true, env: environment },
      ).split(/\r?\n/u);
      const [image, commandLine] = answer;
      assert.equal(image!.toLowerCase(), record.path.toLowerCase());
      const script = join(dirname(record.path), KEEPER_SCRIPT.name).toLowerCase();
      assert.ok(commandLine!.toLowerCase().includes(script), commandLine);
      // The started files are the pinned bytes.
      for (const file of pinned)
        assert.equal(
          sha256(readFileSync(join(dirname(record.path), file.name))),
          file.sha256,
          file.name,
        );
    } finally {
      hostSupervisor.cancel(ticket);
      const until = Date.now() + 120_000;
      while (hostSupervisor.inspect(ticket).state !== 'confirmed-end' && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(hostSupervisor.inspect(ticket).state, 'confirmed-end');
  },
);

// A process that sees another platform package in place of the installed one: the module
// resolver answers the package's name with `package`, nothing else changes. It starts one job and
// reports what happened, which programs it started and whether anything was fetched.
const probe = (indexUrl: string) => `
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import { pathToFileURL } from 'node:url';
const fake = process.env.ORACLE_PLATFORM_PACKAGE;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@temrax/keeper-win32-x64/package.json')
      return { url: pathToFileURL(fake + '/package.json').href, shortCircuit: true };
    return next(specifier, context);
  },
});
const started = [];
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const original = childProcess[name];
  childProcess[name] = (file, ...rest) => { started.push(String(file)); return original(file, ...rest); };
}
syncBuiltinESMExports();
let fetched = false;
globalThis.fetch = async () => { fetched = true; throw new Error('fetch refused'); };
const { start, recover } = await import(${JSON.stringify(indexUrl)});
const slot = process.argv[1];
let report;
try {
  await start(slot, { executable: process.execPath, cwd: slot, args: ['-e', ''] });
  report = { started: true };
} catch (error) {
  report = { refused: error.record ?? null, message: error.message };
}
report.recovered = recover(slot) ?? null;
report.programs = started;
report.fetched = fetched;
process.stdout.write(JSON.stringify(report));
`;

test(
  'Windows: a platform package without its runtime, or with a changed file, refuses before reservation; nothing is compiled or fetched',
  onWindows,
  async (t) => {
    const installed = dirname(
      fileURLToPath(import.meta.resolve('@temrax/keeper-win32-x64/package.json')),
    );
    const indexUrl = pathToFileURL(
      fileURLToPath(new URL('../src/windows/index.ts', import.meta.url)),
    ).href;
    const variants: [string, (folder: string) => void][] = [
      ['no runtime', () => {}],
      [
        'an excluded file',
        (folder) => writeFileSync(join(folder, 'runtime', '_ssl.pyd'), 'unused'),
      ],
      ['a missing runtime file', (folder) => rmSync(join(folder, 'runtime', 'python315.zip'))],
      [
        'a changed runtime file',
        (folder) => {
          const path = join(folder, 'runtime', 'python315.dll');
          const bytes = readFileSync(path);
          bytes[bytes.length >> 1]! ^= 0x01;
          writeFileSync(path, bytes);
        },
      ],
      [
        'a changed keeper script',
        (folder) => writeFileSync(join(folder, KEEPER_SCRIPT.name), '# another keeper\n'),
      ],
    ];
    for (const [what, damage] of variants) {
      const folder = privateTestFolder('temrax-oracle-package-');
      t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
      cpSync(join(installed, 'package.json'), join(folder, 'package.json'));
      if (what !== 'no runtime') {
        cpSync(join(installed, KEEPER_SCRIPT.name), join(folder, KEEPER_SCRIPT.name));
        cpSync(join(installed, 'runtime'), join(folder, 'runtime'), { recursive: true });
      }
      damage(folder);
      // The probe's own helper store, so nothing it does reaches this process's store.
      const store = slotFolder(t, 'temrax-oracle-store-');
      const slot = slotFolder(t, 'temrax-oracle-slot-');
      const child = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', probe(indexUrl), slot],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60000,
          env: {
            ...process.env,
            ORACLE_PLATFORM_PACKAGE: folder,
            TEMRAX_HELPER_STORE: store,
            TEMRAX_TEST_HELPER_STORE: store,
          },
        },
      );
      assert.equal(child.status, 0, what + ': ' + child.stderr);
      const report = JSON.parse(child.stdout) as {
        refused?: { cause: { call: string; detail: string | null } } | null;
        recovered: unknown;
        programs: string[];
        fetched: boolean;
      };
      assert.equal(report.refused?.cause.call, 'provision', what);
      if (what === 'an excluded file')
        assert.equal(report.refused?.cause.detail, 'helper-runtime-changed');
      assert.equal(report.recovered, null, what + ': nothing reserved');
      assert.deepEqual(generations(slot), [], what);
      assert.equal(report.fetched, false, what + ': nothing fetched');
      const compilers = report.programs.filter((file) =>
        /(?:^|[\\/])(?:csc|cc|gcc|cl)\.exe$/iu.test(file),
      );
      assert.deepEqual(compilers, [], what + ': nothing compiled');
      const fromPackage = report.programs.filter((file) =>
        file.toLowerCase().startsWith(folder.toLowerCase()),
      );
      assert.deepEqual(fromPackage, [], what + ': nothing started from the package');
      // No version was published from the damaged package, and no failure was recorded for it.
      const variant = join(store, 'win32-x64-python');
      const kept = existsSync(variant)
        ? readdirSync(variant).filter((name) => /^(?:[0-9a-f]{64}|failed-.*)$/u.test(name))
        : [];
      assert.deepEqual(kept, [], what + ': nothing published or recorded');
    }
    // The installed package still provisions: the damage was the copies' alone.
    freshHelperStore(t);
    const slot = slotFolder(t, 'temrax-oracle-after-');
    const result = await nativeExecution(slot)(quick(slot));
    assert.equal(result.confirmedEnd, true);
  },
);
