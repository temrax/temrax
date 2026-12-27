For contributors and integrators reading `@temrax/keeper-win32-x64` internals. Most users install [`temrax`](../../packages/cli/README.md).

# Windows keeper on the CPython embeddable runtime

The platform package of the Windows supervisor for x64 (record 0017, amendment of 2026-12-06). It
carries `keeper.py`, the supervisor's keeper, and under `runtime/` the files of the official
CPython embeddable distribution for Windows x64, unchanged and signed by their publisher. Temrax
ships no native binary of its own on Windows: the only executable images are the runtime's.

The package never attests itself. The supervisor pins the archive, every runtime file and
`keeper.py` by SHA-256 (`packages/supervisor/src/windows/runtime-pin.ts`) and refuses any other
file.

## The runtime in a checkout

A Git checkout carries `keeper.py`, not the runtime. One explicit step puts the pinned runtime into
`runtime/`:

```sh
node scripts/keeper-runtime.ts install [--cache <absolute folder>]
```

It and the release's pack step, which runs the same install, are the only steps that download the
runtime. It reads the archive from `--cache` when its digest
is the pinned one, or else downloads it from python.org and keeps it there; a cached archive with
another digest is refused, never replaced. It checks the archive's digest, reads the archive in
memory, checks every entry against the pinned names and digests, writes them into a temporary
sibling folder and renames that folder to `runtime/`. Run again, it leaves a folder that holds
exactly the pinned files as it is, and refuses one that differs, naming the files; remove it and
run the step again. No job path downloads or builds the runtime.

## In a release

The package is part of the release set as the supervisor's optional dependency; npm installs it on
Windows x64 only. `node scripts/release.ts pack` puts the pinned runtime into `runtime/` with the
same install, copies the licence files to `dist/`, and checks every runtime file and `keeper.py`
against the pins, before packing and again in the packed tarball. The release workflows prove that
a clean install of the tarballs starts the keeper ([releasing](../delivery/releasing.md)).

## Size

The CPython 3.15.3 archive is 13.7 MB. The package keeps 33 unchanged files (17,052,637 bytes) after leaving out OpenSSL and SQLite.
