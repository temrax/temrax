import { noPreset } from './types.ts';

export const title = 'Java or Kotlin';
export const markers = [
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
];
export const commands = noPreset(
  'mvn --batch-mode verify',
  '**/target/surefire-reports/TEST-*.xml',
);
