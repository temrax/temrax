import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import { artifactFolder, renderWorkflow, type WorkflowVariables } from '@temrax/ci-github-actions';

const variables: WorkflowVariables = {
  runner: 'ubuntu-24.04',
  shards: 4,
  node: '24.12.0',
  services: [{ name: 'postgres', image: 'postgres:17', ports: ['5432:5432'] }],
};
const invalid = (error: unknown) => error instanceof CiRefusal && error.code === 'invalid_request';

test('template: runner, shards, Node and services become the workflow', () => {
  const text = renderWorkflow(variables);
  for (const line of [
    'run-name: temrax verify ${{ inputs.nonce }}',
    '    runs-on: ubuntu-24.04',
    '      max-parallel: 4',
    '        shard: ${{ fromJSON(inputs.shards) }}',
    '      postgres:',
    "        image: 'postgres:17'",
    "        ports: ['5432:5432']",
    "          node-version: '24.12.0'",
    '          name: temrax-${{ inputs.nonce }}-${{ matrix.shard }}',
    `          path: ${artifactFolder}`,
    '  cancel-in-progress: false',
    '          persist-credentials: false',
  ])
    assert.ok(text.split('\n').includes(line), line);
  assert.ok(!renderWorkflow({ ...variables, services: [] }).includes('services:'));
});

test('template: inputs never reach a run text, and every action is pinned by commit', () => {
  const lines = renderWorkflow(variables).split('\n');
  const runs = lines.filter((line) => /^\s*- run: /.test(line));
  assert.equal(runs.length, 2);
  for (const line of runs) assert.ok(!line.includes('${{'), line);
  const uses = lines.filter((line) => /uses: /.test(line));
  assert.equal(uses.length, 3);
  for (const line of uses) assert.match(line, /uses: actions\/[a-z-]+@[0-9a-f]{40} # v[0-9.]+$/);
  assert.ok(lines.includes('      TEMRAX_CI_REQUEST: ${{ inputs.request }}'));
  assert.ok(lines.includes('permissions:') && lines.includes('  contents: read'));
});

test('template: a variable outside its fixed form refuses; none can add a key or a step', () => {
  const changes: Partial<WorkflowVariables>[] = [
    { runner: 'ubuntu-latest\n    permissions: write-all' },
    { runner: 'ubuntu latest' },
    { runner: '${{ inputs.request }}' },
    { runner: '' },
    { shards: 0 },
    { shards: 33 },
    { shards: 1.5 },
    { node: 'lts/*' },
    { node: "24'\n      - run: curl x" },
    { services: [{ name: 'Postgres', image: 'postgres:17' }] },
    { services: [{ name: 'db', image: "postgres:17'\n" }] },
    { services: [{ name: 'db', image: 'postgres:17 #' }] },
    { services: [{ name: 'db', image: 'postgres', ports: ['5432'] }] },
    { services: [{ name: 'db', image: 'postgres', ports: ['0:5432'] }] },
    {
      services: [
        { name: 'db', image: 'postgres' },
        { name: 'db', image: 'redis' },
      ],
    },
    { services: Array.from({ length: 9 }, (_, index) => ({ name: `s${index}`, image: 'redis' })) },
  ];
  for (const change of changes)
    assert.throws(
      () => renderWorkflow({ ...variables, ...change }),
      invalid,
      JSON.stringify(change),
    );
  // Twins inside the forms render.
  assert.ok(renderWorkflow({ ...variables, shards: 1 }).includes('      max-parallel: 1'));
  renderWorkflow({ ...variables, runner: 'self-hosted', shards: 32, node: '24' });
  renderWorkflow({
    ...variables,
    services: [{ name: 'db', image: `ghcr.io/toy/db:1.2@sha256:${'a'.repeat(64)}` }],
  });
});
