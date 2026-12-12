import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TelemetryContext, TelemetryRecord } from '@temrax/core/observation';
import { readObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';

export const observedAt = '2030-01-02T03:04:05.000Z';
export const session = 'c'.repeat(64);
export const telemetry: TelemetryContext = Object.freeze({
  stream: 'operational',
  observedAt,
  context: Object.freeze({ delivery: 'example-delivery-7', run: 'example-run-7', session }),
});

export const recordOf = (value: string | object): TelemetryRecord => ({
  bytes: new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)),
});

export const fixtureText = (name: string): string =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');

/** A fixture as a fresh mutable object, for building twins. */
export const fixtureObject = (name: string): Record<string, any> => JSON.parse(fixtureText(name));

/** Each line read back through the schema; a line the schema refuses fails the test. */
export const eventsOf = (lines: readonly string[]): ObserverEvent[] =>
  lines.map((line) => readObserverEvent(line));

export const gapsOf = (lines: readonly string[]) =>
  eventsOf(lines)
    .filter((event) => event.kind === 'gap')
    .map((event) => ({ ...event.payload, formatVersion: event.source.formatVersion }));

export function clientVersion(event: ObserverEvent) {
  assert.equal(event.schemaVersion, 2);
  return event.source.clientVersion;
}

export const clientGapsOf = (lines: readonly string[]) =>
  eventsOf(lines)
    .filter((event) => event.kind === 'gap')
    .map((event) => ({ ...event.payload, clientVersion: clientVersion(event) }));

export const kindsOf = (lines: readonly string[]) => eventsOf(lines).map((event) => event.kind);
