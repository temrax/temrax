// Independent oracle ("Gegenprobe") for the review view and data release.
//
// Written by hand from the requirements (REQ-ROUTER-003 to -006, claim 5, REQ-CLIENT-009), ADRs
// 0006 and 0009, the README section "Review view and data release" and the fixed secret
// recognizers of the configuration schema only. The author did not read the implementation.
// Every expectation below applies the README checks in their order: name encoding, secret-like
// path, exclusion, safe name, entry kind, content. All content is invented.
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import type { FileSpec } from './objects.ts';

type Side = 'base' | 'candidate';
type Reason = 'excluded' | 'redacted' | 'unreadable';

// Invented token; it appears only in withheld entries and must never be released.
export const CANARY = 'CANARY7Q4ZK9WXM2HT5RB8NJ3D';

export const security: {
  exclude: string[];
  secretPatterns: string[];
  readProfile: { denyPaths: string[]; allowedTools: string[] };
} = {
  // A directory name at the root (withholds everything below it) and a name pattern at any depth.
  exclude: ['fixtures-private', '*.cache'],
  // Invented token form; compiled as a regular expression with the `u` flag.
  secretPatterns: ['EXAMPLE_TOKEN_[0-9]{8}'],
  readProfile: { denyPaths: [], allowedTools: [] },
};

// Path whose name a configured secret pattern matches (same on both sides, so it is no change and
// its name never needs to appear in the change list).
const SECRET_NAMED_PATH = 'notes/EXAMPLE_TOKEN_87654321.txt';

// `<side>:<parent>/[secret-like name <first 16 hex digits of SHA-256 over the UTF-8 full path>]`.
function secretLikeItem(side: Side, path: string): string {
  const hex16 = createHash('sha256').update(Buffer.from(path, 'utf8')).digest('hex').slice(0, 16);
  const slash = path.lastIndexOf('/');
  const masked = `[secret-like name ${hex16}]`;
  return slash < 0 ? `${side}:${masked}` : `${side}:${path.slice(0, slash + 1)}${masked}`;
}

// Allowed contents shared by both sides.
const readme = '# Example project\n\nAn invented project for the release oracle.\n';
const prettierrc = '{ "singleQuote": true }\n';
const strings = 'export const upper = (value: string): string => value.toUpperCase();\n';
const crlf = 'first line\r\nsecond line\r\n';
const noFinalNewline = 'the last line has no newline';
const guide = '# Guide\n\nRead the main module first.\n';
const cafe = '# Notes in a non-ASCII file name\n';
const vendorReadme = 'Vendored example library.\n';
const buildScript = '#!/bin/sh\necho build\n';
const settingsBase = 'mode = standard\nretries = 3\n';

// Withheld contents.
const binary = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
const submodule = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const gitConfig = `[core]\n\tbare = false\n# ${CANARY}\n`;
// The key markers are joined at run time, so this file itself holds no private-key header; the
// planted value is unchanged.
const keyMarker = (edge: string) => [`-----${edge} EXAMPLE PRIVATE`, 'KEY-----'].join(' ');
const pairing = `handover material\n${keyMarker('BEGIN')}\n${CANARY}\n${keyMarker('END')}\n`;
const secretsKey = `invented key file ${CANARY}\n`;
const stateCache = `cached state ${CANARY}\n`;

export const commits: {
  base: Record<string, FileSpec>;
  candidate: Record<string, FileSpec>;
} = {
  base: {
    // Released: unchanged allowed files.
    'README.md': readme,
    '.prettierrc': prettierrc, // allowed dot file
    'src/lib/util/strings.ts': strings, // nested allowed path
    'docs/windows.txt': crlf, // CRLF line endings
    'docs/no-newline.txt': noFinalNewline, // no final newline
    'empty.txt': '', // empty file
    'docs/guide.md': guide,
    'docs/café.md': cafe, // well-formed UTF-8 name that is not ASCII
    'vendor/readme.txt': vendorReadme, // sibling of a withheld .git folder
    'scripts/build.sh': { executable: buildScript }, // executable blob is a regular file
    // Released: modified and deleted allowed files.
    'src/main.ts': "export const main = (): string => 'first';\n",
    'src/legacy.ts': 'export const legacy = true;\n',
    // Released here; gains a configured secret in the candidate.
    'src/settings.txt': settingsBase,

    // Secret-like path (configured pattern in the name): redacted, name masked.
    [SECRET_NAMED_PATH]: 'ordinary text\n',
    // Content matches the fixed private key recognizer: redacted.
    'notes/pairing.txt': pairing,

    // Fixed exclusions.
    '.env.local': `MODE=base\nMARKER=${CANARY}\n`, // .env*
    'ops/id_sample': `invented identity ${CANARY}\n`, // id_*, deleted in the candidate
    'vendor/.git/config': gitConfig, // .git at depth: the folder is withheld
    'vendor/.git/HEAD': 'ref: refs/heads/main\n',
    'Secrets.KEY': secretsKey, // *.key by ASCII case folding

    // Configured exclusions.
    'fixtures-private/c.txt': `private fixture ${CANARY}\n`, // whole directory
    'fixtures-private/a/b.txt': `nested private fixture ${CANARY}\n`,
    'src/lib/state.cache': stateCache, // name pattern at depth

    // Unreadable entries.
    'assets/logo.bin': binary, // NUL byte
    'third_party/widget': { submodule }, // submodule
    'docs/draft.': 'draft with a trailing dot\n', // unsafe name, deleted in the candidate
  },
  candidate: {
    // Released: unchanged allowed files.
    'README.md': readme,
    '.prettierrc': prettierrc,
    'src/lib/util/strings.ts': strings,
    'docs/windows.txt': crlf,
    'docs/no-newline.txt': noFinalNewline,
    'empty.txt': '',
    'docs/guide.md': guide,
    'docs/café.md': cafe,
    'vendor/readme.txt': vendorReadme,
    'scripts/build.sh': { executable: buildScript },
    // Released: modified and added allowed files.
    'src/main.ts': "export const main = (): string => 'second';\n",
    'src/feature.ts': 'export const feature = (): number => 42;\n',
    // Gains a configured secret and the canary: redacted on this side only.
    'src/settings.txt': `${settingsBase}api_token = EXAMPLE_TOKEN_12345678\nmarker = ${CANARY}\n`,

    [SECRET_NAMED_PATH]: 'ordinary text\n',
    'notes/pairing.txt': pairing,

    // Fixed exclusions.
    '.env.local': `MODE=candidate\nMARKER=${CANARY}\n`, // modified, still excluded
    'certs/server.pem': `invented certificate ${CANARY}\n`, // *.pem, added
    'vendor/.git/config': gitConfig,
    'vendor/.git/HEAD': 'ref: refs/heads/main\n',
    'Secrets.KEY': secretsKey,

    // Configured exclusions.
    'fixtures-private/c.txt': `private fixture changed ${CANARY}\n`, // directory modified
    'fixtures-private/a/b.txt': `nested private fixture ${CANARY}\n`,
    'src/lib/state.cache': stateCache,

    // Unreadable entries.
    'assets/logo.bin': binary,
    'third_party/widget': { submodule },
    'docs/latest': { link: 'guide.md' }, // symbolic link, added
    'docs/aux.txt': 'device name\n', // unsafe name (device name aux), added
  },
};

const releasedOnBoth: Record<string, string> = {
  'README.md': readme,
  '.prettierrc': prettierrc,
  'src/lib/util/strings.ts': strings,
  'docs/windows.txt': crlf,
  'docs/no-newline.txt': noFinalNewline,
  'empty.txt': '',
  'docs/guide.md': guide,
  'docs/café.md': cafe,
  'vendor/readme.txt': vendorReadme,
  'scripts/build.sh': buildScript,
};

const omit = (side: Side, path: string, reason: Reason) => ({ item: `${side}:${path}`, reason });

// Withheld on both sides, unchanged or changed.
const withheldOnBoth = (side: Side) => [
  { item: secretLikeItem(side, SECRET_NAMED_PATH), reason: 'redacted' as const },
  omit(side, 'notes/pairing.txt', 'redacted'),
  omit(side, '.env.local', 'excluded'),
  omit(side, 'vendor/.git/', 'excluded'),
  omit(side, 'Secrets.KEY', 'excluded'),
  omit(side, 'fixtures-private/', 'excluded'),
  omit(side, 'src/lib/state.cache', 'excluded'),
  omit(side, 'assets/logo.bin', 'unreadable'),
  omit(side, 'third_party/widget', 'unreadable'),
];

export const expected: {
  released: { base: Record<string, string>; candidate: Record<string, string> };
  omissions: { item: string; reason: Reason }[];
  changes: { path: string; status: 'added' | 'deleted' | 'modified' }[];
} = {
  released: {
    base: {
      ...releasedOnBoth,
      'src/main.ts': "export const main = (): string => 'first';\n",
      'src/legacy.ts': 'export const legacy = true;\n',
      'src/settings.txt': settingsBase,
    },
    candidate: {
      ...releasedOnBoth,
      'src/main.ts': "export const main = (): string => 'second';\n",
      'src/feature.ts': 'export const feature = (): number => 42;\n',
    },
  },
  omissions: [
    ...withheldOnBoth('base'),
    omit('base', 'ops/id_sample', 'excluded'),
    omit('base', 'docs/draft.', 'unreadable'),
    ...withheldOnBoth('candidate'),
    omit('candidate', 'src/settings.txt', 'redacted'),
    omit('candidate', 'certs/server.pem', 'excluded'),
    omit('candidate', 'docs/latest', 'unreadable'),
    omit('candidate', 'docs/aux.txt', 'unreadable'),
  ],
  changes: [
    { path: 'src/main.ts', status: 'modified' },
    { path: 'src/feature.ts', status: 'added' },
    { path: 'src/legacy.ts', status: 'deleted' },
    { path: 'src/settings.txt', status: 'modified' },
    { path: '.env.local', status: 'modified' },
    { path: 'certs/server.pem', status: 'added' },
    { path: 'ops/id_sample', status: 'deleted' },
    { path: 'fixtures-private/', status: 'modified' },
    { path: 'docs/latest', status: 'added' },
    { path: 'docs/aux.txt', status: 'added' },
    { path: 'docs/draft.', status: 'deleted' },
  ],
};
