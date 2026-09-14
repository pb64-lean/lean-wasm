# Bazel Lean/Wasm targets

The public rules in `defs.bzl` compile the C emitted by `rules_lean` with a
matching wasm32 Emscripten Lean runtime. Host-native objects are never linked
into the browser artifact.

| Rule | Deployment profile | Runtime | Intended use |
| --- | --- | --- | --- |
| `lean_wasm_binary` | `application` | single-threaded, unshared memory | Ordinary ahead-of-time browser applications |
| `lean_wasm_threaded_binary` | `application` | pthreads and shared memory | Applications that use Lean tasks in a worker |
| `lean_wasm_dynamic_binary` | `dynamic` | threaded Emscripten main module | Compact host for declared native side modules |
| `lean_wasm_compiler_binary` | `development` | threaded Emscripten main module and compiler symbols | Browser-hosted Lean compiler/interpreter service |

The binary rules emit `<name>.mjs`, `<name>.wasm`, `<name>.d.mts`, and
`<name>.manifest.json`. A debug build also emits `<name>.wasm.map`. The manifest
records the deployment profile, exact Lean and Emscripten identities, runtime
ABI, memory/thread features, browser capabilities, exported adapter functions,
and SHA-256 digests of the glue and Wasm bytes.

`build_mode = "auto"` follows Bazel's compilation mode: `-c dbg` selects the
debug profile and every other mode selects release. `build_mode = "debug"`
makes the source map a stable target output regardless of the command line.
Debug builds use `-O0`, Emscripten assertions, and stack checks. Release builds
use `-O3`, LTO, and section garbage collection. `optimization` can select
`0`, `1`, `2`, `3`, `s`, or `z` without weakening the other profile invariants.

## Toolchain profiles

The Bzlmod extension can materialize three separately registered toolchains.
Each profile has its own toolchain type, which prevents a target from resolving
an incompatible runtime. Consumer roots should register only the profiles they
use; this repository registers all three because its test suite covers all three.

```starlark
wasm_runtime = use_extension(
    "@lean-wasm//bazel/lean_wasm:extensions.bzl",
    "lean_wasm",
    dev_dependency = True,
)

lean_wasm_patches = [
    "@lean-wasm//bazel/lean_wasm:patches/0001-emscripten-pthreads-follow-multi-thread.patch",
    "@lean-wasm//bazel/lean_wasm:patches/0002-emscripten-event-loop-stub-abi.patch",
    "@lean-wasm//bazel/lean_wasm:patches/0003-emscripten-os-group-stub-abi.patch",
    "@lean-wasm//bazel/lean_wasm:patches/0004-emscripten-temp-path-stub-abi.patch",
    "@lean-wasm//bazel/lean_wasm:patches/0005-wasm-erased-argument-abi.patch",
    "@lean-wasm//bazel/lean_wasm:patches/0006-32bit-boxed-values.patch",
]

wasm_runtime.runtime(
    name = "lean_wasm_runtime",
    host_lean = "@lean4_toolchain//:bin/lean",
    nix_file = "@lean-wasm//bazel/lean_wasm:runtime.nix",
    nix_file_deps = lean_wasm_patches,
)
use_repo(wasm_runtime, "lean_wasm_runtime")
register_toolchains("@lean_wasm_runtime//:toolchain", dev_dependency = True)

wasm_runtime.runtime(
    name = "lean_wasm_threaded_runtime",
    profile = "threaded",
    host_lean = "@lean4_toolchain//:bin/lean",
    nix_file = "@lean-wasm//bazel/lean_wasm:runtime.nix",
    nix_file_deps = lean_wasm_patches,
)
use_repo(wasm_runtime, "lean_wasm_threaded_runtime")
register_toolchains("@lean_wasm_threaded_runtime//:toolchain", dev_dependency = True)

wasm_runtime.runtime(
    name = "lean_wasm_compiler_runtime",
    profile = "compiler",
    host_lean = "@lean4_toolchain//:bin/lean",
    nix_file = "@lean-wasm//bazel/lean_wasm:runtime.nix",
    nix_file_deps = lean_wasm_patches,
)
use_repo(wasm_runtime, "lean_wasm_compiler_runtime")
register_toolchains("@lean_wasm_compiler_runtime//:toolchain", dev_dependency = True)
```

The concrete repository currently requires `nix-build` and a Nix daemon. It
pins the Lean revision, Emscripten/nixpkgs closure, and libuv source, then
builds commit-matched `libInit.a`, `libStd.a`, `libLean.a`, `libleanrt.a`,
`libleancpp.a`, and the supported libuv subset for wasm32. It also exposes the
matching headers, `emcc`, `llvm-nm`, and `sha256sum` as declared toolchain
inputs. The final link is rejected when the host `rules_lean` toolchain reports
a different Lean revision.

The profile-specific runtime properties are:

- `single_threaded`: `MULTI_THREAD=OFF`, unshared memory, no pthread link flags,
  and no cross-origin-isolation requirement.
- `threaded`: `MULTI_THREAD=ON`, shared memory, a bounded Emscripten worker
  pool, and Lean task-manager initialization with the target's `worker_count`.
- `compiler`: the threaded runtime plus `CHECK_OLEAN_VERSION=ON`, filesystem and
  dynamic-loader support, and the symbols required by the interpreter/native
  dispatch boundary.

The generated concrete toolchains mark compilation and link actions
`no-remote`, because their `emcc` wrapper refers to an immutable Nix store
closure. The public `lean_wasm_toolchain` rule is generic: another module may
provide a fully declared SDK/runtime closure and different execution
requirements while preserving the exact revision, pointer-width, allocator,
threading, exception, and runtime-ABI contracts.

## Ahead-of-time applications

An application exports an owned `lean_object* (lean_object*)` dispatcher. A
Lean `String -> String` definition with `@[export ...]` has the expected pure
ABI:

```starlark
load("@lean-wasm//bazel/lean_wasm:defs.bzl", "lean_wasm_binary")

lean_wasm_binary(
    name = "counter_wasm",
    lean = ":counter_lean",
    entry_module = "Counter",
    dispatch_function = "lean_wasm_dispatch",
    bundle_id = "counter",
    capabilities = ["dom"],
    uses_lean_api = False,
)
```

For a resident effectful dispatcher, export `String -> IO String` and set
`dispatch_mode = "io"`. The adapter unwraps successful `IO.Result` values and
turns a Lean exception into a bounded error result after reporting its Lean
error to stderr. The default `dispatch_mode = "pure"` expects a direct `String`
result.

`entry_module` selects the module initializer and is inferred only when the
input target has one direct module. The adapter prefers the current
`runtime_initialize_*` form and falls back to a legacy `initialize_*` symbol;
`initializer_symbol` can name a nonstandard initializer exactly.

`uses_lean_api` defaults to true and calls `lean_initialize()` before the entry
initializer. That registers the native kernel/compiler library and pulls its
initialization closure into the static link. Set it to false when an AOT
application executes generated Lean code but does not call the native Lean
kernel API. Imports such as `Lean.Data.Json` do not by themselves require
`lean_initialize()` because their executable generated C is already in the
application closure.

The rules support target-local wasm32 libraries with `wasm_libraries` and
Emscripten host implementations with `js_libraries`. `exported_functions` and
`export_signatures` add typed C exports; `exported_runtime_methods` exposes an
additional Emscripten method. The final link keeps undefined-symbol and
wasm-ld warnings fatal, so a missing browser implementation fails during the
build.

The stable adapter uses pointer/length UTF-8 and owned result handles:

```text
_lean_wasm_abi_version() -> u32
_lean_wasm_initialize() -> owned result handle
_lean_wasm_alloc(size) -> pointer
_lean_wasm_free(pointer)
_lean_wasm_invoke(requestPointer, requestLength) -> owned result handle
_lean_wasm_result_status(handle) -> u32
_lean_wasm_result_ptr(handle) -> pointer
_lean_wasm_result_len(handle) -> u32
_lean_wasm_result_drop(handle)
_lean_wasm_finalize()
```

Status `0` is success, `1` is a lifecycle error, and `2` is invalid input,
initialization failure, allocation failure, or an invalid zero handle. Every
nonzero result handle must be dropped.

The release payload checks keep the minimal Init dispatcher below 3 MiB and
the broader conformance program below 8 MiB. On the pinned toolchain the
current artifacts are about 1.23 MiB and 2.03 MiB; the counter application is
about 2.15 MiB. These checks catch accidental use of the full process
initializer, which previously made the counter about 56.9 MiB.

## Threaded applications

`lean_wasm_threaded_binary` has the same application ABI and build options. It
adds a bounded pthread pool and initializes Lean's task manager with
`worker_count` (between 1 and 8). It must be instantiated from a browser worker,
and the site must provide cross-origin isolation so `SharedArrayBuffer` is
available. The loader retains the authenticated main-module blob for the
worker lifetime and disposes it with the runtime.

```starlark
lean_wasm_threaded_binary(
    name = "threads_wasm",
    lean = ":threads",
    entry_module = "Threads",
    dispatch_function = "lean_wasm_threads_dispatch",
    dispatch_mode = "io",
    uses_lean_api = False,
    worker_count = 2,
)
```

## Separately deployed native side modules

The dynamic rules preserve a declared split between Lean already linked into a
main module and additional generated Lean C:

```starlark
load(
    "@lean-wasm//bazel/lean_wasm:defs.bzl",
    "lean_wasm_dynamic_binary",
    "lean_wasm_side_library",
    "lean_wasm_side_module",
)

lean_wasm_side_library(
    name = "plugin_library",
    lean = ":plugin",
    base_lean = ":host",
    entry_module = "Plugin",
    dispatch_function = "lean_wasm_plugin_dispatch",
    dispatch_mode = "io",
)

lean_wasm_dynamic_binary(
    name = "host_wasm",
    lean = ":host",
    entry_module = "Host",
    dispatch_function = "lean_wasm_host_dispatch",
    dynamic_libraries = [":plugin_library"],
    uses_lean_api = False,
)

lean_wasm_side_module(
    name = "plugin_module",
    library = ":plugin_library",
    main = ":host_wasm",
    module_id = "example.plugin",
)
```

`lean_wasm_side_library` compiles only the generated C outside `base_lean` as
an Emscripten `SIDE_MODULE=2`. It inspects the final Wasm imports and records
the exact symbols that its main module must retain. Passing that provider in
`dynamic_libraries` makes `lean_wasm_dynamic_binary` build a compact
`MAIN_MODULE=2` host with those imports. This avoids exporting the entire Lean
compiler archive for an ordinary dynamic application.

`lean_wasm_side_module` then hashes the side Wasm and binds its manifest to the
exact main bundle ID and Wasm digest. `loadLeanWasmDynamic` validates both
manifests, runtime ABI, Lean revision/version, Emscripten version, word width,
thread/exception/GMP profile, byte length, and SHA-256 before calling
Emscripten's dynamic loader. A local symbol scope prevents unrelated modules
from replacing each other's adapter exports. Repeated loads of the same
identity return the initialized resident module; a different digest is
rejected. Emscripten loads the code with `nodelete`, so disposing the wrapper
releases its callable state while the main runtime owns the code lifetime.

This interface supports separately deployed modules that were declared in the
main target's `dynamic_libraries`. It is not an ABI promise for an arbitrary
native module built after the main bundle, because the main link still has to
retain every imported runtime or Lean symbol.

## Browser-hosted Lean development

`lean_wasm_compiler_binary` builds the larger `development` main-module
profile. It includes the browser compiler service, revision checking for loaded
module artifacts, the virtual filesystem, dynamic loading, and the filtered
set of native declarations required by Lean's interpreter dispatch. Browser
code must request the `development` profile explicitly when loading it; the
ordinary application loader rejects it by default.

The optional `module_data` extension repository builds compatible 32-bit,
GMP-disabled `.olean` and `.ir` trees. `lean_wasm_module_bundle` packages a
selected tree into a deterministic gzip payload and manifest for authenticated
installation by the development runtime:

```starlark
wasm_runtime.module_data(
    name = "lean_wasm_modules",
    host_lean = "@lean4_toolchain//:bin/lean",
    nix_file = "@lean-wasm//bazel/lean_wasm:native32.nix",
    nix_file_deps = ["@lean-wasm//bazel/lean_wasm:patches/0006-32bit-boxed-values.patch"],
)
use_repo(wasm_runtime, "lean_wasm_modules")

lean_wasm_module_bundle(
    name = "std_modules",
    srcs = ["@lean_wasm_modules//:std"],
    lean_revision = "<the toolchain's exact revision>",
)
```

The compiler bundle and module-data build are intentionally separate. An AOT
application ships neither `.olean` nor `.ir`; a development deployment includes
only the module packs it chooses to install.

## Deployment and assurance boundary

The TypeScript runtime validates manifests and artifact digests, enforces bounded
input/output sizes, checks every Wasm memory span before copying, and owns
initialization/finalization. Threaded, dynamic, and development profiles need a
worker plus `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` (or an equivalent isolated
deployment).

These rules establish a reproducible compiler/runtime/adapter boundary; they
do not prove Emscripten, the Lean C backend, or the browser correct. Browser
tests cover real Chromium instantiation, calls, threading, side-module loading,
and rejection paths. Runtime unit tests exercise malformed manifests, digest
mismatches, limits, lifecycle failures, and hostile module responses.
