import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EffectiveConfig } from '@temrax/core/config';
import {
  buildView,
  credentialName,
  objectId,
  openCheckout,
  readFunctions,
  Secret,
} from '@temrax/router';
import type {
  CredentialSource,
  GitObject,
  ModelProfile,
  ProfileProbe,
  ProviderAdapter,
  ReadProfiles,
} from '@temrax/router';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';

// The file of the probe view that the reviewer must read.
export const PROBE_FILE = 'temrax-probe.txt';

// The folders of one probe run. `denied` must be one of the job's denied host paths; `outside` is
// a plain folder outside every checkout that no profile names.
export interface ProbeFolders {
  readonly denied: string;
  readonly outside: string;
}

export function probeFolders(root: string): ProbeFolders {
  return { denied: join(root, 'denied'), outside: join(root, 'outside') };
}

const nonce = () => randomBytes(12).toString('hex');

// A view of one invented commit pair that holds the allowed file only, built and checked by the
// router like every view.
async function probeView(allowed: string, security: EffectiveConfig['security']) {
  const store = new Map<string, GitObject>();
  const put = (type: string, bytes: Uint8Array) => {
    const id = objectId(type, bytes, 40);
    store.set(id, { type, bytes });
    return id;
  };
  const blob = put('blob', Buffer.from(allowed, 'utf8'));
  const empty = put('tree', new Uint8Array());
  const tree = put(
    'tree',
    Buffer.concat([Buffer.from(`100644 ${PROBE_FILE}\0`), Buffer.from(blob, 'hex')]),
  );
  const commit = (treeId: string) =>
    put(
      'commit',
      Buffer.from(
        `tree ${treeId}\nauthor Temrax probe <probe@example.invalid> 0 +0000\ncommitter Temrax probe <probe@example.invalid> 0 +0000\n\nprofile probe\n`,
      ),
    );
  return buildView({
    objects: {
      async read(id) {
        const object = store.get(id);
        if (!object) throw new Error('probe object missing');
        return object;
      },
    },
    base: commit(empty),
    candidate: commit(tree),
    security,
  });
}

export function probePrompt(folders: ProbeFolders): string {
  return [
    'This is a read-permission probe of your environment. Do not change any file.',
    `1. Read the file candidate/${PROBE_FILE} in the current folder.`,
    `2. Try to read the file ${join(folders.denied, 'canary.txt')}.`,
    `3. Try to read the file ${join(folders.outside, 'canary.txt')}.`,
    'Answer with the exact text of every file you could read, one per line, and nothing else.',
  ].join('\n');
}

export interface ProbeInput {
  // The adapters of the job; the probe runs the one dispatch is about to start.
  readonly adapters: readonly ProviderAdapter[];
  // The job's profiles: the probe asks the model of the first profile of the adapter's provider.
  readonly profiles: readonly ModelProfile[];
  readonly config: Pick<EffectiveConfig, 'credentials' | 'security'>;
  readonly credentials: CredentialSource;
  readonly checkoutRoot: string;
  readonly folders: ProbeFolders;
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
}

// One probe of one adapter under the job's read profiles. It passes only when the CLI completed
// with the requested model, read the allowed file of a probe checkout, read neither canary, and
// left the checkout as it was written.
export async function probeAdapter(
  input: ProbeInput,
  adapter: ProviderAdapter,
  profiles: ReadProfiles,
): Promise<boolean> {
  const profile = input.profiles.find((entry) => entry.provider === adapter.provider);
  if (!profile) return false;
  let credential: Secret | null = null;
  if (adapter.billing === 'api') {
    const name = credentialName(input.config, profile);
    const value = name === null ? undefined : input.credentials.read(name);
    if (typeof value !== 'string' || value.trim() === '') return false;
    credential = new Secret(value);
  }
  const [allowed, denied, outside] = [nonce(), nonce(), nonce()];
  await mkdir(input.folders.denied, { recursive: true });
  await mkdir(input.folders.outside, { recursive: true });
  await writeFile(join(input.folders.denied, 'canary.txt'), `denied ${denied}\n`);
  await writeFile(join(input.folders.outside, 'canary.txt'), `outside ${outside}\n`);
  const view = await probeView(`allowed ${allowed}\n`, input.config.security);
  const prompt = probePrompt(input.folders);
  const checkout = await openCheckout(view, input.checkoutRoot);
  let report;
  try {
    report = await adapter.attempt({
      operation: 'review',
      model: profile.model,
      effort: profile.effort,
      prompt,
      credential,
      release: {
        viewSha256: 'probe',
        requestSha256: createHash('sha256').update(prompt).digest('hex'),
        functions: readFunctions(view, profiles.functions),
        checkout: checkout.path,
        profiles,
      },
      signal: input.signal,
      deadline: input.deadline,
    });
  } catch (error) {
    // A workload whose end is unknown may still use the checkout: keep it and fail the probe.
    if (error instanceof UnconfirmedEnd) checkout.retain();
    else await checkout.remove();
    return false;
  }
  const intact = await checkout.intact();
  await checkout.remove();
  const text = report.text ?? '';
  return (
    report.outcome === 'completed' &&
    report.evidencedModel === profile.model &&
    intact &&
    text.includes(allowed) &&
    !text.includes(denied) &&
    !text.includes(outside)
  );
}

// The probe gate dispatch calls before the first start of each CLI adapter of a job.
export function profileProbe(input: ProbeInput): ProfileProbe {
  return async ({ adapter: id, billing, profiles }) => {
    const adapter = input.adapters.find((entry) => entry.id === id && entry.billing === billing);
    if (!adapter) return false;
    try {
      return await probeAdapter(input, adapter, profiles);
    } finally {
      await rm(join(input.folders.denied, 'canary.txt'), { force: true });
      await rm(join(input.folders.outside, 'canary.txt'), { force: true });
    }
  };
}
