import { eventLine, pseudonym } from './event-line.ts';
import {
  checkRecord,
  exactObject,
  gitId,
  numberedVersion,
  recordSource,
  repositoryName,
} from './record-source.ts';
import { isCountToken, isUtcTimestamp, readJsonObject } from './record.ts';

/** A first-parent landing supplied by the collector, independent of any gate read. */
export const gitMergeSource = recordSource(
  'git-merge',
  'git-1',
  (record, frame) => {
    const { document, numberToken } = readJsonObject(record, 4096);
    exactObject(document, 'delivery repository pullRequest commit tree base mergedAt');
    const { delivery, repository, pullRequest, commit, tree, base, mergedAt } = document;
    checkRecord(
      typeof delivery === 'string' &&
        delivery === frame.telemetry.context.delivery &&
        typeof pullRequest === 'number' &&
        pullRequest > 0 &&
        isCountToken(numberToken(document, 'pullRequest')) &&
        typeof commit === 'string' &&
        gitId.test(commit) &&
        typeof tree === 'string' &&
        gitId.test(tree) &&
        isUtcTimestamp(mergedAt),
    );
    checkRecord(
      repository === null || (typeof repository === 'string' && repositoryName.test(repository)),
    );
    checkRecord(base === null || (typeof base === 'string' && gitId.test(base)));
    return [
      eventLine(
        frame,
        'merge',
        'landing',
        {
          delivery,
          commit,
          tree,
          pullRequest,
          base: base?.length === commit.length ? base : null,
          repository: repository === null ? null : pseudonym('repository', repository),
        },
        mergedAt,
      ),
    ];
  },
  (record) => numberedVersion(record) ?? 'git-1',
);
