// The workspace declaration as stack and runner adapters read it: only in its fixed literal form,
// never evaluated; anything outside the form is unknown, never "no workspaces". Projects, folders
// and settings are invented.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readDeclarations, readWorkspaces } from '@temrax/core/workspaces';

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-workspaces-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const members = {
  'apps/web/package.json': '{}',
  'apps/api/package.json': '{}',
  'apps/notes/README.md': '',
  'libs/core/package.json': '{}',
  'tools/cli/package.json': '{}',
};
const declaration = (text: string) => ({
  'package.json': '{}',
  'pnpm-workspace.yaml': text,
  ...members,
});

test('a project without a declaration has no workspace', (t) => {
  assert.deepEqual(readWorkspaces(project(t, { 'package.json': '{}', ...members })), {
    outcome: 'none',
  });
});

test('pnpm-workspace.yaml in the fixed form names the folders that hold a manifest', (t) => {
  // Settings, comments, quoted keys of other entries and CRLF line ends are read past.
  const text = [
    '# toy workspace',
    'packages:',
    "  - 'apps/*'",
    '  - "libs/*"   # libraries',
    '  - tools/cli',
    '',
    'linkWorkspacePackages: true',
    'storeDir: ../toy-store/.pnpm',
    'overrides:',
    "  '@toy/a>b': 1.2.3",
    '  toy-c@2: ^2.0.0',
    'onlyBuiltDependencies:',
    '  - toy-native',
    '',
  ].join('\r\n');
  assert.deepEqual(readWorkspaces(project(t, declaration(text))), {
    outcome: 'found',
    source: 'pnpm-workspace.yaml',
    members: ['apps/api', 'apps/web', 'libs/core', 'tools/cli'],
  });
});

test('the manifest’s workspaces array is read in the same pattern form', (t) => {
  const root = project(t, {
    'package.json': JSON.stringify({ workspaces: ['apps/*', 'tools/cli'] }),
    ...members,
  });
  assert.deepEqual(readWorkspaces(root), {
    outcome: 'found',
    source: 'package.json',
    members: ['apps/api', 'apps/web', 'tools/cli'],
  });
});

test('pnpm-workspace.yaml outside the fixed form is unknown', (t) => {
  const texts = [
    'packages: [apps/*]\n',
    'packages:\n- apps/*\n',
    'packages:\n  - apps/*\n    - libs/*\n',
    'packages:\n  - apps/*\n   - libs/*\n',
    'packages:\n  - name: apps/*\n',
    'packages:\n  - *anchor\n',
    'packages: &list\n  - apps/*\n',
    'packages:\n  - apps/*\npackages:\n  - libs/*\n',
    "'packages':\n  - apps/*\n",
    '---\npackages:\n  - apps/*\n',
    '%YAML 1.2\npackages:\n  - apps/*\n',
    '  packages:\n  - apps/*\n',
    'packages:\n\t- apps/*\n',
    'packages:\n  - "apps/\\x2a"\n',
    'packages:\n  - apps/*\nnote: |\n  free text\n',
    'packages:\n',
    'other: 1\n',
    'packages:\n  - apps/*\rlibs/*\n',
    `packages:\n  - apps/*${String.fromCharCode(0x2028)}\n`,
  ];
  for (const text of texts)
    assert.deepEqual(
      readWorkspaces(project(t, declaration(text))),
      { outcome: 'unknown', reason: 'declaration_unread' },
      JSON.stringify(text),
    );
});

test('a pattern outside the grammar is unknown', (t) => {
  for (const pattern of [
    'apps/**',
    '!apps/notes',
    './apps/*',
    'apps/*/',
    '/apps/*',
    'apps/{web,api}',
    'apps/we?',
    'apps/[a-z]*',
    'apps/w*',
    '../outside/*',
    'apps/../libs/*',
    'node_modules/*',
    '-apps/*',
  ])
    assert.deepEqual(
      readWorkspaces(project(t, declaration(`packages:\n  - '${pattern}'\n`))),
      { outcome: 'unknown', reason: 'pattern_unread' },
      pattern,
    );
});

test('the manifest’s workspaces field outside an array of patterns is unknown', (t) => {
  for (const field of [{ packages: ['apps/*'] }, [], 'apps/*', [1], ['apps/**']])
    assert.equal(
      readWorkspaces(project(t, { 'package.json': JSON.stringify({ workspaces: field }) })).outcome,
      'unknown',
      JSON.stringify(field),
    );
  assert.deepEqual(readWorkspaces(project(t, { 'package.json': '{' })), {
    outcome: 'unknown',
    reason: 'manifest_unread',
  });
});

test('two declarations, or a declaration in another tool’s form, are unknown', (t) => {
  const both = project(t, {
    ...declaration('packages:\n  - apps/*\n'),
    'package.json': JSON.stringify({ workspaces: ['apps/*'] }),
  });
  assert.deepEqual(readWorkspaces(both), { outcome: 'unknown', reason: 'two_declarations' });
  for (const name of ['lerna.json', 'rush.json'])
    assert.deepEqual(
      readWorkspaces(project(t, { 'package.json': '{}', [name]: '{}' })),
      { outcome: 'unknown', reason: 'foreign_declaration' },
      name,
    );
});

test('a hidden, ignored or uncarried folder matched by * is unknown only where it holds a member', (t) => {
  const quiet = project(t, {
    ...declaration('packages:\n  - apps/*\n'),
    'apps/.cache/data.bin': '',
    'apps/node_modules/.modules.yaml': '',
  });
  assert.deepEqual(readWorkspaces(quiet).outcome, 'found');
  for (const folder of ['apps/.hidden', 'apps/node_modules', 'apps/bower_components', 'apps/a b'])
    assert.deepEqual(
      readWorkspaces(
        project(t, { ...declaration('packages:\n  - apps/*\n'), [`${folder}/package.json`]: '{}' }),
      ),
      { outcome: 'unknown', reason: 'folder_unread' },
      folder,
    );
  // A literal segment matches only its exact name; one that differs only in case is unknown.
  assert.deepEqual(readWorkspaces(project(t, declaration('packages:\n  - apps/site\n'))), {
    outcome: 'found',
    source: 'pnpm-workspace.yaml',
    members: [],
  });
  assert.deepEqual(readWorkspaces(project(t, declaration('packages:\n  - Apps/web\n'))), {
    outcome: 'unknown',
    reason: 'folder_unread',
  });
});

test('a member manifest that is no regular file, or a linked folder, is unknown', (t) => {
  const manifestFolder = project(t, {
    ...declaration('packages:\n  - apps/*\n'),
    'apps/odd/package.json/inner': '',
  });
  assert.deepEqual(readWorkspaces(manifestFolder), {
    outcome: 'unknown',
    reason: 'folder_unread',
  });
  const outside = project(t, { 'package.json': '{}' });
  const root = project(t, declaration('packages:\n  - apps/*\n'));
  try {
    symlinkSync(outside, join(root, 'apps', 'linked'), 'junction');
  } catch {
    t.skip('no links on this host');
    return;
  }
  assert.deepEqual(readWorkspaces(root), { outcome: 'unknown', reason: 'folder_unread' });
});

test('declarations are read in every manifest or not at all', (t) => {
  const declared = JSON.stringify({ devDependencies: { toy: '1.0.0' } });
  const root = project(t, {
    ...declaration('packages:\n  - apps/*\n'),
    'apps/web/package.json': declared,
    'apps/api/package.json': JSON.stringify({ dependencies: { toy: 'workspace:*' } }),
  });
  assert.deepEqual(readDeclarations(root, 'toy'), {
    outcome: 'read',
    atRoot: false,
    members: ['apps/api', 'apps/web'],
    declaring: ['apps/api', 'apps/web'],
  });
  assert.deepEqual(readDeclarations(project(t, { 'package.json': declared }), 'toy'), {
    outcome: 'read',
    atRoot: true,
    members: [],
    declaring: [],
  });
  for (const [files, reason] of [
    [{ 'package.json': '{' }, 'manifest_unread'],
    [
      { ...declaration('packages:\n  - apps/*\n'), 'apps/web/package.json': '[]' },
      'manifest_unread',
    ],
    [
      {
        ...declaration('packages:\n  - apps/*\n'),
        'apps/web/package.json': JSON.stringify({ optionalDependencies: { toy: '1.0.0' } }),
      },
      'manifest_unread',
    ],
    [{ 'package.json': JSON.stringify({ peerDependencies: [] }) }, 'manifest_unread'],
    [declaration('packages: [apps/*]\n'), 'workspace_unread'],
  ] as const)
    assert.deepEqual(readDeclarations(project(t, files), 'toy'), { outcome: 'unknown', reason });
});

test('a plain package item YAML reads as no string is unknown; quoted it is a folder name', (t) => {
  for (const item of [
    'null',
    'Null',
    '~',
    'true',
    'FALSE',
    'yes',
    'off',
    '123',
    '1st/*',
    '-1',
    '.5',
    '.inf',
    '-.Inf',
    '.NaN',
  ])
    assert.deepEqual(
      readWorkspaces(project(t, declaration(`packages:\n  - ${item}\n`))),
      { outcome: 'unknown', reason: 'declaration_unread' },
      item,
    );
  const root = project(t, {
    ...declaration('packages:\n  - \'123\'\n  - "null"\n'),
    '123/package.json': '{}',
    'null/package.json': '{}',
  });
  assert.deepEqual(readWorkspaces(root), {
    outcome: 'found',
    source: 'pnpm-workspace.yaml',
    members: ['123', 'null'],
  });
});
