// The dispatched workflow, written from template variables (REQ-VCS-008: runners, shards and
// services). Each variable is checked against a fixed form before it is written, so no value can
// add a key, a step or an expression. Inputs reach the job only through `env`, never inside a
// `run` text, and every action is pinned by commit.
import { CiRefusal } from '@temrax/core/ci';

export interface ServiceContainer {
  /** Service name, also its host name inside the job. */
  readonly name: string;
  /** Image reference, for example `postgres:17` or one pinned by digest. */
  readonly image: string;
  /** Port mappings `host:container`. */
  readonly ports?: readonly string[];
}
export interface WorkflowVariables {
  /** Runner label of `runs-on`. */
  readonly runner: string;
  /** Most shard jobs that run at once, 1 to 32. */
  readonly shards: number;
  /** Node version for `setup-node`. */
  readonly node: string;
  readonly services?: readonly ServiceContainer[];
}

const runnerForm = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const nodeForm = /^[0-9]{1,2}(?:\.[0-9]{1,3}){0,2}$/u;
const serviceForm = /^[a-z][a-z0-9_-]{0,31}$/u;
const imageForm =
  /^[a-z0-9][a-z0-9._/-]{0,127}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})?(?:@sha256:[0-9a-f]{64})?$/u;
const portForm = /^[1-9][0-9]{0,4}:[1-9][0-9]{0,4}$/u;

// The pinned actions of this repository's own CI.
const checkout = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';
const setupNode = 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0';
const uploadArtifact = 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2';

/** The folder each shard job writes with `artifactEvidenceStore` and `writeShardResult`. */
export const artifactFolder = 'temrax-ci-artifact';

function invalidUnless(condition: boolean): void {
  if (!condition) throw new CiRefusal('invalid_request');
}

function checkVariables(variables: WorkflowVariables): readonly ServiceContainer[] {
  const { runner, shards, node, services = [] } = variables;
  invalidUnless(typeof runner === 'string' && runnerForm.test(runner));
  invalidUnless(Number.isSafeInteger(shards) && shards >= 1 && shards <= 32);
  invalidUnless(typeof node === 'string' && nodeForm.test(node));
  invalidUnless(Array.isArray(services) && services.length <= 8);
  for (const { name, image, ports = [] } of services) {
    invalidUnless(typeof name === 'string' && serviceForm.test(name));
    invalidUnless(typeof image === 'string' && imageForm.test(image));
    invalidUnless(Array.isArray(ports) && ports.length <= 8);
    invalidUnless(ports.every((port) => typeof port === 'string' && portForm.test(port)));
  }
  invalidUnless(new Set(services.map(({ name }) => name)).size === services.length);
  return services;
}

/** The workflow text for `.github/workflows/<workflow>` of the bound repository. */
export function renderWorkflow(variables: WorkflowVariables): string {
  const services = checkVariables(variables);
  const lines = [
    '# Written by Temrax from the template variables runner, shards, node and services.',
    'name: temrax-verify',
    'run-name: temrax verify ${{ inputs.nonce }}',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      request:',
    '        description: The ci-dispatch record',
    '        required: true',
    '        type: string',
    '      nonce:',
    '        required: true',
    '        type: string',
    '      shards:',
    '        required: true',
    '        type: string',
    'permissions:',
    '  contents: read',
    'concurrency:',
    '  group: temrax-verify-${{ github.sha }}',
    '  cancel-in-progress: false',
    'jobs:',
    '  shard:',
    `    runs-on: ${variables.runner}`,
    '    timeout-minutes: 60',
    '    strategy:',
    '      fail-fast: false',
    `      max-parallel: ${variables.shards}`,
    '      matrix:',
    '        shard: ${{ fromJSON(inputs.shards) }}',
  ];
  if (services.length > 0) {
    lines.push('    services:');
    for (const { name, image, ports = [] } of services) {
      lines.push(`      ${name}:`, `        image: '${image}'`);
      if (ports.length > 0)
        lines.push(`        ports: [${ports.map((port) => `'${port}'`).join(', ')}]`);
    }
  }
  lines.push(
    '    env:',
    '      TEMRAX_CI_REQUEST: ${{ inputs.request }}',
    '      TEMRAX_CI_SHARD: ${{ matrix.shard }}',
    '    steps:',
    `      - uses: ${checkout}`,
    '        with:',
    '          persist-credentials: false',
    `      - uses: ${setupNode}`,
    '        with:',
    `          node-version: '${variables.node}'`,
    '      - run: npm ci',
    `      - run: npx --no-install temrax verify --ci-shard --ci-out ${artifactFolder}`,
    '      - if: always()',
    `        uses: ${uploadArtifact}`,
    '        with:',
    '          name: temrax-${{ inputs.nonce }}-${{ matrix.shard }}',
    `          path: ${artifactFolder}`,
    '          if-no-files-found: ignore',
    '          include-hidden-files: false',
    '          retention-days: 7',
  );
  return lines.join('\n') + '\n';
}
