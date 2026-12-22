import { noPreset } from './types.ts';

export const title = 'Ruby';
export const markers = ['Gemfile'];
export const commands = noPreset(
  'bundle exec rspec --format RspecJunitFormatter --out {reports}/rspec.xml',
  '{reports}/rspec.xml',
);
