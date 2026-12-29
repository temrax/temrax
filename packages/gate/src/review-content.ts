import { createHash } from 'node:crypto';
import { operationSettings, reviewSettings, type EffectiveConfig } from '@temrax/core/config';
import { reviewedFiles, type ContentView } from '@temrax/review';
import type { ContractHead } from '@temrax/schema/verify';
import { canonicalJson, enforcingCovers } from '@temrax/verify';

export function isRiskReview(config: EffectiveConfig, role: string, contract: ContractHead) {
  const { second } = reviewSettings(config);
  return second.role === role && contract.risks.some((tag) => second.tags.includes(tag));
}

// The package label routes a contract to its store. Scope, obligations, revision and
// authorization shape the order. Neither the PR title nor its evidence is an input.
export function reviewContent(
  view: ContentView,
  config: EffectiveConfig,
  role: string,
  contract: ContractHead,
  authored?: readonly string[] | null,
  bound?: { readonly criteria: string; readonly request: boolean },
) {
  const { package: _label, ...order } = contract;
  const digest = createHash('sha256').update(canonicalJson(order)).digest('hex');
  const paths = reviewSettings(config).required.find((entry) => entry.role === role)?.paths;
  const all = !paths || paths === 'repository' || isRiskReview(config, role, contract);
  const changes = view.changes.map((change) => change.path);
  const changed = new Set(authored);
  const selected = authored
    ? changes.filter(
        (path) =>
          changed.has(path) ||
          (path.endsWith('/') && authored.some((item) => enforcingCovers(path, item))),
      )
    : changes;
  const judged = all
    ? selected
    : selected.filter((path) =>
        paths.some(
          (prefix) =>
            enforcingCovers(prefix, path) || (path.endsWith('/') && enforcingCovers(path, prefix)),
        ),
      );
  const files = reviewedFiles(view, judged, selected, digest);
  if (!bound || operationSettings(config).mode !== 'single-user') return files;
  // The order also links replacement PRs for charging. It must stay unchanged.
  const rules = createHash('sha256')
    .update(
      canonicalJson({
        rules: view.rules,
        criteria: bound.criteria,
        request: bound.request,
      }),
    )
    .digest('hex');
  return { ...files, rules };
}
