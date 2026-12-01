# 0 A.D. 0.27.0 engine builds

Builds the Pyrogenesis engine of **0 A.D. 0.27.0** in Debian 13 `trixie` and
publishes a relocatable `tar.xz` per variant. Game data is not downloaded or
shipped; the engine expects the matching 0.27.0 data tree.

## Triggering

Actions → **0 A.D. 0.27.0 engine** → *Run workflow* → pick `variant`:

| input | what is built |
| --- | --- |
| `baseline` | Upstream Premake defaults (`-O3`, PCH, symbols, hardening). |
| `native` | Engine and bundled libraries with `-O3 -march=alderlake -mtune=alderlake` (plus `-fPIC`, needed by the shared Collada library). Premake's `--minimal-flags` stops it appending its own optimisation, `-g` and hardening flags after ours. |
| `lto` | `native` plus LTO for the engine only (`--with-lto`). SpiderMonkey/NVTT/FCollada are deliberately **not** built with LTO: SpiderMonkey ships a Rust static library, cross-language LTO there is fragile, and only the C++ engine benefits. |
| `all` | Matrix run of `baseline`, `native` and `lto`. |

`native`/`lto` binaries are tuned for Alder Lake-N (AVX2, no AVX-512) and
will not run on older CPUs; `baseline` is generic x86-64.
`native`/`lto` use Premake's `--minimal-flags`, so they also drop upstream's
`-g`, `-fstack-protector-all` and `-fno-omit-frame-pointer`. That is
intentional for a benchmark build; the baseline keeps upstream's flags.

Atlas and the test suite are disabled to save time. The bundled SpiderMonkey
debug configuration is also skipped, which roughly halves its build time and
mirrors Debian's `disable-spidermonkey-debug-build.patch`; pass
`--spidermonkey-debug` to `build.sh` to build it too.

Each run downloads
`https://releases.wildfiregames.com/0ad-0.27.0-unix-build.tar.xz` and verifies
its SHA-256 (`aa94857009750d5f61dbf016bc150e3bdcbdb3acdfc8ad20b73ab8b43e9a1ba6`)
before doing anything else. ccache is cached between runs.

## Artifact and installation

Download `zeroad-engine-<variant>` from the workflow run. It contains:

- `pyrogenesis` (release executable, `$ORIGIN` rpath)
- every shared library from the build that is not in Debian trixie, currently
  `libmozjs115-release.so`, `libCollada.so` (loaded with `dlopen`) and the
  `libnv*.so` set
- `MANIFEST.txt` with variant, compiler, flags, source URL/checksum and `ldd`
  output

Extract it so that `pyrogenesis` and the `.so` files sit directly in the
directory whose sibling is the 0.27.0 `data/` directory. With the official
unix data tarball that directory is `binaries/system` (next to `binaries/data`):

```sh
tar -xJf zeroad-engine-native-linux-x86_64.tar.xz --strip-components=1 \
    -C /path/to/0ad/binaries/system
cd /path/to/0ad/binaries/system
./pyrogenesis
```

`--strip-components=1` drops the archive's top-level directory. The bundled
libraries are found through the executable's `$ORIGIN`, so no `LD_LIBRARY_PATH`
is needed. Remaining dependencies are ordinary Debian trixie packages (SDL2,
OpenAL, ICU, curl, etc.).

## Local use

```sh
# Print every step and the final flags; no download, no build:
bash ports/zeroad/build.sh --variant baseline --dry-run

# Real build on a Debian trixie machine:
bash ports/zeroad/build.sh --install-deps        # as root, once
bash ports/zeroad/build.sh --variant native --jobs "$(nproc)"
```

`build.sh` must run as a normal user: `update-workspaces.sh` refuses root.
