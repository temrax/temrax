// The installation lookup returns both the app slug and the installation ID. The account
// becomes available only after GitHub issues a token for that installation and repository.
import { createPrivateKey, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { AdapterRefusal, isAppSlug } from '@temrax/core/vcs';
import { isUtcTimestamp } from '@temrax/schema/json-text';
import {
  ACCOUNT_QUERY,
  ANSWER_LIMIT,
  decodeAnswer,
  PlatformUnavailable,
  readAccountAnswer,
} from './answers.ts';
import type { PlatformTarget } from './github.ts';

type Transport = (url: string, init: RequestInit) => Promise<Response>;

export interface GitHubAppOptions {
  readonly appId: number;
  readonly privateKeyPath: string;
  readonly transport?: Transport;
  readonly now?: () => Date;
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

async function readSigningKey(path: string) {
  const bytes = await readFile(path);
  try {
    return createPrivateKey(bytes);
  } finally {
    bytes.fill(0);
  }
}

async function appJwt({ appId, privateKeyPath, now }: GitHubAppOptions): Promise<string> {
  if (!Number.isSafeInteger(appId) || appId < 1 || !isAbsolute(privateKeyPath))
    throw new AdapterRefusal('invalid_input');
  try {
    const key = await readSigningKey(privateKeyPath);
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
    const seconds = Math.floor((now?.() ?? new Date()).getTime() / 1000);
    const claims = { iss: String(appId), iat: seconds - 60, exp: seconds + 540 };
    const message = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode(claims);
    return message + '.' + sign('RSA-SHA256', Buffer.from(message), key).toString('base64url');
  } catch {
    // Neither filesystem diagnostics nor the key's name belong in the caller's error.
    throw new AdapterRefusal('invalid_input');
  }
}

async function request(
  transport: Transport,
  path: string,
  authorization: string,
  status: number,
  body?: object,
) {
  try {
    const response = await transport('https://api.github.com' + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + authorization,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2026-03-10',
        'User-Agent': 'temrax-vcs-github',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status !== status || !response.body) throw new Error();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const bytes of response.body) {
      size += bytes.length;
      if (size > ANSWER_LIMIT) throw new Error();
      chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  } catch {
    // A transport error may quote the entire request.
    throw new PlatformUnavailable('the GitHub App request failed');
  }
}

// This response contains a credential by design. Keep it out of the record decoder and logs.
function installationToken(bytes: Uint8Array, now: Date): string {
  try {
    const answer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
      typeof answer.token === 'string' &&
      /^[A-Za-z0-9._-]+$/u.test(answer.token) &&
      isUtcTimestamp(answer.expires_at) &&
      Date.parse(answer.expires_at) > now.getTime()
    )
      return answer.token;
  } catch {
    // Invalid JSON diagnostics may contain the token.
  }
  throw new AdapterRefusal('invalid_record');
}

export async function openInstallation({ owner, name }: PlatformTarget, options: GitHubAppOptions) {
  const transport = options.transport ?? fetch;
  const jwt = await appJwt(options);
  const installation = decodeAnswer(
    await request(transport, `/repos/${owner}/${name}/installation`, jwt, 200),
  );
  if (
    !installation ||
    installation.app_id !== options.appId ||
    installation.suspended_at !== null ||
    typeof installation.id !== 'number' ||
    !Number.isSafeInteger(installation.id) ||
    installation.id < 1 ||
    !isAppSlug(installation.app_slug)
  )
    throw new AdapterRefusal('invalid_record');
  const slug = installation.app_slug;
  const issued = await request(
    transport,
    `/app/installations/${installation.id}/access_tokens`,
    jwt,
    201,
    {
      repositories: [name],
    },
  );
  const token = installationToken(issued, options.now?.() ?? new Date());
  async function graphql(query: string, variables: Readonly<Record<string, string | number>>) {
    const bytes = await request(transport, '/graphql', token, 200, { query, variables });
    return { exit: 0, document: decodeAnswer(bytes) };
  }
  async function currentAccount() {
    const { document } = await graphql(ACCOUNT_QUERY, {});
    if (!document) throw new AdapterRefusal('invalid_record');
    return readAccountAnswer(document, slug);
  }

  // Refuse before the first pull read or job. Later writes and reports recheck the actor.
  await currentAccount();
  return { currentAccount, graphql };
}
