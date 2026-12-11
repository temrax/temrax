// Hand-written decisions from docs/design/config-v7-work.md. All limits, defaults and
// outcomes come from the note. No schema, implementation constants or fixture builders.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { measurementLineEnabled } from '@temrax/core/observation';

const assignment = { role: 'build', profiles: ['primary'] };
const project = (work: unknown, schemaVersion = 7) =>
  JSON.stringify({
    schemaVersion,
    router: { assignments: [assignment] },
    models: [{ id: 'primary', provider: 'a', family: 'b', model: 'c', effort: 'high' }],
    work,
  });

const rows = [
  ['no section', undefined, 'accept'],
  ['empty section', {}, 'accept'],
  ['no roles', { roles: [] }, 'accept'],
  ['assigned role', { roles: ['build'] }, 'accept'],
  ['profile instead of role', { roles: ['primary'] }, 'invalid_reference'],
  ['one unassigned', { roles: ['build', 'test'] }, 'invalid_reference'],
  ['duplicate', { roles: ['build', 'build'] }, 'invalid_document'],
  ['invalid identifier', { roles: ['Build'] }, 'invalid_document'],
  ['scalar', { roles: 'build' }, 'invalid_document'],
  ['unknown key', { roles: ['build'], enabled: true }, 'invalid_document'],
  ['null section', null, 'invalid_document'],
  ['minimum', { timeoutMs: 1, maxConcurrentTurns: 1 }, 'accept'],
  ['maximum', { timeoutMs: 2147483647, maxConcurrentTurns: 256 }, 'accept'],
  ['zero time', { timeoutMs: 0 }, 'invalid_document'],
  ['time overflow', { timeoutMs: 2147483648 }, 'invalid_document'],
  ['fractional time', { timeoutMs: 1.5 }, 'invalid_document'],
  ['time as text', { timeoutMs: '1' }, 'invalid_document'],
  ['zero turns', { maxConcurrentTurns: 0 }, 'invalid_document'],
  ['too many turns', { maxConcurrentTurns: 257 }, 'invalid_document'],
  ['fractional turns', { maxConcurrentTurns: 1.1 }, 'invalid_document'],
] as const;

for (const [name, work, expected] of rows) {
  test(`work settings oracle: ${name}`, () => {
    const read = () => resolveConfig({ project: project(work) });
    if (expected === 'accept') {
      const config = read();
      assert.ok('work' in config);
      assert.deepEqual(config.work, {
        roles: [],
        timeoutMs: 3600000,
        maxConcurrentTurns: 1,
        ...work,
      });
    } else {
      assert.throws(
        read,
        (error) =>
          error instanceof ConfigRefusal && error.code === expected && error.layer === 'project',
      );
    }
  });
}

// Version, project switch, host switch, permission to post, permission for a local request.
for (const [schemaVersion, measurementLine, legacy, post, local] of [
  [6, undefined, undefined, false, true],
  [6, undefined, 'ON', false, true],
  [6, undefined, 'on', true, true],
  [7, undefined, 'on', false, false],
  [7, false, 'on', false, false],
  [7, true, 'off', true, true],
  [7, true, 'on', true, true],
] as const) {
  test(`measurement oracle: v${schemaVersion}, project ${measurementLine}, legacy ${legacy}`, () => {
    const config = resolveConfig({
      project: JSON.stringify({
        schemaVersion,
        observation: { namespace: 'team-a', measurementLine },
      }),
    });
    const environment = {
      TEMRAX_OBS_OBSERVATION_MEASUREMENT_LINE: 'on',
      TEMRAX_OBS_TEAM_A_MEASUREMENT_LINE: legacy,
    };
    assert.equal(measurementLineEnabled(config, { environment }), post);
    assert.equal(measurementLineEnabled(config, 'local'), local);
  });
}
