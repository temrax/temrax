import { noPreset } from './types.ts';

export const title = 'PHP';
export const markers = ['composer.json'];
export const commands = noPreset(
  'php vendor/bin/phpunit --log-junit {reports}/phpunit.xml',
  '{reports}/phpunit.xml',
);
