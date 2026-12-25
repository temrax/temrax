# @temrax/stack-node

Node.js and TypeScript stack adapter for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/stack-node` inspects Node.js and TypeScript repositories for `temrax verify`. It supports Node's built-in test runner (`node --test`), Vitest and Playwright, plus optional static checks (`tsc`, Prettier and ESLint) resolved from committed lockfiles.

## Supported lockfiles

| Package manager | Lockfile            | Version |
| --------------- | ------------------- | ------- |
| npm             | `package-lock.json` | 3       |
| pnpm            | `pnpm-lock.yaml`    | 9       |

Planning reads the committed lockfile without installing dependencies. When tests run, Temrax verifies that the installed tool matches the lockfile before executing commands through the supervisor.

How it works inside: [`docs/packages/stack-node.md`](https://github.com/temrax/temrax/blob/main/docs/packages/stack-node.md).

Documentation: [Node stack design](https://github.com/temrax/temrax/blob/main/docs/design/stack-node.md) · [JavaScript & TypeScript setup](https://github.com/temrax/temrax/blob/main/docs/technologies/javascript.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
