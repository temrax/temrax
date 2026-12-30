// `temrax agents review`: writes who reviews the work of a vendor or of one model into
// `temrax.config.json` in the working folder. All works named in one call are written at once.
import { isDeepStrictEqual } from 'node:util';
import type { EffectiveConfig } from '@temrax/core/config';
import { bundledCatalog, priceEntry } from '@temrax/pricing';
import type { Host } from '../host.ts';
import { parseOptions, requiredValue } from '../options.ts';
import { CliRefusal, EXIT } from '../outcome.ts';
import type { ExitCode } from '../outcome.ts';
import { shellWord } from '../shell-word.ts';
import { executeChangeAgents, invalid, tokenItemsOf, unitOf, WRITE_OPTIONS } from './apply.ts';
import { readUnit, checkChoice, savedProfiles, type Selection } from './set.ts';
import { localLists } from './selection.ts';
import { authorId, authorLabel, providerOf, PROVIDERS } from './computer.ts';
import { SECOND_REVIEW } from './hints.ts';
import type { Author, Pairing } from './matrix.ts';
import { reviewerOf, reviewRoleOf, secondRoleOf, withReviewers } from './template.ts';
import type { ConfigFile, Reviewers, Unit } from './template.ts';
import type { AgentWriteOutcome, AgentWritePolicy, Notice } from './text.ts';

const WORK = '--written-by';
const WORK_OPTIONS = { [WORK]: 'value', '--by': 'value', '--second': 'value' } as const;
const ALL_OPTIONS = {
  ...WRITE_OPTIONS,
  [WORK]: 'list',
  '--by': 'list',
  '--second': 'list',
} as const;
const VENDORS = Object.keys(PROVIDERS).join(', ');

/** The options before the first work, and those of each work from its `--written-by` on. */
function groupsOf(argv: readonly string[]) {
  const starts = argv.flatMap((argument, index) => (argument === WORK ? [index] : []));
  const works = starts.map((start, index) => argv.slice(start, starts[index + 1]));
  // What belongs to the whole command may stand anywhere.
  const isShared = (argument: string) => Object.hasOwn(WRITE_OPTIONS, argument);
  const part = (words: readonly string[], shared: boolean) =>
    words.filter(
      (word, index) => (isShared(word) || (index > 0 && isShared(words[index - 1]!))) === shared,
    );
  return {
    common: [...argv.slice(0, starts[0]), ...works.flatMap((words) => part(words, true))],
    works: works.map((words) => part(words, false)),
  };
}

function authorOf(name: string, config: EffectiveConfig): Pick<Reviewers, 'family' | 'model'> {
  if (/\s/u.test(name)) throw invalid(WORK, `${VENDORS}, or the name of a model of one of them`);
  const vendor = providerOf(name);
  if (vendor) return { family: vendor.family, model: null };
  // An effort says nothing about who wrote. It only finds the vendor of the model here.
  if (name.includes('/') && providerOf(name.split('/')[0]!)) {
    const { family, model } = readUnit(name + ':high', config, null, WORK);
    return { family, model };
  }
  const known = config.models.find(({ model }) => model === name);
  if (known) return { family: known.family, model: name };
  try {
    return { family: unitOf(WORK, `${name}:high`, config, 'subscription').family, model: name };
  } catch (error) {
    if (!(error instanceof CliRefusal)) throw error;
    throw invalid(WORK, `${VENDORS}, or the name of a model of one of them`);
  }
}

function worksOf(
  works: readonly (readonly string[])[],
  file: ConfigFile,
  config: EffectiveConfig,
  selection: Selection,
) {
  const payment = config.router.route === 'api-first' ? 'api' : 'subscription';
  type Work = Pick<Reviewers, 'family' | 'model'>;
  const unitsOf = (value: string, option: '--by' | '--second', author: Work): Unit[] => {
    const items = tokenItemsOf(value, option, `each of ${VENDORS} or <model>:<effort> once`);
    const role = option === '--second' ? secondRoleOf(file) : reviewRoleOf(file);
    const original = file.review?.writtenBy?.find(
      (entry) =>
        entry.role === role &&
        (author.model === null ? entry.family === author.family : entry.model === author.model),
    );
    const saved = savedProfiles(config, original?.profiles);
    const parsed = items.map((item) =>
      providerOf(item)
        ? null
        : checkChoice(
            readUnit(item, config, null, option),
            saved,
            null,
            payment,
            selection,
            option,
          ),
    );
    const named = parsed.filter((unit) => unit !== null);
    return items.map((item, i) => {
      const unit = parsed[i] ?? reviewerOf(file, item, author, option === '--second', named);
      if (!unit) throw invalid(option, `a model or one of ${VENDORS}`);
      return unit;
    });
  };
  const rows = works.map((words): Reviewers => {
    const options = parseOptions(words, WORK_OPTIONS);
    const second = options.value('--second');
    const author = authorOf(requiredValue(options, WORK), config);
    return {
      ...author,
      by: unitsOf(requiredValue(options, '--by'), '--by', author),
      second: second === undefined ? null : unitsOf(second, '--second', author),
    };
  });
  // A model can have the name of a family.
  const names = rows.map(({ family, model }) => JSON.stringify([family, model]));
  if (new Set(names).size < names.length) throw invalid(WORK, 'each author once');
  return rows;
}

const nameOf = ({ author }: Pairing) => author.model ?? authorLabel(author);

/** A list for a name that no work carries would never be used. */
const unknownModel = ({ family, model }: Reviewers, config: EffectiveConfig): Notice[] =>
  model === null ||
  priceEntry(bundledCatalog, model) !== null ||
  // The profile that an earlier call made for the same name proves nothing.
  config.models.some(
    (profile) => profile.model === model && !profile.id.startsWith(authorId(family)),
  )
    ? []
    : [{ check: true, text: `Temrax does not know the model ${model}. Is its name right?` }];

/** Who reviews what now, in the words of the table, and what a second review still needs. */
function noticesOf(
  file: ConfigFile,
  rowOf: (author: Author) => Reviewers | undefined,
  pairings: readonly Pairing[],
): readonly Notice[] {
  const [review, second] = [reviewRoleOf(file), secondRoleOf(file)];
  const said = pairings.flatMap((pairing): Notice[] => {
    const { agent, author, reviewer, fallback } = pairing;
    const row = rowOf(author);
    if (!row || !reviewer || (agent !== review && !(agent === second && row.second))) return [];
    const units = [reviewer, fallback].flatMap((unit) =>
      unit ? [`${unit.model}:${unit.effort}`] : [],
    );
    const kind = agent === second ? 'a second time ' : '';
    return [
      {
        check: false,
        text: `Work of ${nameOf(pairing)} is reviewed ${kind}by ${units.join(', then ')}.`,
      },
    ];
  });
  const hasTags = (file.review?.second?.tags?.length ?? 0) > 0;
  const isNew = !file.router?.assignments?.some(({ role }) => role === second);
  const [firsts, seconds] = [review, second].map((agent) =>
    pairings.filter((pairing) => pairing.agent === agent),
  ) as [Pairing[], Pairing[]];
  // A model without a line of its own has the reviewer of its family.
  const reviewerIn = (lines: readonly Pairing[], author: Author) =>
    (
      lines.find((line) => isDeepStrictEqual(line.author, author)) ??
      lines.find((line) => line.author.family === author.family && !line.author.model)
    )?.reviewer;
  // Each of the two lists can hold a model that the other one does not name.
  const onlySecond = seconds.filter(
    ({ author }) => !firsts.some((line) => isDeepStrictEqual(line.author, author)),
  );
  const twice = [...firsts, ...onlySecond].flatMap((pairing): Notice[] => {
    const { author } = pairing;
    const model = reviewerIn(firsts, author)?.model;
    const isAsked = rowOf(author) ?? rowOf({ ...author, model: null }) ?? author.named;
    return isAsked && model && model === reviewerIn(seconds, author)?.model
      ? [
          {
            check: true,
            text: `Both reviews of work of ${nameOf(pairing)} are by ${model}. Name another model with --second.`,
          },
        ]
      : [];
  });
  return [
    ...said,
    ...twice,
    ...(isNew && pairings.some(({ author }) => rowOf(author)?.second)
      ? [
          {
            check: false,
            text: 'Work of every other author gets its second review from the first of these lists.',
          },
        ]
      : []),
    ...(pairings.some(({ author }) => rowOf(author)?.second) && !hasTags
      ? [
          {
            check: false,
            text: `Nothing asks for a second review yet. ${SECOND_REVIEW.cause} ${SECOND_REVIEW.next}`,
          },
        ]
      : []),
  ];
}

export async function executeReviewAgents(
  argv: readonly string[],
  host: Host,
  policy: AgentWritePolicy = {},
): Promise<AgentWriteOutcome> {
  const optionsOnly = argv.filter((word) => word !== '--unchecked');
  const flagCount = argv.length - optionsOnly.length;
  if (flagCount > 1) throw new CliRefusal('invalid_option', 'option --unchecked is given twice');
  parseOptions(optionsOnly, ALL_OPTIONS);
  const { common, works } = groupsOf(optionsOnly);
  if (works.length === 0) throw new CliRefusal('missing_option', `option ${WORK} is required`);
  const beforeWork = common.find((word) => Object.hasOwn(WORK_OPTIONS, word));
  if (beforeWork !== undefined)
    throw new CliRefusal('invalid_option', `option ${beforeWork} must follow ${WORK}`);
  const options = parseOptions(common, WRITE_OPTIONS);
  return executeChangeAgents(
    options,
    host,
    (file, config) => {
      // This edits settings. It reads saved lists only, after the file fingerprint check.
      const selection: Selection = {
        lists: localLists(host),
        unchecked: flagCount === 1,
        messages: new Set(),
      };
      const rows = worksOf(works, file, config, selection);
      const { length } = file.review?.required ?? [];
      if (length === 0) {
        const writers = Object.values(PROVIDERS).flatMap(({ family, writer }) =>
          rows.some((row) => row.family === family) ? [writer] : [],
        );
        throw new CliRefusal(
          'role_unassigned',
          `No model reviews changes here yet. Turn that on first: temrax agents apply --setup ${(file.qa?.required.length ?? 0) > 0 ? 'review-and-qa' : 'review'} --writers ${writers.length > 0 ? (shellWord(writers.join(',')) ?? '<names>') : '<names>'}${file.review?.familyMode === 'single-family' ? ' --reviewers <model>:<effort>' : ''}. Nothing was written.`,
        );
      }
      if (length > 1)
        throw new CliRefusal(
          'agents_unsupported',
          'This file asks for more than one review agent, so name the reviewers by hand in review.writtenBy.',
        );
      if (reviewRoleOf(file) === secondRoleOf(file) && rows.some(({ second }) => second))
        throw new CliRefusal(
          'agents_unsupported',
          `The first review has the name ${secondRoleOf(file)} here, which a second one would need. Name the second one in review.second.role first. Nothing was written.`,
        );
      const rowOf = ({ family, model }: Author) =>
        rows.find((row) => row.family === family && row.model === model);
      return {
        next: withReviewers(file, rows),
        // A second review is asked about only where this call names it.
        isAuthor: (author, agent) => {
          const row = rowOf(author);
          return agent === reviewRoleOf(file)
            ? row !== undefined
            : agent === secondRoleOf(file) && !!row?.second;
        },
        option: '--by',
        named: ({ agent, writtenBy }) => {
          const row = writtenBy === null ? undefined : rowOf({ ...writtenBy, named: false });
          return (
            (agent === reviewRoleOf(file)
              ? row?.by
              : agent === secondRoleOf(file)
                ? row?.second
                : null) ?? []
          );
        },
        notices: ({ pairings }) => [
          ...[...selection.messages].map((text) => ({ check: false, text })),
          ...rows.flatMap((row) => unknownModel(row, config)),
          ...noticesOf(file, rowOf, pairings),
        ],
      };
    },
    policy,
  );
}

export async function reviewAgents(argv: readonly string[], host: Host): Promise<ExitCode> {
  const outcome = await executeReviewAgents(argv, host, { confirmed: true });
  if (outcome.status === 'saved') host.write(outcome.output);
  return EXIT.passed;
}
