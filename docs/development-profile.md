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
diagnostics. **Stop** closes the client; **Restart** starts a clean compiler.

Full library loading is a large download and a cold import can take tens of
seconds. The client deadline defaults to two minutes and is configurable.

## Module compatibility

The compiler runtime and module files must use the same Lean commit and 32-bit
object layout. The build produces non-GMP wasm32-compatible module artifacts
with a matching native 32-bit Lean toolchain. Installed 64-bit Lean artifacts
cannot replace them.

`lean_wasm_module_library` compiles user packages for the interpreter;
`lean_wasm_module_bundle` packages complete module sets into compressed packs.
The client verifies their manifests and digests before mounting them in the
virtual filesystem. See the [Bazel guide](../bazel/lean_wasm/README.md) for source
and cached package dependencies.

## Service model and limits

`DevelopmentCompilerClient.compile` replaces a named document and reuses unchanged
command snapshots. `execute` retains successful cells in a named session; executed
I/O is not rolled back on an error. `closeDocument` and `closeSession` release that
state. `reset` drops all documents and sessions. Imported environments remain
cached until the worker is disposed.

Source-size, recursion, heartbeat, and wall-clock limits bound normal requests.
Idle disposal first shuts down Lean's task manager and its pthread workers. The
browser host owns each pthread directly; startup failure, cancellation, and
shutdown terminate those children before their outer worker. A running request
or deadline requires a new compiler instance.

Hard interruption still depends on the browser's direct `Worker.terminate()`
behavior. Chromium 153 and WebKit 26.6 can leave a tight non-yielding WebAssembly
loop running after that call; Firefox 155 stops the same test. The browser tests
retain this explicit capability check and release its loop cooperatively, while
compiler functionality runs in fresh browser instances. See also
[WebKit issue 289686](https://bugs.webkit.org/show_bug.cgi?id=289686).

This profile does not implement the Lean language-server protocol, package
discovery, persistent browser package caching, or a browser package manager. Native processes,
unrestricted sockets, and host-filesystem access are unavailable. Imported
metaprograms can use only facilities linked into the compiler and exposed by its
browser host.
