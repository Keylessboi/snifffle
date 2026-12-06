#!/usr/bin/env bash
#
# Build the 0 A.D. 0.27.0 "pyrogenesis" engine on Debian trixie, in one of
# three variants, and package the executable with the shared libraries it
# needs that are not part of Debian.
#
# Usage:
#   bash ports/zeroad/build.sh --variant baseline --dry-run
#   bash ports/zeroad/build.sh --variant native --jobs "$(nproc)"
#   bash ports/zeroad/build.sh --install-deps          # root, Debian only
#
# The dry run prints every command (download, checksum, configure, make,
# packaging) and the final compiler flags without touching the network or
# building anything.

set -euo pipefail

readonly VERSION="0.27.0"
readonly SOURCE_URL="https://releases.wildfiregames.com/0ad-${VERSION}-unix-build.tar.xz"
# Official checksum: https://releases.wildfiregames.com/0ad-0.27.0-unix-build.tar.xz.sha256sum
readonly SOURCE_SHA256="aa94857009750d5f61dbf016bc150e3bdcbdb3acdfc8ad20b73ab8b43e9a1ba6"
readonly SOURCE_BASENAME="0ad-${VERSION}-unix-build.tar.xz"
readonly SOURCE_DIRNAME="0ad-${VERSION}"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
readonly REPO_ROOT

# Packages mirror Debian's 0ad 0.27 Build-Depends, minus wxWidgets (Atlas is
# disabled) and cxxtest (we build the bundled copy), plus the toolchain.
#
# SpiderMonkey 115's configure requires llvm-objdump (the Debian "llvm"
# metapackage, not just binutils) and m4, neither of which build-essential
# pulls in. autoconf/automake are part of Debian's 0ad Build-Depends and cover
# Mozilla's configure-regeneration path, which also needs the perl they bring.
readonly APT_PACKAGES=(
	autoconf
	automake
	build-essential
	ca-certificates
	ccache
	cmake
	curl
	file
	git
	libboost-dev
	libboost-filesystem-dev
	libcurl4-gnutls-dev
	libenet-dev
	libfmt-dev
	libfreetype-dev
	libgl-dev
	libgloox-dev
	libicu-dev
	libminiupnpc-dev
	libogg-dev
	libopenal-dev
	libpng-dev
	libsdl2-dev
	libsodium-dev
	libvorbis-dev
	libxcursor-dev
	libxml2-dev
	llvm
	m4
	patch
	pkgconf
	python3
	rustc
	cargo
	tzdata
	xz-utils
	zlib1g-dev
)

VARIANT=""
JOBS="$(nproc)"
WORKDIR=""
OUTPUT_DIR="${REPO_ROOT}/dist"
DRY_RUN=0
INSTALL_DEPS=0
SPIDERMONKEY_DEBUG=0
ENGINE_PATCH=""
ENGINE_PATCH_SHA256="none"

log() {
	printf '==> %s\n' "$*" >&2
}

die() {
	printf 'ERROR: %s\n' "$*" >&2
	exit 1
}

usage() {
	cat <<EOF
Usage: bash ports/zeroad/build.sh --variant <baseline|native|lto> [options]

Options:
  --variant NAME        baseline, native or lto (required unless --install-deps)
  --jobs N              parallel jobs (default: $(nproc))
  --workdir DIR         scratch directory (default: build/zeroad-${VERSION}-<variant>)
  --output-dir DIR      where the tar.xz is written (default: ${OUTPUT_DIR})
  --dry-run             print every step and the final flags, do nothing
  --install-deps        install the Debian trixie build dependencies (root)
  --engine-patch FILE   apply a source patch (-p1, from the source root) first
  --spidermonkey-debug  also build SpiderMonkey's debug configuration (slow)
  -h, --help            this help

Variants:
  baseline  upstream Premake flags (-O3, PCH, symbols, hardening)
  native    -O3 -march=alderlake -mtune=alderlake for the engine and bundled libs
  lto       native plus -flto for the engine only (see ports/zeroad/README.md)
EOF
}

run() {
	printf '+'
	printf ' %q' "$@"
	printf '\n'
	if [ "$DRY_RUN" -eq 0 ]; then
		"$@"
	fi
}

run_in() {
	local dir="$1"
	shift
	printf '+ (cd %q &&' "$dir"
	printf ' %q' "$@"
	printf ')\n'
	if [ "$DRY_RUN" -eq 0 ]; then
		( cd "$dir" && "$@" )
	fi
}

install_deps() {
	[ "$(id -u)" -eq 0 ] || [ "$DRY_RUN" -eq 1 ] || die "--install-deps must run as root"
	log "Installing Debian trixie build dependencies"
	run env DEBIAN_FRONTEND=noninteractive apt-get update
	run env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${APT_PACKAGES[@]}"
}

set_variant() {
	case "$VARIANT" in
		baseline)
			# Upstream Premake defaults: -O3, PCH, -g, fortify/stack-protector.
			OPT_FLAGS=""
			PREMAKE_ARGS=(--without-atlas --without-tests)
			FLAGS_DESCRIPTION="upstream Premake defaults (-O3, PCH, symbols, hardening; Atlas and tests disabled)"
			;;
		native)
			OPT_FLAGS="-O3 -march=alderlake -mtune=alderlake"
			# --minimal-flags keeps Premake from appending its own
			# optimisation/symbol/hardening flags after ours.
			PREMAKE_ARGS=(--without-atlas --without-tests --minimal-flags)
			FLAGS_DESCRIPTION="-O3 -march=alderlake -mtune=alderlake (Premake --minimal-flags)"
			;;
		lto)
			OPT_FLAGS="-O3 -march=alderlake -mtune=alderlake"
			PREMAKE_ARGS=(--without-atlas --without-tests --minimal-flags --with-lto)
			FLAGS_DESCRIPTION="-O3 -march=alderlake -mtune=alderlake + -flto for the engine only (Premake --minimal-flags --with-lto)"
			;;
		*)
			die "unknown variant '${VARIANT}' (use baseline, native or lto)"
			;;
	esac

	# Bundled libraries (SpiderMonkey, NVTT, FCollada) get the same
	# optimisation and -march, but never -flto: LTO is deliberately
	# engine-only (see README.md).
	LIB_CFLAGS="$OPT_FLAGS"
	ENGINE_CFLAGS="$OPT_FLAGS"
	ENGINE_CXXFLAGS="$OPT_FLAGS"
	if [ "$VARIANT" != "baseline" ]; then
		# --minimal-flags also drops the -fPIC that the shared Collada
		# library needs, and the PCH flag ccache needs. Add both back.
		ENGINE_CFLAGS="${ENGINE_CFLAGS} -fPIC"
		ENGINE_CXXFLAGS="${ENGINE_CXXFLAGS} -fPIC -fpch-preprocess"
	fi
}

print_summary() {
	log "0 A.D. ${VERSION} engine build"
	log "variant:      ${VARIANT}"
	log "source:       ${SOURCE_URL}"
	log "sha256:       ${SOURCE_SHA256}"
	log "engine CFLAGS:   ${ENGINE_CFLAGS:-<upstream defaults>}"
	log "engine CXXFLAGS: ${ENGINE_CXXFLAGS:-<upstream defaults>}"
	log "library CFLAGS:  ${LIB_CFLAGS:-<upstream defaults>}"
	log "premake args:    ${PREMAKE_ARGS[*]}"
	log "make target:     pyrogenesis (config=release, -j${JOBS})"
	log "artifact:        ${OUTPUT_DIR}/${ARTIFACT_NAME}.tar.xz"
	log "flags:           ${FLAGS_DESCRIPTION}"
}

# The 0.27.0 tarball predates an upstream fix that adds <cstring> to
# KeyName.cpp; GCC 14 in trixie no longer pulls it in transitively. This is
# Debian's add-missing-header-in-KeyName.patch.
apply_source_fixes() {
	local keyname="$1"
	if [ "$DRY_RUN" -eq 1 ]; then
		printf '+ # add missing #include <cstring> to %q (GCC 14)\n' "$keyname"
		return 0
	fi
	if grep -q '^#include <cstring>$' "$keyname"; then
		log "KeyName.cpp already has <cstring>"
		return 0
	fi
	log "Adding missing <cstring> include to KeyName.cpp (GCC 14)"
	sed -i '/^#include <algorithm>$/a #include <cstring>' "$keyname"
	grep -q '^#include <cstring>$' "$keyname" || die "failed to patch ${keyname}"
}

# Remove SpiderMonkey's debug build to halve build time and disk use. The
# engine is built with config=release and only needs the release library.
# This mirrors Debian's disable-spidermonkey-debug-build.patch. The tarball is
# pinned by SHA-256, so the anchors below cannot drift.
skip_spidermonkey_debug() {
	local build_sh="$1"
	if [ "$DRY_RUN" -eq 1 ]; then
		printf '+ python3 - %q <<PY  # drop debug build, include-debug and debug .so copy\n' "$build_sh"
		return 0
	fi
	if ! grep -q 'BUILD_DIR="build-debug"' "$build_sh"; then
		log "SpiderMonkey debug build is already disabled"
		return 0
	fi
	log "Patching SpiderMonkey build.sh to skip the debug configuration"
	python3 - "$build_sh" <<'PY'
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    text = handle.read()

def remove(old, replacement="", label=""):
    global text
    if old not in text:
        sys.exit(f"cannot patch SpiderMonkey build.sh: block not found ({label})")
    text = text.replace(old, replacement, 1)

remove(
    '\t# Build\n\t# Debug (broken on FreeBSD)\n'
    '\tif [ "${OS}" != "FreeBSD" ]; then\n'
    '\t\tMOZCONFIG="$(pwd)/../mozconfig" \\\n'
    '\t\tMOZCONFIG_OPTIONS="${CONF_OPTS} \\\n'
    '\t\t\t--enable-debug \\\n'
    '\t\t\t--disable-optimize \\\n'
    '\t\t\t--enable-gczeal" \\\n'
    '\t\tBUILD_DIR="build-debug" \\\n'
    '\t\t\t./mach build "${JOBS}"\n'
    '\tfi\n',
    '\t# Build\n',
    "debug build",
)
remove(
    'if [ "${OS}" != "FreeBSD" ]; then\n'
    '\tmkdir include-debug\n'
    '\tcp -R -L "${FOLDER}"/build-debug/dist/include/* include-debug/\n'
    'fi\n',
    "",
    "include-debug",
)
remove(
    '\tif [ "${OS}" != "FreeBSD" ]; then\n'
    '\t\tcp -L "${FOLDER}/build-${DEB}/js/src/build/${LIB_PREFIX}${LIB_NAME}-${DEB}${LIB_SUFFIX}" "lib/${LIB_PREFIX}${LIB_NAME}-${DEB}${LIB_SUFFIX}"\n'
    '\tfi\n',
    "",
    "debug shared library",
)

with open(path, "w", encoding="utf-8") as handle:
    handle.write(text)
PY
	run sh -n "$build_sh"
}

collect_runtime_libs() {
	local ldd_output="$1"
	printf '%s\n' "$ldd_output" | awk '
		/=>/ { if ($3 ~ /^\//) print $3 }
		!/=>/ { if ($1 ~ /^\//) print $1 }
	' | sort -u
}

write_manifest() {
	local manifest="$1"
	local bin="$2"
	local ldd_output="$3"
	local compiler
	compiler="$(gcc --version | head -n 1)"
	{
		echo "variant: ${VARIANT}"
		echo "version: ${VERSION}"
		echo "source_url: ${SOURCE_URL}"
		echo "source_sha256: ${SOURCE_SHA256}"
		echo "compiler: ${compiler}"
		echo "cxx_compiler: $(g++ --version | head -n 1)"
		echo "engine_cflags: ${ENGINE_CFLAGS:-<upstream Premake defaults>}"
		echo "engine_cxxflags: ${ENGINE_CXXFLAGS:-<upstream Premake defaults>}"
		echo "library_cflags: ${LIB_CFLAGS:-<upstream defaults>}"
		echo "premake_args: ${PREMAKE_ARGS[*]}"
		echo "description: ${FLAGS_DESCRIPTION}"
		echo "engine_patch_sha256: ${ENGINE_PATCH_SHA256}"
		if [ "$VARIANT" = "lto" ]; then
			echo "lto: engine only; SpiderMonkey and the bundled libraries are built without -flto"
		else
			echo "lto: no"
		fi
		echo "binary: $(basename "$bin")"
		echo "rpath: \$(ORIGIN)"
		echo "dlopen_libs: libCollada.so"
		echo
		echo "ldd:"
		printf '%s\n' "$ldd_output"
	} >"$manifest"
}

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------

while [ "$#" -gt 0 ]; do
	case "$1" in
		--variant)
			[ "$#" -ge 2 ] || die "--variant needs a value"
			VARIANT="$2"
			shift 2
			;;
		--variant=*)
			VARIANT="${1#*=}"
			shift
			;;
		--jobs)
			[ "$#" -ge 2 ] || die "--jobs needs a value"
			JOBS="$2"
			shift 2
			;;
		--jobs=*)
			JOBS="${1#*=}"
			shift
			;;
		--workdir)
			[ "$#" -ge 2 ] || die "--workdir needs a value"
			WORKDIR="$2"
			shift 2
			;;
		--workdir=*)
			WORKDIR="${1#*=}"
			shift
			;;
		--output-dir)
			[ "$#" -ge 2 ] || die "--output-dir needs a value"
			OUTPUT_DIR="$2"
			shift 2
			;;
		--output-dir=*)
			OUTPUT_DIR="${1#*=}"
			shift
			;;
		--dry-run)
			DRY_RUN=1
			shift
			;;
		--install-deps)
			INSTALL_DEPS=1
			shift
			;;
		--engine-patch)
			[ "$#" -ge 2 ] || die "--engine-patch needs a value"
			ENGINE_PATCH="$2"
			shift 2
			;;
		--engine-patch=*)
			ENGINE_PATCH="${1#*=}"
			shift
			;;
		--spidermonkey-debug)
			SPIDERMONKEY_DEBUG=1
			shift
			;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			die "unknown option '$1' (try --help)"
			;;
	esac
done

if [ "$INSTALL_DEPS" -eq 1 ]; then
	install_deps
	exit 0
fi

[ -n "$VARIANT" ] || die "--variant is required (baseline, native or lto)"
[[ "$JOBS" =~ ^[1-9][0-9]*$ ]] || die "--jobs must be a positive integer"

set_variant

# A per-variant default avoids reusing objects and .already-built markers
# when several variants are built locally from one checkout.
WORKDIR="${WORKDIR:-${REPO_ROOT}/build/zeroad-${VERSION}-${VARIANT}}"
WORKDIR="$(realpath -m -- "$WORKDIR")"
OUTPUT_DIR="$(realpath -m -- "$OUTPUT_DIR")"

ARTIFACT_NAME="zeroad-engine-${VERSION}-${VARIANT}-linux-x86_64"
SOURCE_TARBALL="${WORKDIR}/${SOURCE_BASENAME}"
SOURCE_DIR="${WORKDIR}/${SOURCE_DIRNAME}"
PACKAGE_ROOT="${WORKDIR}/package"

if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -eq 0 ]; then
	die "refusing to build as root: build/workspaces/update-workspaces.sh rejects it; run as an unprivileged user"
fi

print_summary

# ---------------------------------------------------------------------------
# Toolchain: use ccache transparently, including from Premake and SpiderMonkey
# ---------------------------------------------------------------------------

AR_TOOL="ar"
RANLIB_TOOL="ranlib"
if command -v gcc-ar >/dev/null 2>&1; then
	AR_TOOL="gcc-ar"
	RANLIB_TOOL="gcc-ranlib"
fi

CCACHE_BIN="$(command -v ccache || true)"
if [ -n "$CCACHE_BIN" ]; then
	WRAPDIR="${WORKDIR}/ccache-bin"
	CC="${WRAPDIR}/gcc"
	CXX="${WRAPDIR}/g++"
	CC_VARS=("CC=${CC}" "CXX=${CXX}")
	# gcc-ar keeps the LTO plugin available for the engine's static archives.
	MAKE_VARS=("${CC_VARS[@]}" "AR=${AR_TOOL}" "RANLIB=${RANLIB_TOOL}")
	log "ccache: ${CCACHE_BIN} (cache: ${CCACHE_DIR:-default})"
else
	CC="gcc"
	CXX="g++"
	CC_VARS=("CC=${CC}" "CXX=${CXX}")
	MAKE_VARS=("${CC_VARS[@]}" "AR=${AR_TOOL}" "RANLIB=${RANLIB_TOOL}")
	log "ccache not found, building without it"
fi

run mkdir -p "$WORKDIR" "$OUTPUT_DIR" "$PACKAGE_ROOT"
if [ -n "$CCACHE_BIN" ]; then
	run mkdir -p "$WRAPDIR"
	run ln -sfn "$CCACHE_BIN" "${WRAPDIR}/gcc"
	run ln -sfn "$CCACHE_BIN" "${WRAPDIR}/g++"
	run ln -sfn "$CCACHE_BIN" "${WRAPDIR}/cc"
	run ln -sfn "$CCACHE_BIN" "${WRAPDIR}/c++"
fi

# ---------------------------------------------------------------------------
# Source download and verification
# ---------------------------------------------------------------------------

if [ -f "$SOURCE_TARBALL" ]; then
	log "Using cached source tarball ${SOURCE_TARBALL}"
else
	log "Downloading ${SOURCE_URL}"
	run curl -fL --retry 3 --retry-delay 5 -o "$SOURCE_TARBALL" "$SOURCE_URL"
fi

log "Verifying SHA-256 of ${SOURCE_TARBALL}"
printf '+ printf %q | sha256sum -c -\n' "${SOURCE_SHA256}  ${SOURCE_TARBALL}"
if [ "$DRY_RUN" -eq 0 ]; then
	printf '%s  %s\n' "$SOURCE_SHA256" "$SOURCE_TARBALL" | sha256sum -c -
fi

if [ -d "$SOURCE_DIR" ]; then
	[ -f "$SOURCE_DIR/build/workspaces/update-workspaces.sh" ] ||
		die "incomplete source tree at ${SOURCE_DIR}; remove ${WORKDIR} and retry"
	log "Using existing source tree ${SOURCE_DIR}"
else
	log "Extracting source"
	run_in "$WORKDIR" tar -xJf "$SOURCE_TARBALL"
fi

apply_source_fixes "${SOURCE_DIR}/source/ps/KeyName.cpp"

# A source patch (paths relative to the 0ad-0.27.0 source root, as made by
# `git diff` or `diff -ru a/ b/`) is applied after the fixes above.
if [ -n "$ENGINE_PATCH" ]; then
	ENGINE_PATCH="$(realpath -- "$ENGINE_PATCH")" || die "engine patch not found"
	ENGINE_PATCH_SHA256="$(sha256sum "$ENGINE_PATCH" | cut -d' ' -f1)"
	log "Applying engine patch ${ENGINE_PATCH} (sha256 ${ENGINE_PATCH_SHA256})"
	run_in "$SOURCE_DIR" patch -p1 --forward --batch -i "$ENGINE_PATCH"
fi

if [ "$SPIDERMONKEY_DEBUG" -eq 0 ]; then
	skip_spidermonkey_debug "${SOURCE_DIR}/libraries/source/spidermonkey/build.sh"
else
	log "Building SpiderMonkey debug configuration as well (--spidermonkey-debug)"
fi

# ---------------------------------------------------------------------------
# Bundled libraries (premake, cxxtest, FCollada, NVTT, SpiderMonkey)
# ---------------------------------------------------------------------------

if [ "$VARIANT" != "baseline" ]; then
	# Premake is a host tool that runs during the build: never compile it with
	# -march=alderlake, or it may SIGILL on the CI runner's CPU.
	log "Building premake host tool with generic flags"
	run env CFLAGS= CXXFLAGS= JOBS="-j${JOBS}" \
		"${SOURCE_DIR}/libraries/source/premake-core/build.sh"
fi

log "Building bundled source libraries"
run env \
	CFLAGS="$LIB_CFLAGS" \
	CXXFLAGS="$LIB_CFLAGS" \
	"${CC_VARS[@]}" \
	JOBS="-j${JOBS}" \
	"${SOURCE_DIR}/libraries/build-source-libs.sh"

# ---------------------------------------------------------------------------
# Workspace generation and engine build
# ---------------------------------------------------------------------------

log "Generating makefiles"
run_in "$SOURCE_DIR/build/workspaces" env \
	CFLAGS="$ENGINE_CFLAGS" \
	CXXFLAGS="$ENGINE_CXXFLAGS" \
	"${MAKE_VARS[@]}" \
	./update-workspaces.sh "${PREMAKE_ARGS[@]}"

log "Building pyrogenesis"
run_in "$SOURCE_DIR/build/workspaces/gcc" env \
	CFLAGS="$ENGINE_CFLAGS" \
	CXXFLAGS="$ENGINE_CXXFLAGS" \
	"${MAKE_VARS[@]}" \
	make -j"$JOBS" config=release pyrogenesis

# ---------------------------------------------------------------------------
# Packaging: executable plus every non-Debian shared library it loads
# ---------------------------------------------------------------------------

BIN_DIR="${SOURCE_DIR}/binaries/system"
BIN="${BIN_DIR}/pyrogenesis"

if [ "$DRY_RUN" -eq 0 ]; then
	[ -x "$BIN" ] || die "expected executable ${BIN} was not produced"
fi

log "Collecting runtime dependencies"
LDD_OUTPUT=""
if [ "$DRY_RUN" -eq 0 ]; then
	LDD_OUTPUT="$(cd "$BIN_DIR" && ldd ./pyrogenesis)"
	if printf '%s\n' "$LDD_OUTPUT" | grep -q 'not found'; then
		printf '%s\n' "$LDD_OUTPUT" >&2
		die "pyrogenesis has unresolved shared libraries"
	fi
else
	printf '+ (cd %q && ldd ./pyrogenesis)\n' "$BIN_DIR"
fi

ARTIFACT_DIR="${PACKAGE_ROOT}/${ARTIFACT_NAME}"
run rm -rf "$ARTIFACT_DIR"
run mkdir -p "$ARTIFACT_DIR"
run cp -L "$BIN" "${ARTIFACT_DIR}/pyrogenesis"

# Collada is dlopen()ed at runtime, so ldd does not list it.
COLLADA_LIB="${BIN_DIR}/libCollada.so"
if [ "$DRY_RUN" -eq 0 ]; then
	[ -e "$COLLADA_LIB" ] || die "expected runtime library ${COLLADA_LIB} was not produced"
	log "Bundling $(basename "$COLLADA_LIB")"
	cp -L "$COLLADA_LIB" "${ARTIFACT_DIR}/"
	while IFS= read -r lib; do
		case "$lib" in
			"$WORKDIR"/*)
				log "Bundling $(basename "$lib")"
				cp -L "$lib" "${ARTIFACT_DIR}/"
				;;
			*)
				: # provided by Debian trixie, do not bundle
				;;
		esac
	done < <(collect_runtime_libs "$LDD_OUTPUT")
else
	printf '+ cp -L %q %q  # dlopen()ed by the engine, not in ldd\n' "$COLLADA_LIB" "$ARTIFACT_DIR/"
	printf '+ # copy every ldd dependency under %q into the archive\n' "$WORKDIR"
fi

log "Writing MANIFEST.txt"
if [ "$DRY_RUN" -eq 0 ]; then
	write_manifest "${ARTIFACT_DIR}/MANIFEST.txt" "$BIN" "$LDD_OUTPUT"
else
	printf '+ # MANIFEST.txt: variant, compiler, flags, source checksum, ldd output\n'
fi

log "Creating ${OUTPUT_DIR}/${ARTIFACT_NAME}.tar.xz"
run tar -C "$PACKAGE_ROOT" -cJf "${OUTPUT_DIR}/${ARTIFACT_NAME}.tar.xz" "$ARTIFACT_NAME"

log "Done: ${OUTPUT_DIR}/${ARTIFACT_NAME}.tar.xz"
