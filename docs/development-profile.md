# Browser-hosted Lean development profile

## Status

The development profile is **unavailable**. This repository defines a strict,
separate bundle and worker contract in `LeanWasm.Development`; it does not claim
to contain a browser compiler. The AOT application profile does not import or
ship these declarations.

The repository is pinned to Lean `4.31.0-pre` at
`24bef91f9a20a45f074729e869461d374687de1c`. A compiler Wasm binary, matching
32-bit module data, and an implementation of the resident compiler entry point
do not currently exist in the repository.

## What the exact upstream revision provides

The pinned Lean source contains a dormant Emscripten configuration in
`src/CMakeLists.txt`. It selects Wasm exceptions and pthreads, builds static
`Init`, `Std`, `Lean`, `Leanc`, and `LeanIR` libraries, and links an Emscripten
main module. This is useful groundwork, but it is not a supported browser
development distribution:

- The WebAssembly job in the pinned revision's CI workflow is commented out.
- Upstream's Emscripten flags define `LEAN_EMSCRIPTEN` for the C++ runtime but
  not for Lean-generated C. On wasm32 this selects the wrong static layout for
  embedded 64-bit scalar literals, including `Name` hashes used as parser
  category keys. The AOT patch propagates the define to every generated C
  translation unit.
- Ten source-level C ABI mismatches affect strict Wasm calls. The Emscripten
  libuv fallbacks give `lean_uv_event_loop_alive` different return types in the
  header and source, and omit `lean_uv_os_get_group`'s declared argument. Those
  two are tracked in [Lean issue #14973](https://github.com/leanprover/lean4/issues/14973)
  and [PR #14974](https://github.com/leanprover/lean4/pull/14974). The runtime
  definitions of `lean_io_create_tempfile` and `lean_io_create_tempdir` retain
  an erased world-token argument while current generated C calls both with
  zero arguments. Six more definitions disagree with generated code about
  explicit `Unit` arguments versus erased `IO` world tokens: the default
  heartbeat and memory getters must retain their explicit argument, while
  module-data loading, module-data saving, compacted-region freeing, and
  interpreter initializer execution must omit the world token. The pinned AOT
  runtime carries narrow patches for all ten.
- The current `Lean/Shell.lean` has no exported resident browser operation that
  parses a request, imports a cached environment, elaborates it, kernel-checks
  it, and returns structured diagnostics.
- The Emscripten link uses `MAIN_MODULE=1`, `LINKABLE=1`, and `EXPORT_ALL=1`.
  That does not provide a reviewed, stable native-dispatch ABI or a small
  deployable export surface.

The older `src/shell/lean_js.cpp` message adapter is not the current Lean 4
elaboration/compiler service needed by this profile.

## Evidence from the working browser port

[cauli/lean4-wasm-in-browser](https://github.com/cauli/lean4-wasm-in-browser)
shows that a browser-hosted compiler is feasible, but it uses a custom Lean fork
tracking a newer 4.33-era source line. There is no branch or artifact matching
this repository's exact 4.31 revision.

That port adds material compiler and build behavior which upstream 4.31 lacks:

- an exported `lean_wasm_compile` operation and resident environment cache;
- explicit runtime and module initialization before accepting work;
- `.ir` files beside `.olean` files so interpreted definitions and `#eval`
  have executable bodies;
- an explicit native-dispatch export closure, including correctly typed boxed
  wrappers, instead of exporting the whole linked program;
- a native 32-bit toolchain at the same Lean commit to generate module data
  compatible with wasm32 object layouts; and
- a persistent pthread worker with a virtual filesystem and cross-origin
  isolation.

Mixing that compiler with this checkout would weaken the core compatibility
guarantee. Lean's serialized module data contains compacted runtime objects, and
the working port specifically regenerates it with a matching 32-bit toolchain.
The installed x86-64 `.olean`, `.olean.*`, `.ir`, or `.ir.sig` files are not a
substitute. A nearby Lean version or commit is also rejected by this profile.

## Bundle contract

`LeanWasm.Development.BundleManifest.validate` fails before instantiation unless
all of the following are true:

- schema, runtime ABI, exact Lean version, and 40-character revision match;
- the target is `wasm32-emscripten` with 32-bit module object layouts;
- the Emscripten version is pinned, pthreads are enabled, and Lean's serialized
  module revision check is enabled;
- compiler Wasm, export-table, glue, and module files have lowercase SHA-256
  identities;
- module names and file paths are unique;
- `Init` exists, every root resolves, and every module has paired `.olean` and
  `.ir` files plus a statically linked initializer symbol; and
- the runtime initialization entry points needed before search-path and module
  loading are exported.

`.ir.sig` is represented when supplied by the exact build, but `.ir` remains
mandatory for executable-code interpretation. Additional `.olean.server` and
`.olean.private` parts must be included in the eventual content-addressed
filesystem when the selected import visibility requires them; the initial
contract deliberately does not infer their necessity from a filename list.

The `LeanWasm.Development.Worker` namespace fixes versioned method names and
resident worker state/request/result types. There is no handler registered for
those methods yet. The existing generic runtime worker continues to expose only
the AOT byte-dispatch operation.

## Critical path to availability

1. Backport or upstream the Emscripten runtime fixes at the exact pinned commit,
   and make a clean exact-revision Emscripten build reproducible in Bazel.
2. Build a native 32-bit Lean toolchain from that same commit with
   `CHECK_OLEAN_VERSION=ON`; use it to regenerate the complete chosen library
   closure, including every required `.olean*`, `.ir`, and `.ir.sig` part.
3. Port and review a resident Lean entry point against the 4.31 parser,
   elaborator, kernel, import, interpreter, and diagnostic APIs. It must cache
   environments by exact import set and bound retained environments.
4. Generate the static module-initializer and interpreter native-dispatch symbol
   closure. Export each symbol with its exact Wasm signature, hash that table,
   and fail the link on unresolved host operations.
5. Package the compiler and module bundle under a virtual filesystem, verify all
   hashes and identity fields before loading, then execute the initialization
   sequence exactly once in a persistent worker.
6. Implement the versioned worker methods, cancellation and time limits,
   structured diagnostics, environment reset/disposal, and capability policy.
7. Deploy the threaded profile with COOP/COEP headers and explicit memory
   limits. Measure the full and reduced library closures separately.

Availability requires browser tests that elaborate and kernel-check new source,
reuse a resident import environment, execute a library definition through the
interpreter, reject mismatched/corrupt module data before deserialization, and
remain responsive under cancellation and resource limits. Until those checks
run against produced artifacts, `implementationStatus` must remain
`unavailable`.
