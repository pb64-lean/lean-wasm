# lean-wasm

Compile Lean 4 applications to browser WebAssembly using Lean's C backend and
an Emscripten build of its runtime. TypeScript adapters provide browser I/O.
The sibling lean-web framework uses this runtime for its Wasm backend.

## Development

Requires Bazel and Nix. The build pins and caches its Lean and Emscripten toolchains.

```sh
bazel run //examples/counter:serve
```

Open <http://127.0.0.1:8080/examples/counter/>. The server binds to `0.0.0.0`;
set `PORT` to change the port.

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
