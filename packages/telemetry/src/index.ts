// Versioned telemetry adapters (REQ-OBS-005, REQ-CORE-011). They depend on `schema` and `core`
// only; the entry layer reads the records and hands their bytes over.
export { readTelemetryRecord } from './read.ts';
export { TelemetryRecordRefusal } from './record.ts';
export { routerResultSource } from './router-result.ts';
export { verifyResultSource } from './verify-result.ts';
