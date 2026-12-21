import { createHash } from 'node:crypto';
import { reviewSettings, type EffectiveConfig } from '@temrax/core/config';
import { reviewedFiles, type ContentView } from '@temrax/review';
import type { ContractHead } from '@temrax/schema/verify';
import { canonicalJson, enforcingCovers } from '@temrax/verify';

// The package label routes a contract to its store. Scope, obligations, revision and
// authorization shape the order. Neither the PR title nor its evidence is an input.
export function reviewContent(
  view: ContentView,
  config: EffectiveConfig,
  role: string,
  contract: ContractHead,
  authored?: readonly string[] | null,
) {
  const { package: _label, ...order } = contract;
  const digest = createHash('sha256').update(canonicalJson(order)).digest('hex');
  const review = reviewSettings(config);
  const paths = review.required.find((entry) => entry.role === role)?.paths;
  const all =
    !paths ||
    paths === 'repository' ||
    (review.second.role === role && contract.risks.some((tag) => review.second.tags.includes(tag)));
  const changes = view.changes.map((change) => change.path);
  const changed = new Set(authored);
  const selected = authored
    ? changes.filter(
        (path) =>
          changed.has(path) ||
          (path.endsWith('/') && authored.some((item) => item.startsWith(path))),
      )
    : changes;
  const judged = all
    ? selected
    : selected.filter((path) =>
        paths.some(
          (prefix) =>
            enforcingCovers(prefix, path) || (path.endsWith('/') && prefix.startsWith(path)),
        ),
      );
  return reviewedFiles(view, judged, selected, digest);
}
