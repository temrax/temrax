// The public synthetic suite (REQ-BENCH-005), read exactly from its folder: every entry a folder or
// a regular file (no link), exactly the files the inventory and the task documents name, each task
// a SHIP task of the suite format whose identifiers resolve through the inventory's explicit asset
// table to that task's own folders. The suite is used only through what this reader accepted: the
// checked root and its listed regular files. `copySyntheticSuite` writes those files, and nothing
// else, into a new folder, so no link and no file outside the suite reaches a copy.
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { validateTask, type AgentDocument, type ShipAssessment } from '@temrax/suite-format';

export type SyntheticRefusalCode =
  'not_regular' | 'invalid_inventory' | 'invalid_task' | 'unresolved_asset' | 'unexpected_files';

/** Why a folder is not the synthetic suite. */
export class SyntheticRefusal extends Error {
  readonly code: SyntheticRefusalCode;
  constructor(code: SyntheticRefusalCode) {
    super(code);
    this.name = 'SyntheticRefusal';
    this.code = code;
  }
}

/** The folders of one task, as POSIX paths below the suite folder. */
export interface TaskFolders {
  readonly initial: string;
  readonly reference: string;
  readonly oracle: string;
}

export interface SyntheticTask {
  readonly id: string;
  readonly agent: AgentDocument<'SHIP'>;
  readonly assessment: ShipAssessment;
  readonly folders: TaskFolders;
  /** The oracle test file, below the suite folder. */
  readonly oracle: string;
  /** The hand-written cases of the oracle file: pytest node names after `<oracle>::`. */
  readonly cases: readonly string[];
}

export interface SyntheticSuite {
  /** The absolute path of the suite folder as checked: no trailing separator, not a link. */
  readonly root: string;
  readonly stack: 'python';
  readonly runner: 'pytest';
  readonly tasks: readonly SyntheticTask[];
  /** Every file of the suite, sorted. */
  readonly files: readonly string[];
}

const taskId = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const caseName = /^(?:Test[A-Za-z0-9_]*::)?test_[A-Za-z0-9_]*(?:\[[A-Za-z0-9_-]+\])?$/u;
const suiteFiles = ['README.md', 'inventory.json', 'pyproject.toml'];
const parts = ['initial', 'reference', 'oracle'] as const;

function refuse(code: SyntheticRefusalCode): never {
  throw new SyntheticRefusal(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is a plain record with exactly the own `keys`. */
function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

/** Every file below `root` as a sorted POSIX path; a link or any other entry refuses. */
function listFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (folder: string, prefix: string) => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = prefix + entry.name;
      const stat = lstatSync(join(root, path));
      if (stat.isDirectory()) visit(path, path + '/');
      else if (stat.isFile()) files.push(path);
      else refuse('not_regular');
    }
  };
  try {
    if (!lstatSync(root).isDirectory()) refuse('not_regular');
    visit('', '');
  } catch (error) {
    if (error instanceof SyntheticRefusal) throw error;
    refuse('not_regular');
  }
  return files.sort();
}

function readJson(root: string, path: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, path), 'utf8'));
  } catch {
    return refuse('invalid_inventory');
  }
}

interface InventoryTask {
  readonly id: string;
  readonly oracle: string;
  readonly cases: readonly string[];
}

/** The inventory, read exactly: its keys, the task identifiers, the oracle paths, the cases. */
function readInventory(root: string): {
  tasks: readonly InventoryTask[];
  assets: ReadonlyMap<string, string>;
} {
  const document = readJson(root, 'inventory.json');
  if (!hasExactly(document, ['schemaVersion', 'suite', 'stack', 'runner', 'assets', 'tasks']))
    refuse('invalid_inventory');
  const { schemaVersion, suite, stack, runner, assets, tasks } = document;
  if (schemaVersion !== 1 || suite !== 'synthetic' || stack !== 'python' || runner !== 'pytest')
    refuse('invalid_inventory');
  if (!Array.isArray(tasks) || tasks.length < 3 || tasks.length > 5) refuse('invalid_inventory');
  const read: InventoryTask[] = [];
  for (const task of tasks as unknown[]) {
    if (!hasExactly(task, ['id', 'oracle', 'cases'])) refuse('invalid_inventory');
    const { id, oracle, cases } = task;
    if (typeof id !== 'string' || !taskId.test(id) || read.some((other) => other.id === id))
      refuse('invalid_inventory');
    if (oracle !== `${id}/oracle/test_${id.replaceAll('-', '_')}.py`) refuse('invalid_inventory');
    if (!Array.isArray(cases) || cases.length === 0) refuse('invalid_inventory');
    if (!cases.every((name) => typeof name === 'string' && caseName.test(name)))
      refuse('invalid_inventory');
    if (new Set(cases).size !== cases.length) refuse('invalid_inventory');
    read.push({ id, oracle, cases: cases as string[] });
  }
  if (!isRecord(assets)) refuse('invalid_inventory');
  const table = new Map<string, string>();
  for (const key of Object.keys(assets)) {
    const folder = assets[key];
    if (typeof folder !== 'string') refuse('invalid_inventory');
    table.set(key, folder);
  }
  return { tasks: read, assets: table };
}

/**
 * Reads the synthetic suite in `folder`. Throws `SyntheticRefusal` for a link or other entry that is
 * no folder or regular file, an inventory that is not exactly of its form, a task document the
 * suite format refuses or that is not this task's SHIP task with a quality oracle, an identifier the
 * asset table does not resolve to this task's own folder of the right part, an asset no document
 * names, and any file more or fewer than the suite consists of.
 */
export function readSyntheticSuite(folder: string): SyntheticSuite {
  // A trailing separator would make the platform follow a link at the root itself: the root is
  // checked, and used, in its resolved form only.
  const root = resolve(folder);
  const files = listFiles(root);
  const { tasks, assets } = readInventory(root);
  const expected = [...suiteFiles];
  const used = new Set<string>();
  const read: SyntheticTask[] = [];
  for (const task of tasks) {
    const module = task.id.replaceAll('-', '_');
    if (!files.includes(`${task.id}/agent.json`) || !files.includes(`${task.id}/assessment.json`))
      refuse('unexpected_files');
    let pair: ReturnType<typeof validateTask>;
    try {
      pair = validateTask(
        readFileSync(join(root, task.id, 'agent.json'), 'utf8'),
        readFileSync(join(root, task.id, 'assessment.json'), 'utf8'),
      );
    } catch {
      return refuse('invalid_task');
    }
    const { agent, assessment } = pair;
    if (agent.id !== task.id || agent.kind !== 'SHIP' || assessment.kind !== 'SHIP')
      refuse('invalid_task');
    if (assessment.oracle.mode !== 'quality') refuse('invalid_task');
    // Each identifier resolves through the asset table to this task's own folder of its part.
    const named = {
      initial: agent.initialState,
      reference: assessment.reference,
      oracle: assessment.oracle.check,
    };
    const folders: Record<(typeof parts)[number], string> = {
      initial: '',
      reference: '',
      oracle: '',
    };
    for (const part of parts) {
      const folder = assets.get(named[part]);
      if (folder !== `${task.id}/${part}` || used.has(named[part])) refuse('unresolved_asset');
      used.add(named[part]);
      folders[part] = folder;
    }
    if (task.oracle !== `${folders.oracle}/test_${module}.py`) refuse('unresolved_asset');
    expected.push(
      `${task.id}/agent.json`,
      `${task.id}/assessment.json`,
      `${folders.initial}/${module}.py`,
      `${folders.reference}/${module}.py`,
      task.oracle,
    );
    read.push({
      id: task.id,
      agent: agent as AgentDocument<'SHIP'>,
      assessment: assessment as ShipAssessment,
      folders,
      oracle: task.oracle,
      cases: task.cases,
    });
  }
  // Every asset is named by a document; the suite holds exactly the expected files.
  if (used.size !== assets.size) refuse('unresolved_asset');
  const sorted = expected.sort();
  if (sorted.length !== files.length || sorted.some((path, index) => path !== files[index]))
    refuse('unexpected_files');
  return { root, stack: 'python', runner: 'pytest', tasks: read, files };
}

/**
 * Writes the files of a suite this module read into the new folder `destination` (its parent must
 * exist; the folder itself must not), with the reference state in place or, for `initial`, each
 * task's initial state at its reference folder and no initial folder. Only the listed regular files
 * are read, each from the checked root; nothing is followed and nothing is overwritten.
 */
export function copySyntheticSuite(
  suite: SyntheticSuite,
  destination: string,
  state: 'reference' | 'initial' = 'reference',
): void {
  mkdirSync(destination);
  for (const file of suite.files) {
    let target = file;
    if (state === 'initial')
      for (const { folders } of suite.tasks) {
        if (file.startsWith(folders.reference + '/')) target = '';
        else if (file.startsWith(folders.initial + '/'))
          target = folders.reference + file.slice(folders.initial.length);
      }
    if (target === '') continue;
    mkdirSync(dirname(join(destination, target)), { recursive: true });
    writeFileSync(join(destination, target), readFileSync(join(suite.root, file)), { flag: 'wx' });
  }
}
