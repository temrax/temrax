// REQ-DIST-007. Use two trusted local pack outputs. No registry, lifecycle
// scripts or pre-existing project installation participates in the switch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replay } from '../packages/bench/src/replay.ts';
import { copySyntheticSuite, readSyntheticSuite } from '../packages/bench/src/synthetic.ts';
import { readRelease } from './release.ts';
import { older } from './release-check/registry.ts';

const [original, upgrade, ...extra] = process.argv.slice(2);
assert(original && upgrade && !extra.length, 'Pass the old and new release directories.');
const suite = new URL('../packages/bench/synthetic/', import.meta.url);
const example = new URL('../docs/delivery/team/', import.meta.url);
const task = new URL('../packages/bench/cases/toy-queue/', import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'team-rollback-'));
const tools = join(root, 'tools');
const project = join(root, 'project');
const config = join(project, 'temrax.config.json');
const projectText = readFileSync(new URL('temrax.config.json', example), 'utf8');
const override = readFileSync(new URL('override.json', example), 'utf8');
const manifest = join(tools, 'package.json');
const lock = join(tools, 'package-lock.json');

function npm(...args: string[]) {
  const windows = process.platform === 'win32';
  const cli = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  execFileSync(
    windows ? process.execPath : 'npm',
    [
      ...(windows ? [cli] : []),
      ...args,
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--cache=cache',
      '--registry=https://registry.invalid',
      '--userconfig=user.ini',
      '--globalconfig=global.ini',
    ],
    {
      cwd: tools,
      windowsHide: true,
      timeout: 120000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TMP: root,
        TEMP: root,
        HOME: root,
        USERPROFILE: root,
        APPDATA: root,
        LOCALAPPDATA: root,
      },
    },
  );
}

function stage(directory: string) {
  const { packages } = readRelease(directory);
  const version = packages.find((p) => p.name === 'temrax')?.version;
  assert(version && packages.every((p) => p.version === version && !p.private));
  const files: string[] = [];
  for (const { folder, tarball } of packages) {
    if (
      folder.startsWith('keeper-') &&
      folder !== 'keeper-' + process.platform + '-' + process.arch
    )
      continue;
    copyFileSync(join(directory, 'tarballs', tarball), join(tools, tarball));
    files.push('./' + tarball);
  }
  return { version, files };
}

async function check(version: string, step: string) {
  const cli = join(tools, 'node_modules/temrax');
  const pkg = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
  assert.equal(pkg.version, version);
  const help = execFileSync(process.execPath, [join(cli, pkg.bin.temrax), '--help'], {
    cwd: project,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(help, /temrax <command>/);
  assert.equal(readFileSync(config, 'utf8'), projectText);
  // Use a fresh process to load the installed version after each npm ci.
  const mode = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import {readFileSync} from 'node:fs';
    import {resolveConfig} from '@temrax/core/config';
    const config=resolveConfig(JSON.parse(readFileSync(0,'utf8')));
    console.log(JSON.stringify([config.operation.mode,config.mergeGovernance.approvers]));
  `,
    ],
    {
      cwd: tools,
      input: JSON.stringify({ project: projectText, override }),
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.deepEqual(JSON.parse(mode), ['team', ['example-owner']]);
  const room = join(root, step);
  mkdirSync(room);
  const doc = (name: string) => readFileSync(new URL(name + '.json', task), 'utf8');
  const result = await replay(room, doc('task'), doc('assessment'));
  console.log(step, version, JSON.parse(result).observed.outcome);
  return result;
}

try {
  mkdirSync(tools);
  copySyntheticSuite(readSyntheticSuite(fileURLToPath(suite)), project, 'initial');
  writeFileSync(config, projectText, { flag: 'wx' });
  const first = stage(resolve(original));
  const second = stage(resolve(upgrade));
  assert(older(first.version, second.version), 'Expected an upgrade.');
  writeFileSync(manifest, JSON.stringify({ name: 'team-tools', private: true }));
  npm('install', '--save-exact', ...first.files);
  const saved = [manifest, lock].map((file) => ({ file, bytes: readFileSync(file) }));
  const expected = await check(first.version, 'start');
  npm('ci');
  assert.equal(await check(first.version, 'hold'), expected);
  npm('install', '--save-exact', ...second.files);
  assert.equal(await check(second.version, 'upgrade'), expected);
  for (const { file, bytes } of saved) writeFileSync(file, bytes);
  npm('ci');
  assert.equal(await check(first.version, 'rollback'), expected);
  for (const { file, bytes } of saved) assert.deepEqual(readFileSync(file), bytes);
} finally {
  rmSync(root, { recursive: true, force: true });
}
