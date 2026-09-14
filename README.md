# lean-wasm

Compile Lean 4 applications to browser WebAssembly using Lean's C backend and
an Emscripten build of its runtime. TypeScript adapters provide browser I/O.
The sibling [lean-web](../lean-web) framework supplies Lean-authored pages,
components, stylesheets, and native serving on top of this runtime.

## Development

Requires Bazel and Nix. The build pins and caches its Lean and Emscripten toolchains.

The interactive counter and Workspace examples live in
[lean-web](../lean-web/examples). Run the counter from that repository:

```sh
bazel run //examples/Counter:serve -- 8765
```

Open <http://localhost:8765/examples/counter>. The native Lean server binds to
`0.0.0.0`.

Run the native, Wasm, and browser tests:

```sh
bazel test //...
```

## Usage

The [Bazel guide](bazel/lean_wasm/README.md) covers application builds and
external toolchain setup. The [architecture](docs/architecture.md) describes
execution, browser capabilities, and supported profiles.

Threads, dynamic modules, and the [browser compiler](docs/development-profile.md)
are optional profiles. Ordinary application bundles contain compiled code and
runtime support; only compiler deployments need Lean module data.

[Apache-2.0](LICENSE).
