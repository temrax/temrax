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
/** An option for an optional addition (GPU, fuzzing, benchmarks), never the switch for all tests. */
const additionOption =
  /(?:^|_|(?<=[a-z]))(?:CUDA|HIP|SYCL|GPU|OPENCL|VULKAN|METAL|ROCM|FUZZ|BENCH|PERF|STRESS|VALGRIND|SANITIZER|[ATUM]SAN)(?:$|_|(?=[A-Z0-9])|S\b|ER|ING|MARK)/iu;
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

/**
 * The options that are off and named after the tests. No test is registered without the `deciding`
 * ones. `other` holds options that block setup because no tests would be built without them.
 * `notRun` names off options that only add tests beside a suite that already runs.
 */
export function testOptions(
  files: readonly CMakeFile[],
  registered: readonly CMakeFile[],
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
  const below = (folder: string) => registered.some(({ path }) => path.startsWith(`${folder}/`));
  /** The file or folder with tests that a call adds. */
  const addedBy = ({ name, words }: Call, path: string): string | null => {
    const first = words[0]?.replaceAll('"', '') ?? '';
    if (name === 'add_subdirectory') {
      const folder = posix.join(posix.dirname(path), first);
      return first.includes('$') || below(folder) ? `${folder}/CMakeLists.txt` : null;
    }
    if (name !== 'include') return null;
    const file = `${posix.basename(first).replace(/\.cmake$/u, '')}.cmake`;
    return registered.find((other) => posix.basename(other.path) === file)?.path ?? null;
  };
  const switches = ({ name, words }: Call) =>
    name === 'enable_testing' || (name === 'include' && /^"?CTest"?$/iu.test(words[0] ?? ''));

  const parsed = files.map(({ path, text }) => ({ path, calls: callsIn(text) }));
  const own = testFunctions(parsed.map(({ calls }) => calls));
  const registers = ({ name }: Call) => registersTest.test(name) || own.has(name);
  const sources = new Map(
    parsed.map(({ path, calls }) => {
      const isTest = (call: Call) =>
        registers(call) || switches(call) || addedBy(call, path) !== null;
      const readings = new Map(
        [...names].map((name) => [name, read(calls, name, isTest)] as const),
      );
      return [path, { calls, readings }] as const;
    }),
  );
  /** Whether the file registers a test although every one of the options is off. */
  const runsWithout = (path: string, seen: ReadonlySet<string>): boolean => {
    const file = sources.get(path);
    // A name with a variable may mean any folder.
    if (!file) return path.includes('$');
    if (seen.has(path)) return false;
    let defines = false;
    return file.calls.some((call, at) => {
      if (/^(?:end)?(?:function|macro)$/u.test(call.name)) defines = definition.test(call.name);
      // The body of a function runs where it is called.
      if (defines) return false;
      const added = addedBy(call, path);
      if (!registers(call) && added === null) return false;
      if (
        [...file.readings.values()].some(({ needs }) =>
          needs[at]!.some((need) => need === 'on' || need === 'unclear'),
        )
      )
        return false;
      return added === null || runsWithout(added, new Set([...seen, path]));
    });
  };
  const some = runsWithout('CMakeLists.txt', new Set());
  const toNotRun = (name: string): NotRun => {
    const file = optionFiles.get(name)!;
    return { folder: posix.dirname(file), file, reason: `leaves option ${name} off` };
  };
  const deciding: string[] = [];
  const other: string[] = [];
  const additions: string[] = [];
  for (const name of names) {
    const readings = [...sources.values()].map(({ readings }) => readings.get(name)!);
    const blocks = readings.flatMap((reading) => reading.blocks);
    const adds = blocks.some(({ tested }) => tested.has('on') && tested.size === 1);
    const active =
      adds ||
      (!aboutFramework.test(name) &&
        (readings.some(({ used }) => used) ||
          blocks.some(({ tested }) => tested.size === 0 || tested.has('unclear'))));
    if (!active) continue;
    if (some) {
      additions.push(name);
    } else if (additionOption.test(name)) {
      additions.push(name);
    } else if (adds) {
      deciding.push(name);
    } else {
      other.push(name);
    }
  }
  if (some) return { deciding: [], other: [], notRun: additions.map(toNotRun) };
  if (deciding.length === 1) {
    return { deciding, other: [], notRun: [...other, ...additions].map(toNotRun) };
  }
  if (deciding.length > 1) return { deciding, other: [], notRun: [] };
  return { deciding: [], other: other.length > 0 ? other : additions, notRun: [] };
}
