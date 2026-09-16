# Architecture

## Build and deployment

The AOT profile uses Lean's C backend:

```text
Lean source
  -> native Lean elaboration and LCNF-to-C compilation
  -> Emscripten compilation with a matching wasm32 Lean runtime
  -> manifest.json + application.mjs + application.wasm
```

The Bazel rule receives generated C from `rules_lean` and links it with `Init`,
`Std`, any requested executable `Lean` modules, the Lean runtime, and supported
native dependencies. The host compiler and target runtime must come from the
same Lean commit.

Ordinary AOT bundles do not ship Lean source, `.olean`, or `.ir` files. Those
artifacts remain build inputs. The browser development profile is the exception:
it loads compatible module data because it hosts Lean itself.

The generated `.wasm` is an Emscripten module, not a standalone WASI program.
Applications normally load it through the generated ES module factory and the
bundle manifest.

## Runtime interface

The low-level runtime accepts and returns bounded byte spans. `invokeText` adds a
strict UTF-8 `String` interface. Module initialization runs once, and disposing
an instance releases its results and runtime resources.

The manifest identifies the runtime ABI, Lean revision, target configuration,
entry point, browser capabilities, and digests of the JavaScript and Wasm files.
The loader checks these fields before initialization. The manifest must itself
come from a trusted source, normally HTTPS or an embedded application value.
The default importer uses a `blob:` URL for the checked module bytes. Content
Security Policies must allow it, or the application must supply a custom importer.

`LeanWasm.Application` provides a higher-level resident application runtime.
The model, update function, view function, effect continuations, and subscription
decoders stay in Wasm. `LeanApplicationClient` serializes commands through a
bounded queue, executes typed browser effects, reconciles subscriptions, rejects
stale completions, and disposes its resource scope.

Each Lean invocation is synchronous. Asynchronous effects resume through later
commands; they do not suspend arbitrary blocking Lean `IO`. Keep short updates on
the main thread and run long or non-cooperative computations in a worker.
Direct interruption remains subject to [browser termination limits](development-profile.md),
including for AOT applications and isolated computations.

## Browser facilities

Browser services are exposed as typed operations for fetch, timers, monotonic
time, storage, random bytes, console output, workers, a virtual filesystem, and
DOM access. The application manifest lists which operations a bundle may request.
Missing capabilities return typed errors.

Cancelable operations and opaque browser handles belong to resource scopes.
Disposing a scope aborts its outstanding work and releases its handles. The
virtual filesystem refers to an Emscripten-mounted filesystem; it does not grant
access to the user's host filesystem. Applications use Fetch, add a browser
transport such as WebSockets, or call an application proxy rather than opening
native sockets.

The capability list limits the typed host API. It is not a sandbox for arbitrary
Wasm or explicitly linked Emscripten JavaScript.

## Profiles

| Profile | Use | Requirements and limits |
| --- | --- | --- |
| AOT application | Default statically linked application | Static module graph; no Lean module data in the browser. |
| Worker-hosted AOT | Runs the same runtime off the main thread | Correlated requests, cancellation, and explicit worker disposal. |
| Shared-memory threads | Lean tasks using pthreads | Dedicated worker, secure context, cross-origin isolation, and explicit shutdown. |
| Dynamic modules | Loads declared Wasm side modules | Side modules must match the host ABI and digest; safe unloading and arbitrary native-library loading are not supported. |
| Browser development | Parser, elaborator, kernel, tactics, and interpreter | Large opt-in download with matching 32-bit `.olean` and `.ir` data; see [Browser-hosted Lean development](development-profile.md). |

## Web-framework boundary

The sibling `lean-web` project supplies semantic HTML, rendering, components,
forms, routing, stylesheets, documents, and native serving. Its `wasm_application`
build rule generates the dispatch export and browser entry from a Lean application
declaration. Execution can run in a worker or on the main thread. Components use
typed, composable effect interpreters for browser calls, HTTP, and subscriptions.

The adapter prepares changed component views and sends incremental updates to the
DOM renderer, preserving keyed elements, controls, and event bindings. It also
supports server-rendered hydration, independently mounted islands, and streamed
content. Foreign components can supply their own rendering and hydration adapters.

Lean application theorems do not verify the C/Emscripten toolchain, DOM adapter,
or browser rendering.
