# Browser-hosted Lean development

The optional development profile runs Lean’s parser, elaborator, kernel, tactics
and executable-code interpreter in a persistent browser worker. Ordinary AOT
applications do not depend on this profile or download its module data.

## Run the editor example

```sh
bazel run //examples/development:serve
```

Open <http://127.0.0.1:8081/examples/development/>. The server binds to `0.0.0.0`
and supplies the cross-origin isolation headers required by the shared-memory
runtime. `PORT` changes the listening port. Access from another machine requires
HTTPS: a plain-HTTP LAN address is not a secure context for shared memory.

The default page loads the `Init` environment. Add `?libraries=full` to load
`Std` and `Lean` as well. Enter declarations, theorems, tactics, macros or `#eval`
commands and select **Check source**. Diagnostics include source positions.
**Stop** terminates the worker, including a computation that does not yield;
**Restart** creates a new compiler instance.

This is a large optional deployment. The full compiler and its module data have
separate downloads, and a cold import of `Lean` can take tens of seconds. The
client’s default command deadline is two minutes and can be configured.

## Build and artifact compatibility

The compiler and native module producer use the same pinned Lean commit as the
application runtime. The compiler profile builds a pthread-enabled wasm32
runtime with Lean’s serialized-module revision check enabled. A separate native
32-bit, non-GMP Lean toolchain produces `.olean` and `.ir` files whose compacted
object representation matches that runtime. Installed 64-bit Lean artifacts
are not substituted for these files.

The 32-bit build patches static scalar-literal layout and thread stack sizing in
both bootstrap and current runtime sources. It embeds the exact commit in both
compiler stages. The Emscripten runtime retains the application port’s ABI fixes;
unavailable native socket operations return explicit errors.
The native producer disables memory-mapped imports to avoid fragmenting its
32-bit address space. Its installation check imports `Lean`, checks a theorem,
and evaluates the platform word width with the installed executable.

`lean_wasm_compiler_binary` links the compiler service. A native build tool reads
Lean’s environment metadata to collect declaration, boxed-wrapper, custom-export,
foreign-function and module-initializer symbols. The linker exports their
intersection with symbols present in the target archives. Compiler-generated
helpers are not indiscriminately exported: doing so exceeds browser export-count
limits.

`lean_wasm_module_bundle` packages paired environment and interpreter files into
compressed packs. Packaging checks their serialized header, allocator format and
revision. A pack manifest identifies its revision, 32-bit layout, non-GMP format,
module count, sizes and SHA-256 digest. The browser verifies the compressed bytes
before decompression, then validates bounded sizes, paths, pairings and offsets.
It mounts the files in Emscripten’s virtual filesystem before Lean initialization.
The compiler also checks serialized revisions when importing modules.

The initial distributed packs contain exported environment data and executable
IR. They support the selected `.exported` import mode. A different import mode,
additional packages or another Lean revision requires matching artifacts and
native initializer/dispatch support; a public `.olean` file alone is insufficient.

## Service and client

`LeanWasm.Development.Service` exports a `String → IO String` dispatcher for
initialization, compilation, status, reset and disposal. Its TypeScript client,
`DevelopmentCompilerClient`, runs that dispatcher through the existing worker
transport. Compilation returns structured errors, warnings and information
messages, including `#eval` results.

Each request compiles a complete source document against an imported environment.
The service caches at most four distinct import sets. Definitions from the
submitted document do not leak into the next request. Reset advances the service
revision; restart or disposal releases the worker and its retained environments.
The cache deliberately refuses a fifth import set instead of retaining an
unbounded number of imported environments.

Requests have source-size, recursion and heartbeat defaults. Lean source can
change options and metaprograms need not cooperate with cancellation, so the
client additionally enforces a wall-clock deadline by terminating the worker.
A timed-out or stopped instance must be recreated. The main thread remains
available for editing and cancellation while Lean runs.

## Boundaries

This profile supplies a resident compiler service, not a complete Lean IDE. It
does not implement incremental document snapshots, the Lean language-server
protocol, package discovery, persistent package caching, or a general browser
package manager. New declarations can execute through the interpreter without
running a C compiler in the browser. Native process creation, unrestricted
network sockets and host-filesystem access are unavailable.

Imported metaprograms execute with the facilities linked into the compiler and
its virtual filesystem. Download digests detect incompatible or mixed assets;
they do not make untrusted Lean packages safe. The worker boundary supplies
termination and browser isolation, not a theorem about arbitrary metaprograms.

The browser test exercises new valid and invalid theorems, exact large-integer
and Unicode evaluation, reuse of an imported environment, full `Lean` imports,
a newly defined tactic macro, and stopping a running computation. Unit tests
cover malformed packs, revision and digest mismatches, worker deadlines and
lifecycle behavior. These checks test the produced deployment; they do not
establish compiler correctness for all Lean programs.
