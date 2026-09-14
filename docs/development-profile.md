# Browser-hosted Lean development

The optional development profile runs Lean's parser, elaborator, kernel, tactics,
and executable-code interpreter in a persistent browser worker. Ordinary AOT
applications do not use this profile or download its module data.

## Run the example

```sh
bazel run //examples/development:serve
```

Open <http://127.0.0.1:8081/examples/development/>. The server listens on
`0.0.0.0`; set `PORT` to choose another port. It supplies the cross-origin
isolation headers required by the shared-memory runtime. Remote access requires
HTTPS because a plain-HTTP LAN origin is not a secure context.

The page initially loads `Init`. Add `?libraries=full` to load `Std` and `Lean`.
Enter a source document and select **Check source**. The service supports
declarations, theorems, tactics, macros, and `#eval`, and returns positioned
diagnostics. **Stop** terminates the worker; **Restart** starts a clean compiler.

Full library loading is a large download and a cold import can take tens of
seconds. The client deadline defaults to two minutes and is configurable.

## Module compatibility

The compiler runtime and module files must use the same Lean commit and 32-bit
object layout. The build therefore produces non-GMP wasm32-compatible `.olean`
and `.ir` files with a matching native 32-bit Lean toolchain. Installed 64-bit
Lean artifacts cannot replace them.

`lean_wasm_module_bundle` packages paired module files into bounded compressed
packs. The client verifies the pack manifest and digest before mounting the files
in Emscripten's virtual filesystem. Additional packages, import modes, or Lean
revisions require matching bundles and linked initializer or interpreter support.

## Service model and limits

`LeanWasm.Development.Service` exposes initialization, compilation, status,
reset, and disposal through a `String -> IO String` dispatcher. The TypeScript
client runs it through the worker transport. Each request compiles a complete
source document against an imported environment; declarations from one request
do not enter the next. The service retains at most four import sets.

Source-size, recursion, heartbeat, and wall-clock limits bound normal requests.
Because metaprograms may ignore cooperative cancellation, a timeout stops the
worker and requires a new compiler instance.

This profile is a compiler service rather than a full IDE. It does not implement
incremental documents, the Lean language-server protocol, package discovery,
persistent package caching, or a browser package manager. Native processes,
unrestricted sockets, and host-filesystem access are unavailable. Imported
metaprograms can use only facilities linked into the compiler and exposed by its
browser host.
