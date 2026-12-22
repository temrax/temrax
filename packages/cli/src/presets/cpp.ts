import { noPreset } from './types.ts';

export const title = 'C or C++';
export const markers = ['CMakeLists.txt', 'meson.build'];
export const commands = noPreset(
  'ctest --test-dir build --output-junit {reports}/ctest.xml',
  '{reports}/ctest.xml',
);
