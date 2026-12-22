import { noPreset } from './types.ts';

export const title = 'Go';
export const markers = ['go.mod', 'go.work'];
export const commands = noPreset(
  'gotestsum --junitfile {reports}/go.xml -- -count=1 ./...',
  '{reports}/go.xml',
);
