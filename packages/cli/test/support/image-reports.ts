import { command, configuration, TOOL, PASSED } from './test-command.ts';
import { reviewOnly } from './review.ts';
import { writing } from '../../../router/test/support/pictures.ts';
import { crc32 } from 'node:zlib';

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
