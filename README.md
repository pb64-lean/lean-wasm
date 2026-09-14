# lean-wasm

`lean-wasm` compiles ordinary Lean 4 application code into browser WebAssembly.
It reuses Lean's current LCNF-to-C pipeline, links a commit-matched wasm32 Lean
runtime and standard library, and emits an Emscripten ES module plus a deployment
manifest. The browser executes the Lean application locally; application bundles
do not contain Lean source, `.olean`, or `.ir` files.

The default profile is statically linked AOT on `wasm32-emscripten`. A resident
application API keeps models, update functions, event decoders and asynchronous
effect continuations in Lean. TypeScript provides browser operations, bounded
queues and resource disposal. The examples are exercised in actual browsers.

The sibling `lean-web` framework uses this runtime for its Wasm backend, sharing
its existing renderer, forms, routes, stylesheets and native Lean server.

## Try it

The toolchain is reproducible through Bazel and Nix. Build and serve the example:

```sh
bazel build //examples/counter:counter_wasm
bazel run //examples/counter:serve
```

Open <http://127.0.0.1:8080/examples/counter/>. The server binds to `0.0.0.0`;
set `PORT` to choose another port.

Run the native Lean, TypeScript, generated-Wasm, and Chromium checks with:

```sh
lake test
lake exe counter_test
pnpm test
bazel test //...
```

The first Bazel build creates the pinned Emscripten runtime closure. Later builds
reuse it from the Nix and Bazel caches.

## Build an application

A Lean module exposes an owned `String → String` or `String → IO String` function
through `@[export]`.
`lean_wasm_binary` consumes the generated C closure from `rules_lean` and packages
that entry point behind the stable UTF-8 byte-span ABI:

```starlark
load("@lean-wasm//bazel/lean_wasm:defs.bzl", "lean_wasm_binary")

lean_wasm_binary(
    name = "app_wasm",
    lean = ":app_lean",
    entry_module = "App",
    dispatch_function = "my_app_dispatch",
    capabilities = ["fetch", "timer"],
)
```

Load the generated manifest from TypeScript:

```ts
import { loadLeanWasm } from "./runtime/index.mjs";

const loaded = await loadLeanWasm(new URL("./app_wasm.manifest.json", import.meta.url));
const response = loaded.runtime.invokeText("request");
loaded.runtime.dispose();
```

The manifest pins the runtime ABI, Lean revision, target, memory/thread profile,
entry module, exports, and requested browser capabilities. The loader rejects
incompatible artifacts before invoking Lean.

For stateful applications, use `LeanWasm.Application.Description` and its
resident runtime with `LeanApplicationClient`. Messages, effect completions and
event snapshots enter one serialized queue; state and closures stay in Wasm.
Set `dispatch_mode = "io"` for its exported dispatcher. The low-level byte-span
interface remains available for libraries and custom hosts.

Debug builds retain WebAssembly source maps to the generated C. Release builds
eliminate unused runtime code; applications that do not need the native kernel
or compiler initialization use `uses_lean_api = False`. See the
[Bazel interface](bazel/lean_wasm/README.md) for toolchain and build options.

## Scope

The application profile supports executable Lean values, exact integers, UTF-8
strings, persistent and mutable runtime structures, closures, exceptions, `IO`
primitives supported by the port, current `Init`/`Std` code, and statically
linked `Lean.*` executable code. Browser services
are explicit operations governed by a manifest-backed effect allowlist rather
than pretending that a web page has native process, socket, or filesystem
access. This allowlist controls the typed host protocol; it is not a sandbox for
arbitrary Wasm or linked Emscripten JavaScript libraries.

Shared-memory threads, dynamic modules, and compiler hosting use explicit
profiles with their own build and loading requirements. Their status is documented in
[the architecture](docs/architecture.md) and
[the development profile](docs/development-profile.md).

The compiler/runtime/browser boundary is explicit. Lean can prove properties of
application logic, including statically linked `Lean.*` modules when requested,
and semantic view objects; claiming the same property of pixels
in a deployed browser additionally requires a verified lowering and an adequate
browser model.

Licensed under Apache-2.0.
