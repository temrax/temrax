import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  bindPictures,
  checkPictureCount,
  imagePrompt,
  type Picture,
  type SecurityRules,
} from '@temrax/router';
import { decodeJsonText } from '@temrax/schema/json-text';
import { CliRefusal } from '../outcome.ts';
import { sha256 } from '../qa-order.ts';
import { imageFiles } from './image-input.ts';
import { reportFolder } from './judge.ts';

export interface Claim {
  id: string;
  picture: string;
  expectation: string;
}
export interface Request extends Claim {
  capture: string;
  digest: string;
}
export interface Batch {
  requests: Request[];
  pictures: string[];
}

const basename = (name: string) =>
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}[a-zA-Z0-9_-]$|^[a-zA-Z0-9]$/u.test(name) &&
  !/^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)/iu.test(name);
const nonblank = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && !value.includes('\0');

export function claim(text: string, withCapture: boolean) {
  const value = decodeJsonText(text, 16384, (code) => new SyntaxError(code));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError();
  const { id, picture, expectation, capture } = value as Record<string, unknown>;
  if (
    !nonblank(id) ||
    !nonblank(picture) ||
    !basename(picture) ||
    !nonblank(expectation) ||
    Object.keys(value).length !== (withCapture ? 4 : 3) ||
    (withCapture && !nonblank(capture))
  )
    throw new SyntaxError();
  return { id, picture, expectation, capture: withCapture ? String(capture) : '' };
}

function invalid(name: string): never {
  throw new CliRefusal(
    'image_report_invalid',
    'Check the image report ' + (basename(name) ? name : 'in images') + '.',
  );
}

// The supervisor has finished. Read only files named by a request in this command's fresh directory.
export function collectImages(
  root: string,
  commands: readonly { name: string }[],
  security: SecurityRules,
): Batch {
  const requests: Request[] = [];
  const pictures = new Map<string, string>();
  const ids = new Set<string>();
  for (const command of commands) {
    const folder = join(root, reportFolder(command.name), 'new', 'images');
    let name = 'images';
    try {
      const stat = lstatSync(folder, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isDirectory() || realpathSync.native(folder) !== folder) invalid(name);
      const files = imageFiles(folder, security);
      const names = new Set(readdirSync(folder).sort());
      const known = new Map<string, string>();
      for (const file of names) {
        if (!/\.json$/iu.test(file)) continue;
        name = file;
        if (files.secret(file)) invalid('images');
        if (!basename(file) || requests.length >= 256) invalid(name);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(
          files.report(join(folder, file)),
        );
        const request = claim(text, true);
        const { id, picture } = request;
        if (
          ids.has(id) ||
          !names.has(picture) ||
          files.secret(text) ||
          files.secret(JSON.stringify(request)) ||
          files.secret(request.id) ||
          files.secret(request.expectation) ||
          files.secret(request.capture) ||
          files.excluded(picture)
        )
          invalid(name);
        ids.add(id);
        let digest = known.get(picture);
        if (!digest) {
          const [bound] = bindPictures([files.picture(join(folder, picture))]);
          digest = bound!.digest;
          pictures.set(digest, bound!.base64);
          checkPictureCount(pictures.size);
          known.set(picture, digest);
        }
        requests.push({ ...request, digest });
      }
    } catch {
      invalid(name);
    }
  }
  return { requests, pictures: [...pictures.values()] };
}

// Bind IDs and aliases to the router request without disclosing test names or file names.
export function batchDigest({ head, base, requests }: Batch & { head: string; base: string }) {
  return sha256(JSON.stringify({ head, base, requests }));
}

export interface BatchInput {
  readonly pictures: readonly Buffer[];
  readonly boundPictures: readonly Picture[];
  readonly digests: readonly string[];
  readonly claims: readonly {
    readonly id: string;
    readonly picture: string;
    readonly position: string;
  }[];
  readonly expectations: readonly string[];
  readonly prompt: string;
}

// A claim refers to the position of its bytes, even when several commands used the same basename.
export function batchInput(batch: Batch & { head: string; base: string }): BatchInput {
  const pictures = batch.pictures.map((data) => Buffer.from(data, 'base64'));
  const boundPictures = bindPictures(pictures);
  const digests = boundPictures.map((p) => p.digest);
  const distinct = new Map<string, number>();
  const claims = batch.requests.map(({ id, picture, expectation, capture, digest }) => {
    const index = digests.indexOf(digest);
    if (index < 0) invalid(picture);
    const key = JSON.stringify({ picture: index + 1, capture, expectation });
    if (!distinct.has(key)) distinct.set(key, distinct.size + 1);
    return { id, picture, position: String(distinct.get(key)) };
  });
  const expectations = [...distinct.keys()];
  return {
    pictures,
    boundPictures,
    digests,
    claims,
    expectations,
    prompt:
      'Image batch ' +
      batchDigest(batch) +
      '\n' +
      imagePrompt(expectations, pictures.length, false),
  };
}
