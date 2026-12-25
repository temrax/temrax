# @temrax/keeper-win32-x64

Windows `x64` process helper for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

npm installs this optional platform package automatically on Windows `x64`. It carries `keeper.py` and the official embeddable CPython runtime for Windows `x64` so [`@temrax/supervisor`](https://www.npmjs.com/package/@temrax/supervisor) can run test and client commands inside Windows Job Objects without shipping a custom native Windows binary.

The supervisor checks the SHA-256 digest of `keeper.py` and every runtime file before starting the helper.

## Developing from a Git checkout

A Git checkout includes `keeper.py` without the downloaded runtime files. Run the following command from the repository root to populate `runtime/`:

```sh
node scripts/keeper-runtime.ts install [--cache <absolute folder>]
```

How it works inside: [`docs/packages/keeper-win32-x64.md`](https://github.com/temrax/temrax/blob/main/docs/packages/keeper-win32-x64.md).

Documentation: [Windows job containment](https://github.com/temrax/temrax/blob/main/docs/delivery/windows-job-containment.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
