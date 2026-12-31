// Pure in-memory harness for `applyTemplate` and `withReviewers` decisions in `agents-*.test.ts`.
// Mirrors the CLI option-to-Choice/Reviewers translation without creating a Git repository on disk.
import { isDeepStrictEqual } from 'node:util';
import { resolveConfig } from '@temrax/core/config';
import { bundledCatalog, priceEntry } from '@temrax/pricing';
import { providerOf, PROVIDERS } from '../../src/agents/computer.ts';
import {
  applyTemplate,
  reviewerOf,
  withReviewers,
  writersIn,
  type Choice,
  type ConfigFile,
  type Reviewers,
  type Unit,
} from '../../src/agents/template.ts';

type SetupName = Choice['setup'];
type JsonObject = Record<string, any>;

const WRITER_FAMILIES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.values(PROVIDERS).map(({ writer, family }) => [writer, family]),
);

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function resolveUnit(file: ConfigFile, spec: string): Unit {
  const colon = spec.lastIndexOf(':');
  if (colon <= 0) throw new Error(`Expected <model>:<effort>, got ${spec}`);
  const model = spec.slice(0, colon);
  const effort = spec.slice(colon + 1);
  const known = file.models?.find((entry) => entry.model === model);
  const provider =
    known?.provider ??
    priceEntry(bundledCatalog, model)?.provider ??
    Object.entries(PROVIDERS).find(([, { family }]) => model.startsWith(`${family}-`))?.[0];
  const family = known?.family ?? (provider && providerOf(provider)?.family);
  if (!provider || !family) throw new Error(`Unknown model ${model}`);
  return { provider, family, model, effort };
}

function resolveAuthor(file: ConfigFile, name: string): Pick<Reviewers, 'family' | 'model'> {
  const vendor = providerOf(name);
  if (vendor) return { family: vendor.family, model: null };
  const known = file.models?.find((entry) => entry.model === name);
  if (known) return { family: known.family, model: name };
  const { family } = resolveUnit(file, `${name}:high`);
  return { family, model: name };
}

function resolveReviewerList(
  file: ConfigFile,
  spec: string,
  author: Pick<Reviewers, 'family' | 'model'>,
  isSecond: boolean,
): Unit[] {
  const items = spec.split(',');
  const parsed = items.map((item) => (providerOf(item) ? null : resolveUnit(file, item)));
  const named = parsed.filter((unit): unit is Unit => unit !== null);
  return items.map((item, index) => {
    const unit = parsed[index] ?? reviewerOf(file, item, author, isSecond, named);
    if (!unit) throw new Error(`Unknown reviewer ${item}`);
    return unit;
  });
}

export interface MemoryProject {
  file: JsonObject;
  write(next: object): void;
  apply(
    setup: SetupName,
    options?: {
      writers?: string;
      reviewers?: string;
      qa?: string;
      scope?: Choice['scope'];
      pay?: Choice['pay'];
    },
  ): { changed: boolean; file: JsonObject };
  review(...works: ReadonlyArray<{ writtenBy: string; by: string; second?: string }>): {
    changed: boolean;
    file: JsonObject;
  };
}

export function memoryProject(initial: object): MemoryProject {
  const state: MemoryProject = {
    file: clone(initial) as JsonObject,
    write(next: object) {
      state.file = clone(next) as JsonObject;
    },
    apply(setup, options = {}) {
      const before = state.file as ConfigFile;
      const writers =
        setup === 'verify'
          ? []
          : options.writers !== undefined
            ? options.writers.split(',').map((name) => {
                const family = WRITER_FAMILIES[name];
                if (!family) throw new Error(`Unknown writer ${name}`);
                return family;
              })
            : writersIn(before);
      const choice: Choice = {
        setup,
        writers,
        reviewers: options.reviewers?.split(',').map((item) => resolveUnit(before, item)),
        qa: options.qa ? resolveUnit(before, options.qa) : undefined,
        scope: options.scope,
        pay: options.pay,
      };
      const after = clone(applyTemplate(before, choice)) as JsonObject;
      resolveConfig({ project: JSON.stringify(after) });
      const changed = !isDeepStrictEqual(before, after);
      state.file = after;
      return { changed, file: after };
    },
    review(...works) {
      const before = state.file as ConfigFile;
      const rows: Reviewers[] = works.map(({ writtenBy, by, second }) => {
        const author = resolveAuthor(before, writtenBy);
        return {
          ...author,
          by: resolveReviewerList(before, by, author, false),
          second: second === undefined ? null : resolveReviewerList(before, second, author, true),
        };
      });
      const after = clone(withReviewers(before, rows)) as JsonObject;
      resolveConfig({ project: JSON.stringify(after) });
      const changed = !isDeepStrictEqual(before, after);
      state.file = after;
      return { changed, file: after };
    },
  };
  return state;
}
