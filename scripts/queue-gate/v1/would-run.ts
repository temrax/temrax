// The would-run check: would the wrapper still run on the commit under test X once that commit is
// the base of the next group? It compares X with S, the commit the running wrapper comes from, and
// reads X as Git data only; no code of X runs (Node's syntax check runs nothing).
//
// 1. The running launcher's files are fixed while it is in use: each must be the same at X as at S.
// 2. The required file may differ from S's only by becoming S's shadow, byte for byte, whose
//    launcher files are unchanged from S to X and whose own merge group run on S succeeded.
// 3. Static checks on X: the required file and the shadow (where present), their launchers, the pin
//    record and the configuration.
//
// Before the ruleset names the required file the run is a repository workflow, S is X, and parts 1
// and 2 hold by construction.

import { launcherGraph, type LauncherReason, type ModuleReader } from './imports.ts';
import { exactJsonOf, isRecord } from './json.ts';
import { checkWorkflow, REQUIRED_PATH, SHADOW_PATH, type WorkflowReason } from './workflow.ts';

export const PIN_PATH = 'temrax.pin.json';
export const CONFIG_PATH = 'temrax.config.json';
export const STAGE_COMPONENT = 'queue-gate';
const PIN_TAG = /^pin-[1-9][0-9]{0,5}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

export type WouldRunReason =
  | 'wrapper_changed'
  | 'required_file_changed'
  | 'required_file_missing'
  | WorkflowReason
  | LauncherReason
  | 'pin_unreadable'
  | 'pin_tag_unreadable'
  | 'pin_tag_mismatch'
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
  /** The commit a tag names at origin, null when origin has no such tag, or unreadable. */
  tagCommit(tag: string): string | null | 'unreadable';
  /** Whether the shadow's repository workflow run on `merge_group` with head `commit` succeeded. */
  shadowRunGreen(commit: string): boolean;
}

export interface WouldRunInput {
  /** S: the commit of the running wrapper. */
  readonly source: string;
  /** X: the commit under test. */
  readonly subject: string;
  /** The running launcher's entry, as its workflow step names it. */
  readonly launcher: string;
}

/** The pin record's tag and commit, or undefined when it has not the pin form. */
export function pinOf(value: unknown): { tag: string; commit: string } | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !== 'commit,schemaVersion,tag' ||
    value.schemaVersion !== 1 ||
    typeof value.tag !== 'string' ||
    !PIN_TAG.test(value.tag) ||
    typeof value.commit !== 'string' ||
    !COMMIT.test(value.commit)
  )
    return undefined;
  return { tag: value.tag, commit: value.commit };
}

export type Stage = 'observing' | 'required';

/**
 * The stage of the queue gate in a configuration: the last `queue-gate` record of the stage plan,
 * `observing` when there is none. Undefined when the configuration or its stage plan has another
 * form, or the record names another stage; `config` tells the two apart.
 */
export function stageOf(
  bytes: Uint8Array | null,
): { stage: Stage } | { reason: 'config_unreadable' | 'config_stage_unreadable' } {
  const config = exactJsonOf(bytes);
  if (!isRecord(config)) return { reason: 'config_unreadable' };
  const delivery = config.delivery;
  if (delivery === undefined) return { stage: 'observing' };
  if (!isRecord(delivery)) return { reason: 'config_stage_unreadable' };
  const stages = delivery.stages;
  if (stages === undefined) return { stage: 'observing' };
  if (!Array.isArray(stages) || !stages.every(isRecord))
    return { reason: 'config_stage_unreadable' };
  const record = stages.filter((entry) => entry.component === STAGE_COMPONENT).at(-1);
  if (record === undefined) return { stage: 'observing' };
  if (record.stage !== 'observing' && record.stage !== 'required')
    return { reason: 'config_stage_unreadable' };
  return { stage: record.stage };
}

/** Whether a file is the same at two commits: the same bytes, or absent at both. */
function same(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  return Buffer.compare(a, b) === 0;
}

/** Part 3 for one workflow file at X: its form, and its launcher's graph at X. */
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

/** The would-run check: the union of the reasons of its three parts, each named once. */
export function wouldRun(at: WouldRunInput, sources: WouldRunSources): WouldRunReason[] {
  const reasons = new Set<WouldRunReason>();
  const atSource = (path: string) => sources.blob(at.source, path);
  const atSubject = (path: string) => sources.blob(at.subject, path);

  // Part 1: the running launcher's files, as its graph at S names them.
  const own = launcherGraph(at.launcher, atSource, sources.readModule, false);
  if (own.files.some((path) => !same(atSource(path), atSubject(path))))
    reasons.add('wrapper_changed');

  // Part 2: the required file changes only by becoming S's shadow, run green on S.
  const required = atSubject(REQUIRED_PATH);
  if (!same(atSource(REQUIRED_PATH), required)) {
    const shadow = atSource(SHADOW_PATH);
    const shadowLauncher = shadow === null ? undefined : checkWorkflow(shadow).launcher;
    const shadowGraph =
      shadowLauncher === undefined
        ? undefined
        : launcherGraph(shadowLauncher, atSource, sources.readModule, true);
    const switchHolds =
      shadow !== null &&
      same(shadow, required) &&
      shadowGraph !== undefined &&
      shadowGraph.reasons.length === 0 &&
      shadowGraph.files.every((path) => same(atSource(path), atSubject(path))) &&
      sources.shadowRunGreen(at.source);
    if (!switchHolds) reasons.add('required_file_changed');
  }

  // Part 3: static checks on X.
  if (required === null) reasons.add('required_file_missing');
  else for (const reason of staticWorkflow(required, at, sources)) reasons.add(reason);
  const shadowAtSubject = atSubject(SHADOW_PATH);
  if (shadowAtSubject !== null)
    for (const reason of staticWorkflow(shadowAtSubject, at, sources)) reasons.add(reason);

  const pin = pinOf(exactJsonOf(atSubject(PIN_PATH)));
  if (pin === undefined) reasons.add('pin_unreadable');
  else {
    const tagged = sources.tagCommit(pin.tag);
    if (tagged === 'unreadable') reasons.add('pin_tag_unreadable');
    else if (tagged !== pin.commit) reasons.add('pin_tag_mismatch');
  }

  const stage = stageOf(atSubject(CONFIG_PATH));
  if ('reason' in stage) reasons.add(stage.reason);

  return [...reasons];
}
