import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { run } from '../../src/cli.ts';
import type { Host } from '../../src/host.ts';
import { placesOf } from '../../src/places.ts';
import { parseQualification, writeQualification } from '../../src/qualification.ts';
import { codexStub } from './codex-stub.ts';
import { gitPath, makeWorld, RELEASE, type World } from './world.ts';

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
const DAY = 86_400_000;

export const config = (
  router: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) => ({
  schemaVersion: 6,
  router: {
    route: 'subscription-only',
    assignments: [{ role: 'reviewer', profiles: ['codex-review'] }],
    maxBudgetUsd: 2,
    timeoutMs: 120000,
    ...router,
  },
  models: [
    {
      id: 'codex-review',
      provider: 'openai',
      family: 'gpt',
      model: 'example-gpt-large',
      effort: 'xhigh',
    },
  ],
  credentials: { names: [] },
  security: { providerData: RELEASE },
  ...top,
});

export function setup(
  t: TestContext,
  router: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  const world = makeWorld(t, { config: config(router, top) });
  const stub = codexStub(join(world.root, 'codex'), { answer: 'VERDICT: APPROVE' });
  const codexHome = join(world.root, 'codex-home');
  let job = 0;
  const invoke = async (extra: string[], host: Host) => {
    job += 1;
    const record = join(world.root, `probe-${job}.json`);
    const exit = await run(
      [
        'route',
        '--repository',
        world.repository,
        '--base',
        world.base,
        '--candidate',
        world.candidate,
        '--role',
        'reviewer',
        '--prompt-file',
        world.file(`prompt-${job}.txt`, PROMPT),
        '--result',
        join(world.root, `result-${job}.json`),
        '--probe-record',
        record,
        '--git',
        gitPath(),
        '--codex',
        stub.executable,
        '--codex-home',
        codexHome,
        ...extra,
      ],
      host,
    );
    return { exit, record };
  };
  const route = async (extra: string[] = [], host: Host = world.host) => {
    const { exit, record } = await invoke(extra, host);
    return {
      exit,
      record: parseRouterJobRecord(readFileSync(record, 'utf8')),
    };
  };
  return {
    world,
    stub,
    codexHome,
    route,
    invokeRefusal: async (extra: string[]) => (await invoke(extra, world.host)).exit,
  };
}

export const qualificationsOf = (world: World) => placesOf(world.home).qualifications;
export const stored = (world: World) =>
  readdirSync(qualificationsOf(world)).filter((name) => name.endsWith('.json'));

// The one remembered record of the world, rewritten as if it had been written `daysAgo` days ago.
export async function age(world: World, daysAgo: number): Promise<string> {
  const [name] = stored(world);
  const record = parseQualification(readFileSync(join(qualificationsOf(world), name!), 'utf8'))!;
  return writeQualification(qualificationsOf(world), record.parts, Date.now() - daysAgo * DAY);
}

// The job's probe folder `b`: a folder named `b` in a folder `probe-…` below the checkouts.
export const probeFolder = (world: World, path: string) =>
  basename(path) === 'b' &&
  basename(dirname(path)).startsWith('probe-') &&
  dirname(dirname(path)) === placesOf(world.home).checkouts;

// The cause of the job's result file.
export const causeOf = (world: World, job: number) =>
  (JSON.parse(readFileSync(join(world.root, `result-${job}.json`), 'utf8')) as { cause?: string })
    .cause;
