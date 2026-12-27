import { crc32 } from 'node:zlib';
import { run } from '../../src/cli.ts';
import { command, configuration, TOOL, PASSED, type commandWorld } from './test-command.ts';
import { apiHost, reviewOnly } from './review.ts';
import { gitPath } from './world.ts';
import { jpeg, webp, writing, yes } from '../../../router/test/support/pictures.ts';

export function pngWithPadding(bytes: number) {
  const chunk = Buffer.alloc(bytes);
  chunk.writeUInt32BE(bytes - 12);
  chunk.write('teSt', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), bytes - 4);
  return Buffer.concat([writing.subarray(0, -12), chunk, writing.subarray(-12)]);
}

export const hero = {
  id: 'hero',
  picture: 'hero.png',
  expectation: 'The full heading is visible',
  capture: 'Light, 390 by 800',
};
export const requests = (custom: Partial<typeof hero> = {}, picture = writing) => ({
  'hero.json': JSON.stringify({ ...hero, ...custom }),
  [custom.picture ?? hero.picture]: picture.toString('base64'),
});

export const both = {
  ...requests(),
  'other.json': JSON.stringify({ ...hero, id: 'other', picture: 'other.jpg' }),
  'other.jpg': jpeg.toString('base64'),
  'unused.webp': webp.toString('base64'),
};

export function checker(world: ReturnType<typeof commandWorld>) {
  const calls: string[] = [];
  let reply = [yes, { ...yes, position: '2' }];
  const api = apiHost(world, () => JSON.stringify(reply));
  return {
    calls,
    set(rows: typeof reply) {
      reply = rows;
    },
    async check() {
      const exit = await run(
        [
          'image',
          'check',
          '--from-tests',
          '--git',
          gitPath(),
          '--repository',
          world.repository,
          '--base',
          world.base,
        ],
        {
          ...api,
          transport: async (url, init) => {
            if (url.endsWith('/responses')) calls.push(String(init.body));
            return api.transport(url, init);
          },
        },
      );
      const line = JSON.parse(world.lines.at(-1)!);
      return { exit, line };
    },
  };
}

export function tool(images: Record<string, string>, report = PASSED) {
  return {
    '.gitignore': '.temrax/\n',
    'plan.json': JSON.stringify({
      write: { '{reports}/out.xml': report },
      witness: '../starts',
      images,
    }),
    'tool.mjs':
      TOOL +
      `
import {join} from 'node:path';
import {readdirSync,lstatSync} from 'node:fs';
const folder=process.env.TEMRAX_IMAGE_REPORTS;
if(folder!==join(reports,'images') || !lstatSync(folder).isDirectory() ||
  readdirSync(folder).length || folder.startsWith(process.cwd())) throw Error('No fresh reports');
appendFileSync('../folders',folder+'\\n');
for(const [name,data] of Object.entries(plan.images))
  writeFileSync(join(folder,name),data,name.endsWith('.json')?'utf8':'base64');
`,
  };
}
export const plain = configuration([command({ reports: [{ files: '{reports}/out.xml' }] })]);
export function baseConfig(attachments = true, assigned = true, qa = false) {
  const config = reviewOnly('required');
  if (assigned) config.router.assignments.push({ role: 'image-checker', profiles: ['sol'] });
  if (qa) config.router.assignments.push({ role: 'qa', profiles: ['claude-review'] });
  return {
    ...config,
    ...plain,
    security: { providerData: config.security.providerData.map((r) => ({ ...r, attachments })) },
    ...(qa ? { qa: { required: [{ role: 'qa', paths: ['src/'] }] } } : {}),
  };
}
