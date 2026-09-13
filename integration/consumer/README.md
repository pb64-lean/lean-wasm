# Bzlmod consumer

This directory is a standalone root module that depends on lean-wasm through
its public Bazel API. Its `MODULE.bazel` shows the configuration a downstream
root owns: selecting the compatible `rules_lean` revision, registering the
native Lean toolchain, instantiating the lean-wasm runtime extension, and
registering the generated wasm32 toolchain.

Build the four-file browser bundle from this directory:

```sh
bazel build //:app_wasm
```

The target compiles `App.lean` to generated C with `rules_lean`, recompiles it
for wasm32, and emits Emscripten module glue, WebAssembly, TypeScript
declarations, and a deployment manifest. The exported dispatcher implements
the runtime's UTF-8 `String -> String` application boundary.

The fixture is kept as a standalone module rather than wrapped in a test that
starts Bazel recursively. That avoids a second Bazel server, hidden Nix work,
and configuration behavior that differs from a real downstream root.
