// What a preset knows about one technology (`docs/design/test-commands.md`, "Setup"). A preset
// module exports `title`, `markers` and `commands`. It reads tracked files and starts nothing.
import type { TestCommandConfig } from '@temrax/schema/config';

/** One project folder. Every path is relative to it. */
export interface PresetProject {
  /** The tracked files below the folder, sorted. */
  readonly paths: readonly string[];
  /** The text of a tracked file, or `null` when it cannot be read. */
  readonly read: (path: string) => string | null;
}

/** A command relative to the project folder; `init` adds `cwd` (or prefixes an existing one) and the folder of `wrapper`. */
export type PresetCommand = TestCommandConfig;

/** Tests a preset sees and its commands do not start, because the build of the project says so. */
export interface NotRun {
  readonly folder: string;
  /** The build file that says so, and what it does, as the rest of a sentence. */
  readonly file: string;
  readonly reason: string;
}

/** The commands and the environment names they need, or a text that says why there are none. */
export type PresetAnswer =
  | {
      /** Empty when the folder has nothing to test. */
      readonly commands: readonly PresetCommand[];
      readonly environment: readonly string[];
      /**
       * Whether the root's standard Node or Python adapter stays when this project stands alone.
       * Defaults to `true` when omitted; set `false` when the preset's commands take over.
       */
      readonly keepAdapter?: boolean;
      /** Project-relative folders left out because they have no tests. */
      readonly withoutTests?: readonly string[];
      readonly notRun?: readonly NotRun[];
    }
  | string;

export interface Preset {
  /** The technology as a person calls it. */
  readonly title: string;
  /** File names that identify a project folder; `*` stands for part of a name. */
  readonly markers: readonly string[];
  /** Whether `test/` or `tests/` can hold the only project, as for a C++ library of headers. */
  readonly onlyInTests?: boolean;
  readonly commands: (project: PresetProject) => PresetAnswer;
}

/** A folder as one word of a printed command, with the quotes that the command has already. */
export const folderWord = (folder: string, quote: string): string =>
  /^[\w@./-]+$/u.test(folder) ? folder : quote + folder + quote;

/** The answer of a technology whose preset is not written yet, with an example to complete. */
export const noPreset = (command: string, reports: string) => (): PresetAnswer =>
  `Temrax has no preset for it yet. Name its test command, for example --test-command "${command}" --test-reports "${reports}".`;
