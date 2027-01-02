// Check the next required workflow without executing the candidate. A malformed workflow,
// an unreadable launcher or a pin outside protected main could strand every later delivery.
import { launcherGraph, type LauncherReason, type ModuleReader } from './imports.ts';
import { exactJsonOf, isRecord, supportedVersion } from './json.ts';
import { checkWorkflow, REQUIRED_PATH, type WorkflowReason } from './workflow.ts';

export const PIN_PATH = 'temrax.pin.json';
export const CONFIG_PATH = 'temrax.config.json';
export const STAGE_COMPONENT = 'queue-gate';
const COMMIT = /^[0-9a-f]{40}$/u;

export type WouldRunReason =
  | 'required_file_missing'
  | WorkflowReason
  | LauncherReason
  | 'pin_unreadable'
  | 'pin_not_on_main'
  | 'config_unreadable'
  | 'config_stage_unreadable';

/** What the check reads; tests replace every part. */
export interface WouldRunSources {
  /**
   * The bytes of a regular file (mode 100644) at a commit, or null when the commit has no such
   * file or holds something else at the path (a link, an executable, a folder).
   */
  blob(commit: string, path: string): Uint8Array | null;
  /** The module reader of the launcher files. */
  readModule: ModuleReader;
  onMain(commit: string): boolean;
}

export interface WouldRunInput {
  /** X: the commit under test. */
  readonly subject: string;
}

/** Version 1 supplies the old command's wire label during the switch. Only the commit selects code. */
export function pinOf(value: unknown): { commit: string; tag?: string } | undefined {
  if (!isRecord(value) || typeof value.commit !== 'string' || !COMMIT.test(value.commit))
    return undefined;
  const keys = Object.keys(value).sort().join(',');
  if (value.schemaVersion === 2 && keys === 'commit,schemaVersion') return { commit: value.commit };
  if (
    value.schemaVersion === 1 &&
    keys === 'commit,schemaVersion,tag' &&
    typeof value.tag === 'string' &&
    /^pin-[1-9][0-9]{0,5}$/u.test(value.tag)
  )
    return { commit: value.commit, tag: value.tag };
  return undefined;
}

export type Stage = 'observing' | 'required';

/**
 * The last record for the selected control in the stage plan,
 * `observing` when there is none. Undefined when the configuration or its stage plan has another
 * form, or the record names another stage; `config` tells the two apart.
 */
export function stageOf(
  bytes: Uint8Array | null,
  component: 'queue-gate' | 'base-audit' = STAGE_COMPONENT,
): { stage: Stage } | { reason: 'config_unreadable' | 'config_stage_unreadable' } {
  const config = exactJsonOf(bytes);
  if (!isRecord(config) || !supportedVersion(config.schemaVersion))
    return { reason: 'config_unreadable' };
  const delivery = config.delivery;
  if (delivery === undefined) return { stage: 'observing' };
  if (!isRecord(delivery)) return { reason: 'config_stage_unreadable' };
  const stages = delivery.stages;
  if (stages === undefined) return { stage: 'observing' };
  if (!Array.isArray(stages) || !stages.every(isRecord))
    return { reason: 'config_stage_unreadable' };
  const record = stages.filter((entry) => entry.component === component).at(-1);
  if (record === undefined) return { stage: 'observing' };
  if (record.stage !== 'observing' && record.stage !== 'required')
    return { reason: 'config_stage_unreadable' };
  return { stage: record.stage };
}

function staticWorkflow(bytes: Uint8Array, at: WouldRunInput, sources: WouldRunSources) {
  const workflow = checkWorkflow(bytes);
  const reasons: WouldRunReason[] = [...workflow.reasons];
  if (workflow.launcher !== undefined)
    reasons.push(
      ...launcherGraph(
        workflow.launcher,
        (path) => sources.blob(at.subject, path),
        sources.readModule,
        true,
      ).reasons,
    );
  return reasons;
}

export function wouldRun(at: WouldRunInput, sources: WouldRunSources): WouldRunReason[] {
  const reasons = new Set<WouldRunReason>();
  const atSubject = (path: string) => sources.blob(at.subject, path);

  const required = atSubject(REQUIRED_PATH);
  if (required === null) reasons.add('required_file_missing');
  else for (const reason of staticWorkflow(required, at, sources)) reasons.add(reason);

  const pin = pinOf(exactJsonOf(atSubject(PIN_PATH)));
  if (pin === undefined) reasons.add('pin_unreadable');
  else if (!sources.onMain(pin.commit)) reasons.add('pin_not_on_main');

  const configuration = atSubject(CONFIG_PATH);
  for (const component of [STAGE_COMPONENT, 'base-audit'] as const) {
    const stage = stageOf(configuration, component);
    if ('reason' in stage) reasons.add(stage.reason);
  }

  return [...reasons];
}
