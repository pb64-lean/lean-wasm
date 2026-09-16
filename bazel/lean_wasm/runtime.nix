{ hostLean, threaded ? false, compiler ? false }:

let
  nixpkgsRevision = "02f5696b0e6097e589076d886b317b83ff0437d7";
  nixpkgs = fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/${nixpkgsRevision}.tar.gz";
    sha256 = "1vhwlpyiyj9wlwgsqj3z0wnhr624cdkfmaqkgl1lyw825mn8jlcn";
  };
  pkgs = import nixpkgs { config = {}; overlays = []; };

  leanRevision = "293d5d0c0c3f3dded4688b3ccd6a33939ac5102b";
  leanSource = pkgs.fetchFromGitHub {
    owner = "leanprover";
    repo = "lean4";
    rev = leanRevision;
    sha256 = "1avn224978ybv6a9jzmv8l04r6rvwqlqwxqdnw5yfxwhhyf4clbh";
  };
  libuvSource = pkgs.fetchurl {
    url = "https://github.com/libuv/libuv/archive/refs/tags/v1.48.0.tar.gz";
    sha256 = "0cwgqmymp7ignx4i12agdaw8xg70p9m5ginirfk2c2c01zdkl9cc";
  };
  # Reuse generated Lean archives across C++ runtime-only patches.
  buildRuntime = { compiler, patchedRuntime }:
  let
    applicationRuntime = if compiler || patchedRuntime then buildRuntime {
      compiler = false;
      patchedRuntime = false;
    } else null;
  in pkgs.stdenvNoCC.mkDerivation {
  pname = "lean-wasm-runtime" + pkgs.lib.optionalString threaded "-threaded" + pkgs.lib.optionalString compiler "-compiler";
  version = "4.34.0";
  dontUnpack = true;
  dontConfigure = true;
  strictDeps = true;

  nativeBuildInputs = with pkgs; [
    cmake
    emscripten
    findutils
    gnumake
    gnused
    patch
  ];

  buildPhase = ''
    runHook preBuild

    cp -R ${leanSource} source
    chmod -R u+w source
    patch -d source -p1 < ${./patches/0001-emscripten-pthreads-follow-multi-thread.patch}
    patch -d source -p1 < ${./patches/0002-emscripten-event-loop-stub-abi.patch}
    patch -d source -p1 < ${./patches/0003-emscripten-os-group-stub-abi.patch}
    patch -d source -p1 < ${./patches/0004-emscripten-temp-path-stub-abi.patch}
    patch -d source -p1 < ${./patches/0005-wasm-erased-argument-abi.patch}

    patch -d source -p1 < ${./patches/0010-http-duplex.patch}
    patch -d source -p1 < ${./patches/0011-http-upgrade.patch}
    patch -d source -p1 < ${./patches/0012-signal-selector.patch}

    ${pkgs.lib.optionalString patchedRuntime ''
      patch -d source -p1 < ${./patches/0006-32bit-boxed-values.patch}
      patch -d source -p1 < ${./patches/0007-emscripten-async-timers.patch}
      patch -d source -p1 < ${./patches/0008-byte-array-copy-bool-abi.patch}
      patch -d source -p1 < ${./patches/0009-emscripten-native-io-errors.patch}
      patch -d source -p1 < ${./patches/0013-emscripten-compact-libraries.patch}
    ''}${pkgs.lib.optionalString compiler ''
      substituteInPlace source/src/CMakeLists.txt \
        --replace-fail 'set(GIT_SHA1 "")' 'set(GIT_SHA1 "${leanRevision}")'
    ''}# ExternalProject may not fetch during a Nix build. Keep upstream's own
    # Emscripten libuv patch, but feed it the fixed v1.48.0 source tarball.
    substituteInPlace source/src/CMakeLists.txt \
      --replace-fail \
        'GIT_REPOSITORY https://github.com/libuv/libuv' \
        'URL ${libuvSource}' \
      --replace-fail \
        'GIT_TAG v1.48.0' \
        'DOWNLOAD_EXTRACT_TIMESTAMP TRUE' \
      --replace-fail \
        'PATCH_COMMAND git reset --hard HEAD && printf "''${LIBUV_PATCH}" > patch.diff && git apply patch.diff' \
        'PATCH_COMMAND printf "''${LIBUV_PATCH}" > patch.diff && patch -p1 < patch.diff'

    export HOME="$TMPDIR/home"
    export EM_CACHE="$TMPDIR/emscripten-cache"
    mkdir -p "$HOME" "$EM_CACHE" build

    host_version="$(${hostLean}/bin/lean --version)"
    case "$host_version" in
      *293d5d0c0c3f3dded4688b3ccd6a33939ac5102b*) ;;
      *)
        echo "host Lean must be exact revision ${leanRevision}; got: $host_version" >&2
        exit 1
        ;;
    esac

    emcmake cmake \
      -S source/src \
      -B build \
      -DSTAGE=1 \
      -DPREV_STAGE=${hostLean} \
      -DUSE_GMP=OFF \
      -DUSE_MIMALLOC=OFF \
      -DMULTI_THREAD=${if threaded then "ON" else "OFF"} \
      -DMMAP=OFF \
      -DUSE_LAKE=OFF \
      -DCHECK_OLEAN_VERSION=${if compiler then "ON" else "OFF"} \
      -DCMAKE_BUILD_TYPE=Release \
      -DWFAIL=OFF \
      -DCMAKE_MAKE_PROGRAM=${pkgs.gnumake}/bin/make \
      -DCMAKE_C_COMPILER=${pkgs.emscripten}/bin/emcc \
      -DCMAKE_CXX_COMPILER=${pkgs.emscripten}/bin/em++
    # `leanrt` is sufficient for Init/Std-only programs. `leancpp` adds the
    # native kernel/library support and `lean_initialize` required by Lean's
    # own generated entry-point contract whenever a program imports Lean.*.
    cmake --build build --target leanrt leancpp -j''${NIX_BUILD_CORES:-1}
    patchShebangs build/bin/leanmake build/leanc.sh
    substituteInPlace build/share/lean/lean.mk \
      --replace-fail '/usr/bin/env bash' '${pkgs.runtimeShell}'
    substituteInPlace build/stdlib.make \
      --replace-fail \
        'EXTRA_SRC_ROOTS="Std Std.lean Lean Lean.lean LeanIR.lean"' \
        'EXTRA_SRC_ROOTS=""'
    # Use Lean's maintained source-to-C and archive pipeline for the current
    # source revision. The checked-in stage0 C snapshot can lag the source,
    # while replaying installed .ir after the original build yields only
    # initializers because all postponed bodies are no longer retained.
    # Calling the generated stdlib.make directly limits this application
    # runtime profile to executable Init, Std, and Lean archives;
    # make_stdlib would additionally build Leanc and LeanIR for a
    # compiler-hosting profile.
    ${pkgs.lib.optionalString (!compiler && !patchedRuntime) ''
    ${pkgs.gnumake}/bin/make \
      -C source/src \
      -f "$PWD/build/stdlib.make" \
      -j''${NIX_BUILD_CORES:-1} \
      LEAN_BASH=${pkgs.runtimeShell} \
      Init Std Lean
    ''}runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin" "$out/include/lean" "$out/lib"
    cp ${if compiler || patchedRuntime then "${applicationRuntime}/lib" else "build/lib/lean"}/libInit.a "$out/lib/"
    cp ${if compiler || patchedRuntime then "${applicationRuntime}/lib" else "build/lib/lean"}/libStd.a "$out/lib/"
    cp ${if compiler || patchedRuntime then "${applicationRuntime}/lib" else "build/lib/lean"}/libLean.a "$out/lib/"
    cp build/lib/lean/libleancpp.a "$out/lib/"
    cp build/lib/lean/libleanrt.a "$out/lib/"
    cp build/libuv/src/libuv/libuv.a "$out/lib/"
    cp -R source/src/include/lean/. "$out/include/lean/"
    cp build/include/lean/config.h build/include/lean/version.h "$out/include/lean/"

    cat > "$out/bin/emcc" <<'EOF'
#!${pkgs.runtimeShell}
if [[ -z "''${EM_CACHE:-}" ]]; then
  export EM_CACHE="$(mktemp -d "''${TMPDIR:-/tmp}/lean-wasm-em-cache.XXXXXXXX")"
  trap 'rm -rf "$EM_CACHE"' EXIT
else
  mkdir -p "$EM_CACHE"
fi
${pkgs.emscripten}/bin/emcc "$@"
EOF
    chmod +x "$out/bin/emcc"
    printf '%s\n' '${pkgs.emscripten.version}' > "$out/emscripten-version"
    printf '%s\n' '${leanRevision}' > "$out/lean-revision"
    printf '%s\n' '1' > "$out/runtime-abi"
    runHook postInstall
  '';
  };
in
assert pkgs.emscripten.version == "6.0.9";
assert !compiler || threaded;
buildRuntime { inherit compiler; patchedRuntime = true; }
