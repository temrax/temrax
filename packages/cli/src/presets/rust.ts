import { noPreset } from './types.ts';

export const title = 'Rust';
export const markers = ['Cargo.toml'];
export const commands = noPreset('cargo nextest run --profile ci', 'target/nextest/ci/junit.xml');
