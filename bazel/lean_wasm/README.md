# Lean/Wasm Bazel API

[`defs.bzl`](defs.bzl) compiles the C emitted by `rules_lean` with a matching
wasm32 Emscripten runtime. Host-native objects are never linked into browser
artifacts.

| Rule | Runtime profile | Deployment profile | Use |
| --- | --- | --- | --- |
| `lean_wasm_binary` | `single_threaded` | `application` | Ordinary AOT applications |
| `lean_wasm_threaded_binary` | `threaded` | `application` | AOT applications using Lean tasks |
| `lean_wasm_dynamic_binary` | `compiler` | `dynamic` | Hosts for declared side modules |
| `lean_wasm_compiler_binary` | `compiler` | `development` | Browser compiler/interpreter services |

Each binary produces `<name>.mjs`, `<name>.wasm`, `<name>.d.mts`, and
`<name>.manifest.json`. Debug builds also produce `<name>.wasm.map`. The
manifest records the deployment profile, thread and memory features, Lean and
Emscripten identities, ABI, required browser capabilities, exported functions,
and artifact digests.

## AOT application

```starlark
load("@lean-wasm//bazel/lean_wasm:defs.bzl", "lean_wasm_binary")

lean_wasm_binary(
    name = "app_wasm",
    lean = ":app",
    entry_module = "App",
    dispatch_function = "lean_wasm_dispatch",
    bundle_id = "example.app",
    uses_lean_api = False,
)
```

The dispatcher has the owned C ABI `lean_object* (lean_object*)`. With the
default `dispatch_mode = "pure"`, export a Lean `String -> String` function.
Use `dispatch_mode = "io"` for `String -> IO String`; the adapter unwraps the
`IO.Result` and reports Lean exceptions through its bounded error result.

`uses_lean_api` controls process initialization. Its default, `True`, calls
`lean_initialize()` and links the native kernel/compiler initialization
closure. Set it to `False` when the application needs only generated Lean code
and the core runtime. Importing a `Lean.*` module does not by itself require the
native kernel API.

`entry_module` selects the generated initializer and is inferred only for a
target with one direct module. `initializer_symbol` supports a nonstandard
initializer. Target-specific wasm32 FFI inputs belong in `wasm_libraries`;
Emscripten host implementations belong in `js_libraries`.

See the executable [external consumer](../../integration/consumer/BUILD.bazel)
for the complete target and its
[MODULE.bazel](../../integration/consumer/MODULE.bazel) for root toolchain
setup. The [threaded worker](../../examples/threaded/worker.mts) shows the
minimal `loadLeanWasm` / `invokeText` / `dispose` lifecycle. For Lean-authored
webpages, use the sibling lean-web framework's `wasm_application` rule; it
generates the host integration from a Lean component and application declaration.

## Toolchains

The Bzlmod extension creates separate `single_threaded`, `threaded`, and
`compiler` runtime repositories. Consumer root modules register only the
toolchains their targets use; development-dependency registrations from
`lean-wasm` are not inherited.

The bundled repository implementation requires `nix-build` and `nix-store`.
It provides a pinned Emscripten SDK and revision-matched wasm32 Init, Std, Lean,
runtime, and libuv archives. For Lean 4.35.0, select `lean4_upstream_std_http`
from `@rules_lean//nix:toolchain.nix` as the host toolchain. The host compiler,
wasm32 runtimes, and native32 module compiler share the same Lean revision and
Std HTTP and signal patches. Emscripten actions run `no-remote` because the
compiler wrapper refers to its immutable Nix closure.

`lean_wasm_toolchain` also accepts a separately packaged SDK/runtime. All
headers and archives in one toolchain must agree on Lean revision, wasm32
pointer width, allocator, threading, exception model, and runtime ABI. The
toolchain must declare its compiler, digest utility, headers, archives, and
execution requirements rather than relying on host tools.

## Build modes

`build_mode = "auto"` selects debug output for `bazel build -c dbg` and release
output otherwise. `build_mode = "debug"` makes the source map a stable output.
Debug builds use `-O0`, assertions, and stack checks; release builds use `-O3`,
LTO, and section garbage collection. `optimization` can override the optimization
level without changing the remaining mode invariants.

Extra `copts` and `linkopts` precede the rule's required ABI and strict-link
settings, so they cannot disable those settings. Missing Wasm symbols remain
fatal at link time.

## Host ABI

The generated module exports a pointer/length UTF-8 adapter:

```text
_lean_wasm_abi_version() -> u32
_lean_wasm_initialize() -> owned result handle
_lean_wasm_alloc(size) -> pointer
_lean_wasm_free(pointer)
_lean_wasm_invoke(pointer, length) -> owned result handle
_lean_wasm_result_status(handle) -> u32
_lean_wasm_result_ptr(handle) -> pointer
_lean_wasm_result_len(handle) -> u32
_lean_wasm_result_drop(handle)
_lean_wasm_finalize()
```

Every nonzero result handle must be dropped. Status `0` is success, `1` is a
lifecycle error, and `2` is invalid input or initialization/allocation failure.
The TypeScript loader validates all Wasm memory spans before copying them.

## Threaded, dynamic, and development profiles

`lean_wasm_threaded_binary` uses shared memory and initializes Lean's task
manager with `worker_count` (1 through 8). Load it from a cross-origin isolated
browser worker. The deployment must make `SharedArrayBuffer` available.

Dynamic deployments use three rules. `lean_wasm_side_library` compiles the
generated C outside `base_lean` as `SIDE_MODULE=2` and records its imports.
Passing that provider in a `lean_wasm_dynamic_binary` target's
`dynamic_libraries` retains the required symbols in its `MAIN_MODULE=2` host.
`lean_wasm_side_module` then binds the side Wasm manifest to that main bundle
and digest. See the [dynamic example](../../examples/dynamic/BUILD.bazel).
Side modules must be declared before the main link, match its complete runtime
identity, and remain loaded for the main runtime's lifetime.

`lean_wasm_compiler_binary` adds the Lean compiler/interpreter service,
revision-checked module loading, a virtual filesystem, and dynamic linking.
The `module_data` extension builds matching 32-bit, GMP-disabled `.olean`,
`.olean.server`, `.olean.private`, `.ir.sig`, and `.ir` files.
`lean_wasm_module_bundle` accepts the repository's `:init`, `:std`, and `:lean`
targets, source libraries, and verified caches. Each must supply a producer
manifest with the compiler revision, object layout, and artifact hashes.
Raw files lack the word size needed to verify compatibility.
AOT applications ship none of these artifacts. See the
[compiler build](../../lean/LeanWasm/Development/BUILD.bazel).

Threaded, dynamic, and development deployments require a worker and
cross-origin isolation, normally provided by these response headers:

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Compiler-hosted user packages use `lean_wasm_module_library` with an explicit
`module_toolchain` from a `lean_wasm.module_data` repository (`:toolchain`). This
compiles Lean sources with the matching 32-bit, non-GMP compiler,
including generated sources and dependencies, independently of the host-native
application build. `lean_wasm_module_bundle` accepts these libraries directly.

To distribute compiled inputs for reuse, export the library's `module_data` and
`cache_manifest` output groups together. `lean_wasm_module_cache` restores those
artifacts using their repository-relative `strip_prefix` and exact `lean_revision`;
it checks layout metadata and every artifact's content hash before another source
library can import them. Ordinary host-native `lean_library` outputs are not module
cache inputs. The development example compiles a package with Unicode module
names, imports it through its cache, and evaluates a dependent package in-browser.

Legacy sources without a `module` declaration retain their ordinary Lean semantics.
Their four empty sidecar placeholders travel through the cache and are omitted
when mounting; module-system sources carry all five nonempty artifacts. As in Lean
itself, a module-system source cannot import a legacy source.
