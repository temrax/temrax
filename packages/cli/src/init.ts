import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Host } from './host.ts';
import { hostPath, parseOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { procedure } from './procedure.ts';

const configuration = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

const deny = [
  'Read(./.env*)',
  'Read(**/.env*)',
  'Read(**/*.pem)',
  'Read(**/*.key)',
  'Read(**/*.p12)',
  'Read(**/*.pfx)',
  'Read(**/id_rsa*)',
  'Read(**/id_ecdsa*)',
  'Read(**/id_ed25519*)',
  'Read(**/auth.json)',
  'Read(./.local/**)',
  'Read(**/.local/**)',
];

const start = '<!-- temrax:start -->';
const end = '<!-- temrax:end -->';
const block = [start, '', procedure, end].join('\n');
const compact = [start, procedure, end].join('\n');
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

function conflict(name: string): never {
  throw new CliRefusal(
    'init_conflict',
    `cannot install without changing existing content in ${name}`,
  );
}

export function procedureState(previous: string) {
  const text = previous.replaceAll('\r\n', '\n');
  if (!text.includes(start) && !text.includes(end)) return 'missing';
  if (
    text.split(start).length !== 2 ||
    text.split(end).length !== 2 ||
    ![block, compact].some((layout) => ('\n' + text + '\n').includes('\n' + layout + '\n'))
  )
    return 'changed';
  return 'current';
}

// Only append to project instructions. A partial or edited block needs a human decision.
function addition(name: string, previous: string | undefined, content: string) {
  if (previous === undefined) return content + '\n';
  if (name === 'AGENTS.md') {
    const state = procedureState(previous);
    if (state === 'changed') conflict(name);
    if (state === 'current') return '';
  } else if (/^@(?:\.\/)?AGENTS\.md$/mu.test(previous)) return '';
  return (previous.length === 0 ? '' : previous.endsWith('\n') ? '\n' : '\n\n') + content + '\n';
}

function prepare(root: string, name: string, content: string, append = false) {
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) conflict(name);
  const previous = stat ? readFileSync(file, 'utf8') : undefined;
  if (!append && previous !== undefined && previous !== content) conflict(name);
  const write = append ? addition(name, previous, content) : previous === undefined ? content : '';
  return { name, file, previous, stat, write };
}

export function init(argv: readonly string[], host: Host) {
  const arg = parseOptions(argv, { '--repository': 'value' }).value('--repository');
  const root = arg === undefined ? process.cwd() : hostPath(host, arg, '--repository');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) conflict('repository');
  const client = join(root, '.claude');
  const directory = lstatSync(client, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) conflict('.claude');

  // Check all four destinations before the first write. No existing file is ever truncated.
  const changes = [
    prepare(root, 'temrax.config.json', json(configuration)),
    prepare(root, 'AGENTS.md', block, true),
    prepare(root, 'CLAUDE.md', '@AGENTS.md', true),
    prepare(root, '.claude/settings.json', json({ permissions: { deny } })),
  ].filter((change) => change.write);
  if (!directory) mkdirSync(client);
  for (const { file, name, write, previous, stat } of changes) {
    if (previous === undefined) {
      writeFileSync(file, write, { flag: 'wx' });
      continue;
    }
    const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (
        !stat ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.nlink !== 1 ||
        readFileSync(fd, 'utf8') !== previous
      )
        conflict(name);
      writeFileSync(fd, write);
    } finally {
      closeSync(fd);
    }
  }
  host.write(
    JSON.stringify({ command: 'init', exit: EXIT.passed, changed: changes.map((c) => c.name) }),
  );
  return EXIT.passed;
}
