# Bzlmod consumer

This standalone module uses lean-wasm's public Bazel API.
[MODULE.bazel](MODULE.bazel) configures its dependencies and toolchains;
[BUILD.bazel](BUILD.bazel) builds the application bundle.

From this directory:

```sh
bazel build //:app_wasm
```
