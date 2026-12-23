// Which options of a CMake project switch its tests on. The name is no proof: `JSON_FastTests` of
// nlohmann/json is named after the tests and skips the slow ones. An option counts only when no test
// is registered without it, read from the `if` blocks around `add_test`, `enable_testing`,
// `include(CTest)` and the folders and files that hold them.
import { posix } from 'node:path';
import type { CMakeFile } from './cmake-folders.ts';
import type { NotRun } from './types.ts';

/** An option named after the tests that is off unless somebody asks for it. */
const testsSwitchedOff =
  /^[ \t]*option\s*\(\s*(\w*TEST(?:S|ING)?)\s+"[^"]*"\s*(?:(?:OFF|FALSE|NO|0)\s*)?\)/gimu;
/** An option about a test framework, such as `USE_SYSTEM_GTEST`. */
const aboutFramework = /(?:G|GOOGLE|DOC|C)TEST$/iu;
/** Whole words identifying an optional addition (GPU, fuzzing, benchmarks), never the main test switch. */
const additionWord =
  /^(?:cuda|hip|sycl|gpu|gpus|opencl|vulkan|metal|rocm|fuzz|fuzzer|fuzzers|fuzzing|bench|benchmark|benchmarks|perf|stress|valgrind|sanitizer|sanitizers|[atum]san)$/u;
const isAdditionOption = (name: string) =>
  name
    .split('_')
    .flatMap((part) => part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/u))
    .some((word) => additionWord.test(word.toLowerCase()));
/** A copy of a test framework inside the project. Its options are about its own tests. */
const frameworkCopy = /\/(?:googletest|gtest|googlemock|gmock|doctest|catch2)[^/]*\//iu;

interface Call {
  readonly name: string;
  readonly words: readonly string[];
}

const piece = /"(?:[^"\\]|\\[\s\S])*"|#?\[(=*)\[[\s\S]*?\]\1\]|#[^\n]*|[()]|[^\s"#()]+/gu;

function callsIn(text: string): readonly Call[] {
  const calls: Call[] = [];
  let name = '';
  let words: string[] | null = null;
  let depth = 0;
  for (const [word] of text.matchAll(piece)) {
    if (word.startsWith('#')) continue;
    if (words === null) {
      if (word === '(') [words, depth] = [[], 1];
      else name = word.toLowerCase();
      continue;
    }
    if (word === '(') depth += 1;
    if (word === ')') depth -= 1;
    if (depth > 0) words.push(word);
    else {
      calls.push({ name, words });
      words = null;
    }
  }
  return calls;
}

const registersTest = /(?:add|discover)_g?tests?$/u;
const definition = /^(?:function|macro)$/u;

/** The functions and macros of the project that register a test, by the name of a call. */
function testFunctions(files: readonly (readonly Call[])[]): ReadonlySet<string> {
  const bodies = new Map<string, Set<string>>();
  for (const calls of files) {
    let body: Set<string> | null = null;
    for (const { name, words } of calls) {
      if (definition.test(name)) {
        body = new Set();
        bodies.set(words[0]?.toLowerCase() ?? '', body);
      } else if (name === 'endfunction' || name === 'endmacro') body = null;
      else body?.add(name);
    }
  }
  const found = new Set<string>();
  for (let size = -1; size < found.size;) {
    size = found.size;
    for (const [name, body] of bodies)
      if ([...body].some((call) => registersTest.test(call) || found.has(call))) found.add(name);
  }
  return found;
}

/** Whether a branch needs the option on, needs it off, or asks for it in a way not read here. */
type Need = 'on' | 'off' | 'unclear';
const opposite = (need: Need): Need => (need === 'on' ? 'off' : need === 'off' ? 'on' : need);
const mentionOf = (option: string) => new RegExp(`(?<!\\w)${option}(?!\\w)`, 'u');
const joins = /^(?:AND|OR)$/iu;

function needIn(condition: readonly string[], option: string): Need | null {
  const mention = mentionOf(option);
  const negated = [false];
  let need: Need | null = null;
  let not = false;
  for (const [at, word] of condition.entries()) {
    if (word === '(') negated.push(negated.at(-1)! !== not);
    if (word === ')') negated.pop();
    if (mention.test(word)) {
      const before = condition[at - 1] ?? '(';
      const after = condition[at + 1] ?? ')';
      const alone =
        (word === option || word === `\${${option}}`) &&
        (before === '(' || not || joins.test(before)) &&
        (after === ')' || joins.test(after));
      const own: Need = !alone ? 'unclear' : negated.at(-1)! !== not ? 'off' : 'on';
      need = need === null || need === own ? own : 'unclear';
    }
    not = /^NOT$/iu.test(word);
  }
  return need;
}

/** One `if` block, or what follows an early `return()`. */
interface Block {
  /** What the present branch needs; `null` when no condition so far names the option. */
  need: Need | null;
  /** What the last condition with the option needs. A branch without one needs the opposite. */
  asked: Need | null;
  /** What the branches with a registered test need. */
  readonly tested: Set<Need>;
}

interface Reading {
  /** The needs around each call of the file, in the order of `callsIn`. */
  readonly needs: readonly (readonly Need[])[];
  readonly blocks: readonly Block[];
  /** Whether a command that is no condition uses the option. */
  readonly used: boolean;
}

const opening = new Set(['if', 'function', 'macro', 'foreach', 'while', 'block']);
const harmless = new Set(['option', 'message', 'mark_as_advanced']);

function read(calls: readonly Call[], option: string, isTest: (call: Call) => boolean): Reading {
  const mention = mentionOf(option);
  const blocks: Block[] = [];
  const needs: Need[][] = [];
  let used = false;
  const open = (need: Need | null): Block => {
    const block: Block = { need, asked: need, tested: new Set() };
    if (need !== null) blocks.push(block);
    return block;
  };
  // Each level holds its own block first and then those that an early return() began in it.
  const levels: Block[][] = [[open(null)]];
  for (const call of calls) {
    const { name, words } = call;
    const level = levels.at(-1)!;
    const block = level[0]!;
    const around = levels.flat().flatMap(({ need }) => need ?? []);
    needs.push(around);
    if (opening.has(name)) levels.push([open(name === 'if' ? needIn(words, option) : null)]);
    else if (name === 'elseif' || name === 'else') {
      // An older style repeats the condition of the `if` in `else(...)`.
      const need = name === 'else' ? null : needIn(words, option);
      if (block.asked === null) level[0] = open(need);
      else {
        block.asked = need ?? block.asked;
        block.need = need ?? opposite(block.asked);
      }
    } else if (/^end/u.test(name) && opening.has(name.slice(3))) {
      if (levels.length > 1) levels.pop();
    } else if (name === 'return' && levels.length > 1 && block.need !== null) {
      if (block.tested.size === 0) blocks.splice(blocks.indexOf(block), 1);
      levels.at(-2)!.push(open(opposite(block.need)));
    } else if (isTest(call)) {
      for (const { need, tested } of levels.flat()) if (need !== null) tested.add(need);
    } else if (!harmless.has(name) && words.some((word) => mention.test(word))) used = true;
  }
  return { needs, blocks, used };
}

const variableAssignment = /^(?:set|option|cmake_dependent_option)$/u;
const plainVariable = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const wordToken = /\w+/gu;
const hyphenToken = /[A-Za-z_][A-Za-z0-9_-]*-[A-Za-z0-9_-]*/gu;
const keywordToken =
  /^(?:AND|OR|NOT|STREQUAL|EQUAL|LESS|GREATER|DEFINED|VERSION_LESS|VERSION_GREATER|VERSION_EQUAL|MATCHES|IN_LIST|EXISTS|IS_DIRECTORY|TARGET|POLICY|COMMAND|TRUE|FALSE|ON|OFF|YES|NO|CACHE|FORCE|PARENT_SCOPE|STRING|BOOL|FILEPATH|PATH|INTERNAL)$/iu;

function identifiersIn(words: readonly string[]): string[] {
  const found: string[] = [];
  for (const word of words) {
    for (const [token] of word.matchAll(wordToken)) {
      if (!keywordToken.test(token)) found.push(token);
    }
    if (word.includes('-')) {
      for (const [token] of word.matchAll(hyphenToken)) found.push(token);
    }
  }
  return found;
}

function addEdge(map: Map<string, Set<string>>, from: string, to: string): void {
  let set = map.get(from);
  if (!set) {
    set = new Set();
    map.set(from, set);
  }
  set.add(to);
}

function addFileIndex(map: Map<string, Set<number>>, key: string, index: number): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(index);
}

interface CallIndex {
  readonly derivedGraph: ReadonlyMap<string, ReadonlySet<string>>;
  readonly filesUsingVarInTests: ReadonlyMap<string, ReadonlySet<number>>;
  readonly filesMentioningOption: ReadonlyMap<string, ReadonlySet<number>>;
}

function indexCalls(
  parsed: readonly {
    readonly path: string;
    readonly calls: readonly Call[];
    readonly isTest: (call: Call) => boolean;
  }[],
  options: ReadonlySet<string>,
  switches: (call: Call) => boolean,
): CallIndex {
  const derivedGraph = new Map<string, Set<string>>();
  const filesUsingVarInTests = new Map<string, Set<number>>();
  const filesMentioningOption = new Map<string, Set<number>>();
  for (const [fileIndex, { calls, isTest }] of parsed.entries()) {
    const activeCounts = new Map<string, number>();
    const addActive = (ids: Iterable<string>) => {
      for (const id of ids) activeCounts.set(id, (activeCounts.get(id) ?? 0) + 1);
    };
    const removeActive = (ids: Iterable<string>) => {
      for (const id of ids) {
        const next = (activeCounts.get(id) ?? 0) - 1;
        if (next <= 0) activeCounts.delete(id);
        else activeCounts.set(id, next);
      }
    };
    const levels: Set<string>[][] = [[new Set()]];
    for (const call of calls) {
      const { name, words } = call;
      for (const id of identifiersIn(words)) {
        if (options.has(id)) addFileIndex(filesMentioningOption, id, fileIndex);
      }
      if (opening.has(name)) {
        const ids = name === 'if' ? new Set(identifiersIn(words)) : new Set<string>();
        addActive(ids);
        levels.push([ids]);
        continue;
      }
      if (name === 'elseif') {
        const block = levels.at(-1)![0]!;
        for (const id of identifiersIn(words)) {
          if (!block.has(id)) {
            block.add(id);
            activeCounts.set(id, (activeCounts.get(id) ?? 0) + 1);
          }
        }
        continue;
      }
      if (name === 'else') continue;
      if (/^end/u.test(name) && opening.has(name.slice(3))) {
        if (levels.length > 1) {
          for (const set of levels.pop()!) removeActive(set);
        }
        continue;
      }
      if (name === 'return' && levels.length > 1) {
        const block = levels.at(-1)![0]!;
        if (block.size > 0) {
          const carried = new Set(block);
          addActive(carried);
          levels.at(-2)!.push(carried);
        }
        continue;
      }
      if (variableAssignment.test(name)) {
        const target = words[0];
        if (target && plainVariable.test(target)) {
          for (const src of identifiersIn(words.slice(1))) {
            if (src !== target) addEdge(derivedGraph, src, target);
          }
          for (const condVar of activeCounts.keys()) {
            if (condVar !== target) addEdge(derivedGraph, condVar, target);
          }
        }
      }
      if (isTest(call)) {
        for (const condVar of activeCounts.keys()) {
          addFileIndex(filesUsingVarInTests, condVar, fileIndex);
        }
        for (const id of identifiersIn(words)) {
          addFileIndex(filesUsingVarInTests, id, fileIndex);
        }
      }
      if (switches(call)) {
        addFileIndex(filesUsingVarInTests, 'BUILD_TESTING', fileIndex);
      }
    }
  }
  return { derivedGraph, filesUsingVarInTests, filesMentioningOption };
}

function relevantIndirectVariables(
  option: string,
  derivedGraph: ReadonlyMap<string, ReadonlySet<string>>,
  filesUsingVarInTests: ReadonlyMap<string, ReadonlySet<number>>,
): ReadonlySet<string> {
  const visited = new Set<string>([option]);
  const relevant = new Set<string>();
  const queue = [option];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    const nextVars = derivedGraph.get(current);
    if (!nextVars) continue;
    for (const next of nextVars) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
      if (filesUsingVarInTests.has(next)) relevant.add(next);
    }
  }
  return relevant;
}

/**
 * The options that are off and named after the tests. No test is registered without the `deciding`
 * ones. `other` holds options that block setup because no tests would be built without them.
 * `notRun` names off options that only add tests beside a suite that already runs.
 */
export function testOptions(
  files: readonly CMakeFile[],
  registered: readonly CMakeFile[],
  onRead?: () => void,
): {
  readonly deciding: readonly string[];
  readonly other: readonly string[];
  readonly notRun: readonly NotRun[];
} {
  const optionFiles = new Map<string, string>();
  for (const { path, text } of files) {
    if (frameworkCopy.test(path)) continue;
    for (const match of text.matchAll(testsSwitchedOff)) {
      const name = match[1]!;
      if (!optionFiles.has(name)) optionFiles.set(name, path);
    }
  }
  const names = new Set(optionFiles.keys());
  if (names.size === 0) return { deciding: [], other: [], notRun: [] };
  const registeredAncestors = new Set<string>();
  const registeredByBasename = new Map<string, string>();
  for (const { path } of registered) {
    const base = posix.basename(path);
    if (!registeredByBasename.has(base)) registeredByBasename.set(base, path);
    for (let dir = posix.dirname(path); dir !== '.' && dir !== '/'; dir = posix.dirname(dir)) {
      if (registeredAncestors.has(dir)) break;
      registeredAncestors.add(dir);
    }
  }
  /** The file or folder with tests that a call adds. */
  const addedBy = ({ name, words }: Call, path: string): string | null => {
    const first = words[0]?.replaceAll('"', '') ?? '';
    if (name === 'add_subdirectory') {
      const folder = posix.join(posix.dirname(path), first);
      return first.includes('$') || registeredAncestors.has(folder)
        ? `${folder}/CMakeLists.txt`
        : null;
    }
    if (name !== 'include') return null;
    const file = `${posix.basename(first).replace(/\.cmake$/u, '')}.cmake`;
    return registeredByBasename.get(file) ?? null;
  };
  const switches = ({ name, words }: Call) =>
    name === 'enable_testing' || (name === 'include' && /^"?CTest"?$/iu.test(words[0] ?? ''));

  const parsed = files.map(({ path, text }) => {
    const calls = callsIn(text);
    const isTest = (call: Call) =>
      registers(call) || switches(call) || addedBy(call, path) !== null;
    return { path, calls, isTest };
  });
  const own = testFunctions(parsed.map(({ calls }) => calls));
  const registers = ({ name }: Call) => registersTest.test(name) || own.has(name);
  const { derivedGraph, filesUsingVarInTests, filesMentioningOption } = indexCalls(
    parsed,
    names,
    switches,
  );
  const indirectByOption = new Map(
    [...names].map(
      (name) =>
        [name, relevantIndirectVariables(name, derivedGraph, filesUsingVarInTests)] as const,
    ),
  );
  const relevantIndirect = new Set<string>();
  for (const vars of indirectByOption.values()) for (const v of vars) relevantIndirect.add(v);

  const readFile = (calls: readonly Call[], variable: string, isTest: (call: Call) => boolean) => {
    onRead?.();
    return read(calls, variable, isTest);
  };
  const sources = new Map(
    parsed.map(({ path, calls, isTest }, fileIndex) => {
      const readings = new Map<string, Reading>();
      for (const name of names) {
        if (filesMentioningOption.get(name)?.has(fileIndex)) {
          readings.set(name, readFile(calls, name, isTest));
        }
      }
      const indirectReadings = new Map<string, Reading>();
      for (const v of relevantIndirect) {
        if (filesUsingVarInTests.get(v)?.has(fileIndex)) {
          indirectReadings.set(v, readFile(calls, v, isTest));
        }
      }
      return [path, { calls, readings, indirectReadings, isTest }] as const;
    }),
  );
  const variableReachesTests = (name: string): boolean => {
    const vars = indirectByOption.get(name);
    if (!vars || vars.size === 0) return false;
    for (const v of vars) {
      const mention = mentionOf(v);
      const fileIndexes = filesUsingVarInTests.get(v);
      if (!fileIndexes) continue;
      for (const fileIndex of fileIndexes) {
        const entry = sources.get(parsed[fileIndex]!.path)!;
        const directNeeds = entry.readings.get(name)?.needs;
        const indirectNeeds = entry.indirectReadings.get(v)!.needs;
        for (const [at, call] of entry.calls.entries()) {
          if (directNeeds?.[at]!.some((need) => need === 'on' || need === 'unclear')) continue;
          if (entry.isTest(call)) {
            if (indirectNeeds[at]!.length > 0) return true;
            if (call.words.some((word) => mention.test(word))) return true;
          }
          if (v === 'BUILD_TESTING' && switches(call)) return true;
        }
      }
    }
    return false;
  };
  /** Whether the file registers a test although every one of the options is off. */
  const runsWithout = (path: string, seen: Set<string>): boolean => {
    const file = sources.get(path);
    // A name with a variable may mean any folder.
    if (!file) return path.includes('$');
    if (seen.has(path)) return false;
    seen.add(path);
    let defines = false;
    const result = file.calls.some((call, at) => {
      if (/^(?:end)?(?:function|macro)$/u.test(call.name)) defines = definition.test(call.name);
      // The body of a function runs where it is called.
      if (defines) return false;
      const added = addedBy(call, path);
      if (!registers(call) && added === null) return false;
      const blockedByDirect = [...file.readings.values()].some(({ needs }) =>
        needs[at]!.some((need) => need === 'on' || need === 'unclear'),
      );
      const blockedByIndirect = [...file.indirectReadings.values()].some(({ needs }) =>
        needs[at]!.some((need) => need === 'on' || need === 'unclear'),
      );
      if (blockedByDirect || blockedByIndirect) return false;
      return added === null || runsWithout(added, seen);
    });
    seen.delete(path);
    return result;
  };
  const some = runsWithout('CMakeLists.txt', new Set());
  const toNotRun = (name: string): NotRun => {
    const file = optionFiles.get(name)!;
    return { folder: posix.dirname(file), file, reason: `leaves option ${name} off` };
  };
  const deciding: string[] = [];
  const decidingAdditions: string[] = [];
  const blockedViaVariable: string[] = [];
  const other: string[] = [];
  const otherAdditions: string[] = [];
  const additions: string[] = [];
  for (const name of names) {
    const readings: Reading[] = [];
    for (const fileIndex of filesMentioningOption.get(name) ?? []) {
      const reading = sources.get(parsed[fileIndex]!.path)!.readings.get(name);
      if (reading) readings.push(reading);
    }
    const blocks = readings.flatMap((reading) => reading.blocks);
    const adds = blocks.some(({ tested }) => tested.has('on') && tested.size === 1);
    const viaVariable = !aboutFramework.test(name) && variableReachesTests(name);
    const active =
      adds ||
      viaVariable ||
      (!aboutFramework.test(name) &&
        (readings.some(({ used }) => used) ||
          blocks.some(({ tested }) => tested.size === 0 || tested.has('unclear'))));
    if (!active) continue;
    if (viaVariable) {
      blockedViaVariable.push(name);
    } else if (some) {
      additions.push(name);
    } else if (adds) {
      if (isAdditionOption(name)) decidingAdditions.push(name);
      else deciding.push(name);
    } else if (isAdditionOption(name)) {
      otherAdditions.push(name);
    } else {
      other.push(name);
    }
  }
  if (blockedViaVariable.length > 0) {
    return { deciding: [], other: [...blockedViaVariable, ...other], notRun: [] };
  }
  if (some) return { deciding: [], other: [], notRun: additions.map(toNotRun) };
  if (deciding.length === 1) {
    return {
      deciding,
      other: [],
      notRun: [...decidingAdditions, ...other, ...otherAdditions].map(toNotRun),
    };
  }
  if (deciding.length === 0 && other.length === 0 && decidingAdditions.length === 1) {
    return {
      deciding: decidingAdditions,
      other: [],
      notRun: otherAdditions.map(toNotRun),
    };
  }
  if (deciding.length > 1) return { deciding, other: [], notRun: [] };
  const blocked =
    other.length > 0 ? other : decidingAdditions.length > 0 ? decidingAdditions : otherAdditions;
  return { deciding: [], other: blocked, notRun: [] };
}
