# @temrax/ci-github-actions

GitHub Actions CI adapter for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/ci-github-actions` dispatches verification steps to a configured GitHub Actions workflow, matches the resulting run by nonce and collects each shard's results and artifacts through the GitHub CLI (`gh`).

## Programmatic use

```ts
import { actionsApi, ghCommand, githubActionsCi } from '@temrax/ci-github-actions';

const api = actionsApi('owner/name', ghCommand());
const ci = githubActionsCi(
  { repository: 'owner/name', workflow: 'temrax-verify.yml', ref: 'main', shards: 4 },
  api,
);
const record = await ci.dispatch(head, stepIds);
const collection = await ci.collect(record, evidenceStore);
```

- `actionsApi(repository, runner)`: performs the GitHub API requests through `gh api --hostname github.com`.
- `ghCommand(options?)`: runs `gh` directly without a shell and with interactive prompts disabled.
- `githubActionsCi(binding, api, options?)`: splits verification steps across shards (`dealShards`), dispatches the workflow on `refs/heads/<branch>` and collects completed shard artifacts.
- `readArchive(bytes, limits?)`: reads artifact ZIP archives in memory with CRC-32 and size limits.
- `artifactEvidenceStore(folder)` / `writeShardResult(folder, text)`: writes shard evidence and `manifest.json` inside a CI job (`npx --no-install temrax verify --ci-shard --ci-out temrax-ci-artifact`).
- `renderWorkflow({ runner, shards, node, services? })`: generates the workflow YAML template for sharded verification runs.

How it works inside: [`docs/packages/ci-github-actions.md`](https://github.com/temrax/temrax/blob/main/docs/packages/ci-github-actions.md).

Documentation: [GitHub Actions CI design](https://github.com/temrax/temrax/blob/main/docs/design/ci-github-actions.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
