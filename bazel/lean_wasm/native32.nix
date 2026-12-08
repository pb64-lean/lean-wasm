{ hostLean }:

let
  nixpkgs = fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/02f5696b0e6097e589076d886b317b83ff0437d7.tar.gz";
    sha256 = "1vhwlpyiyj9wlwgsqj3z0wnhr624cdkfmaqkgl1lyw825mn8jlcn";
  };
  pkgs = import nixpkgs { config = {}; overlays = []; };
  target = pkgs.pkgsi686Linux;
  revision = "eb6cafb7290e8bd5f2937522d8d804f58f02bafc";
  boxedValuesPatch = ./patches/0006-32bit-boxed-values.patch;
in
target.lean4.overrideAttrs (old: {
  pname = "lean-wasm-module-toolchain";
  version = "4.35.0";
  src = pkgs.fetchFromGitHub {
    owner = "leanprover";
    repo = "lean4";
    rev = revision;
    sha256 = "19fi389i88glh4n94a59idlrbkjdly2gkssxmg6zkgc1im38hg2s";
  };
  # CMake checks for Git when declaring Lean's optional independent checkers.
  nativeBuildInputs = [ target.cmake target.pkg-config pkgs.gitMinimal ];
  buildInputs = (old.buildInputs or []) ++ [ target.openssl ];
  patches = [];
  postPatch = ''
    patch -p1 < ${./patches/0010-http-duplex.patch}
    patch -p1 < ${./patches/0011-http-upgrade.patch}
    patch -p1 < ${./patches/0012-signal-selector.patch}
    patch -p1 < ${boxedValuesPatch}
    patch -d stage0 -p1 < ${boxedValuesPatch}
    for cmake in src/CMakeLists.txt stage0/src/CMakeLists.txt; do
      substituteInPlace "$cmake" \
        --replace-fail 'set(GIT_SHA1 "")' 'set(GIT_SHA1 "${revision}")'
    done
    rm -rf src/lake/examples/git/
    for header in src/include/lean/lean.h stage0/src/include/lean/lean.h; do
      substituteInPlace "$header" --replace-fail \
        '#ifdef LEAN_EMSCRIPTEN' '#if defined(LEAN_EMSCRIPTEN) || UINTPTR_MAX == UINT32_MAX'
    done
    for source in src/runtime/thread.cpp stage0/src/runtime/thread.cpp; do
      substituteInPlace "$source" --replace-fail \
        '#ifdef LEAN_EMSCRIPTEN' '#if defined(LEAN_EMSCRIPTEN) || UINTPTR_MAX == UINT32_MAX'
    done
  '';
  preConfigure = (old.preConfigure or "") + ''
    for lean_stage_prefix in "" "STAGE0_"; do
      cmakeFlagsArray+=(
        "-D''${lean_stage_prefix}CMAKE_C_FLAGS=-msse2 -mfpmath=sse"
        "-D''${lean_stage_prefix}CMAKE_CXX_FLAGS=-msse2 -mfpmath=sse"
        "-D''${lean_stage_prefix}LEANC_EXTRA_CC_FLAGS=-msse2 -mfpmath=sse"
      )
    done
  '';
  cmakeFlags = [
    "-DUSE_GITHASH=OFF"
    "-DINSTALL_LICENSE=OFF"
    "-DINSTALL_CADICAL=OFF"
    "-DINSTALL_LEANTAR=OFF"
    "-DLEANTAR=${hostLean}/bin/leantar"
    "-DUSE_MIMALLOC=OFF"
    "-DUSE_GMP=OFF"
    "-DUSE_LAKE=OFF"
    # The `.olean` mmap addresses are hash-distributed across a 64-bit address
    # range. On i686 their truncated hints fragment the 4 GiB address space
    # while importing Lean, eventually preventing ordinary heap growth.
    # `MMAP` is forwarded to stage 1; the explicit prefix covers stage 0.
    "-DMMAP=OFF"
    "-DSTAGE0_MMAP=OFF"
    "-DCHECK_OLEAN_VERSION=ON"
    "-DLEAN_EXTRA_OPTS=-j2"
  ];
  LEAN_STACK_SIZE_KB = "32768";
  installPhase = ''
    runHook preInstall
    cmake --install stage1 --prefix "$out"
    runHook postInstall
  '';
  postInstall = "";
  doCheck = false;
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/lean" --version >/dev/null
    githashOutput="$("$out/bin/lean" --githash)"
    if [ "$githashOutput" != "${revision}" ]; then
      echo "native32 installed-toolchain githash mismatch: $githashOutput" >&2
      exit 1
    fi
    cat > "$TMPDIR/LeanWasmNative32Smoke.lean" <<'EOF'
import Lean
#eval System.Platform.numBits
#eval String.ofList ("prefix-value".toList.drop 7)
example : (1 : Nat) + 1 = 2 := rfl
EOF
    smokeOutput="$(LEAN_STACK_SIZE_KB=8192 "$out/bin/lean" -j1 "$TMPDIR/LeanWasmNative32Smoke.lean")"
    expectedOutput='32
"value"'
    if [ "$smokeOutput" != "$expectedOutput" ]; then
      echo "native32 installed-toolchain smoke produced unexpected output: $smokeOutput" >&2
      exit 1
    fi
    cat > "$TMPDIR/LeanWasmNative32Invalid.lean" <<'EOF'
import Lean
example : False := by trivial
EOF
    invalidStatus=0
    LEAN_STACK_SIZE_KB=8192 "$out/bin/lean" -j1 \
      "$TMPDIR/LeanWasmNative32Invalid.lean" \
      >"$TMPDIR/LeanWasmNative32Invalid.out" 2>&1 || invalidStatus=$?
    if [ "$invalidStatus" -ne 1 ]; then
      cat "$TMPDIR/LeanWasmNative32Invalid.out" >&2
      echo "native32 invalid-input smoke returned status $invalidStatus instead of 1" >&2
      exit 1
    fi
    cat > "$TMPDIR/LeanWasmNative32Header.c" <<'EOF'
#include <lean/lean.h>
int main(void) { return 0; }
EOF
    "$out/bin/leanc" "$TMPDIR/LeanWasmNative32Header.c" -o "$TMPDIR/lean-wasm-native32-header"
    "$TMPDIR/lean-wasm-native32-header"
    runHook postInstallCheck
  '';
})
