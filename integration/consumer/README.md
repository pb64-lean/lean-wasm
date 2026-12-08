# Bzlmod consumer

This standalone module uses lean-wasm's public Bazel API.
[MODULE.bazel](MODULE.bazel) configures its dependencies and toolchains;
[BUILD.bazel](BUILD.bazel) builds the application bundle and runs its dispatcher in Node.js.

From this directory:

```sh
bazel build //:app_wasm
bazel test //... --lockfile_mode=error
```
