// Configuration version 6: version 5 plus the project's data release (`security.providerData`,
// REQ-SEC-003). The reader takes a well-formed release and refuses every malformed one; the same
// layer as version 5 is refused (the field is unknown there). No product code checks one
// configuration version where it means "this version or later".
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigRefusal, fromVersion5, fromVersion6, parseConfig } from '../src/config.ts';

const release = {
  provider: 'openai',
  operations: ['review', 'role'],
  sides: ['base', 'candidate'],
  attachments: false,
  exclude: ['private/**'],
};
const layer = (fields: Record<string, unknown> = {}, version = 6) =>
  JSON.stringify({ schemaVersion: version, security: { providerData: [release] }, ...fields });

const refused = (text: string, code: string) =>
  assert.throws(
    () => parseConfig(text),
    (error) => error instanceof ConfigRefusal && error.code === code,
    text,
  );

test('a version-6 layer with a release reads; the same layer as version 5 is refused', () => {
  const read = parseConfig(layer());
  assert.equal(read.schemaVersion, 6);
  assert.ok(fromVersion6(read));
  assert.deepEqual(fromVersion6(read) ? read.security?.providerData : null, [release]);
  refused(layer({}, 5), 'invalid_document');
  // A version-6 layer without a release, and with an empty one, read too: the router decides what
  // they allow (nothing).
  assert.equal(parseConfig(JSON.stringify({ schemaVersion: 6 })).schemaVersion, 6);
  const empty = parseConfig(JSON.stringify({ schemaVersion: 6, security: { providerData: [] } }));
  assert.deepEqual(fromVersion6(empty) ? empty.security?.providerData : null, []);
  refused(JSON.stringify({ schemaVersion: 11 }), 'unsupported_version');
});

test('every malformed release entry refuses the layer; the well-formed entry is its twin', () => {
  const entry = (fields: Record<string, unknown>) =>
    JSON.stringify({ schemaVersion: 6, security: { providerData: [{ ...release, ...fields }] } });
  for (const [name, fields] of [
    ['an unknown field', { endpoint: 'https://example.invalid' }],
    ['no operation', { operations: [] }],
    ['an unknown operation', { operations: ['deploy'] }],
    ['an operation twice', { operations: ['review', 'review'] }],
    ['no side', { sides: [] }],
    ['an unknown side', { sides: ['head'] }],
    ['a side twice', { sides: ['base', 'base'] }],
    ['attachments not a boolean', { attachments: 'no' }],
    ['a provider id of another form', { provider: 'Open AI' }],
    ['an exclusion of 257 characters', { exclude: ['x'.repeat(257)] }],
  ] as const)
    refused(entry(fields), 'invalid_document');
  for (const field of ['provider', 'operations', 'sides', 'attachments'])
    refused(
      JSON.stringify({
        schemaVersion: 6,
        security: {
          providerData: [
            Object.fromEntries(Object.entries(release).filter(([key]) => key !== field)),
          ],
        },
      }),
      'invalid_document',
    );
  // One entry per provider.
  refused(
    JSON.stringify({ schemaVersion: 6, security: { providerData: [release, release] } }),
    'invalid_document',
  );
  // A value the configured secret patterns name is refused, inside the release as anywhere.
  refused(
    JSON.stringify({
      schemaVersion: 6,
      security: {
        secretPatterns: ['^toy-secret-'],
        providerData: [{ ...release, exclude: ['toy-secret-value'] }],
      },
    }),
    'secret_value',
  );
  // Twin: the entry without `exclude`, which is optional.
  const { exclude: _exclude, ...withoutExclude } = release;
  assert.equal(
    parseConfig(JSON.stringify({ schemaVersion: 6, security: { providerData: [withoutExclude] } }))
      .schemaVersion,
    6,
  );
});

test('the version guards: version 6 has the sections of version 5; version 4 has not', () => {
  const six = parseConfig(JSON.stringify({ schemaVersion: 6 }));
  const five = parseConfig(JSON.stringify({ schemaVersion: 5 }));
  const four = parseConfig(JSON.stringify({ schemaVersion: 4 }));
  assert.deepEqual(
    [fromVersion5(six), fromVersion5(five), fromVersion5(four)],
    [true, true, false],
  );
  assert.deepEqual([fromVersion6(six), fromVersion6(five)], [true, false]);
});

// Every source file of the shipped packages.
function sources(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

test('no product code checks a single configuration version from 3 on; a check is "this version or later"', () => {
  const packages = new URL('../../', import.meta.url);
  const found: string[] = [];
  for (const name of readdirSync(packages)) {
    const src = join(packages.pathname.replace(/^\/([A-Za-z]:)/u, '$1'), name, 'src');
    let files: string[] = [];
    try {
      files = sources(src);
    } catch {
      continue;
    }
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (
          /\b(?:config|layer|project|effective|merged)\??\.schemaVersion\s*[!=]==\s*[3-9]\b/u.test(
            line,
          )
        )
          found.push(`${file}:${index + 1}`);
      });
    }
  }
  assert.deepEqual(found, []);
});
