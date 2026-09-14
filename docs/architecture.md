# Architecture and support contract

## Host and target graphs

Lean source is elaborated and checked by the native, revision-pinned Lean
toolchain. `rules_lean` retains the generated application C closure. The
`lean_wasm_binary` rule recompiles that closure with Emscripten and statically
links wasm32 builds of `Init`, `Std`, executable `Lean`, the Lean runtime and
initialization support, and libuv.

The target libraries are produced from the pinned Lean source tree with Lean's
maintained `stdlib.make` source-to-C pipeline. This avoids both the bootstrapping
`stage0` C snapshot, which can lag the source tree, and replaying installed `.ir`
files, which no longer retain every postponed body after their original build.
The Nix build verifies the host compiler revision before generating current C,
then compiles `Init`, `Std`, and executable `Lean` code with the same pointer
width, exception model, allocator, and threading profile as the runtime.

The resulting application deployment contains:

```text
manifest.json ── identifies ──> Emscripten module factory (.mjs)
                                      │
                                      └── instantiates application.wasm
                                                │
                     length-delimited UTF-8 ABI │
                                                ▼
                                      compiled Lean dispatcher
```

`.olean` and `.ir` remain build inputs. They are deployment inputs only for the
separate development profile; native dynamic modules are compiled Wasm.

## Stable application ABI

Runtime ABI 1 exposes initialization, allocation, invocation, result inspection,
result disposal, and finalization functions. Requests and results are byte spans;
the default application convention treats them as strict UTF-8 strings.
`invokeText` rejects unpaired JavaScript UTF-16 surrogates rather than allowing
`TextEncoder` to replace them silently. Returned data is copied before its result
handle is released. Every span and configured size limit is checked on the
JavaScript side, and the loader refreshes Emscripten's heap view after memory
growth.

The Emscripten factory remains part of the deployment. The `.wasm` file is not a
standalone WASI module: it has imports supplied by generated glue and the browser
environment. `instantiateRaw` exists only for deliberately standalone modules
that expose the same low-level ABI.

Module initializers run once before invocation. A runtime instance cannot be
reinitialized after finalization. The loader checks the exported runtime ABI and
the actual shared-memory mode. The build records SHA-256 digests for the final
Emscripten glue and Wasm, and the loader executes the manifest-bound glue bytes
and gives the manifest-bound Wasm bytes to its factory without a second fetch.
The loader uses Web Crypto when it is available and a tested, cooperative,
cancellable SHA-256 implementation on plain-HTTP development origins where
`SubtleCrypto` is absent.
The digests bind a bundle and detect mixed or corrupt assets; authenticity is
rooted in how the application obtains the manifest, normally HTTPS or an
embedded trusted value.
The worker example fetches and bounds that manifest once on the main thread,
then passes the validated value and its final redirect URL to the worker. The
same object therefore governs both the main-thread capability allowlist and the
worker's authenticated artifact load, including during a rolling deployment.
The default browser importer uses a temporary `blob:` module URL, so a strict
production Content Security Policy must permit `blob:` in `script-src`; a custom
importer receives the authenticated bytes and is responsible for executing them.
Manifest validation checks the declared target,
word width, exception mode, Lean revision, and capability requirements. The
JSON decoder rejects duplicate keys after escape decoding, unpaired surrogate
escapes, and more than 128 nested containers before schema validation. The
Bazel link separately proves that generated application C and the wasm32 runtime
come from the same Lean commit; the browser conformance report then observes the
32-bit `USize` behavior of the produced module.

## Browser capabilities

The TypeScript host represents fetch, timers, monotonic time, storage, random
bytes, console output, worker calls, virtual-file reads and mutations, and DOM
operations as explicit capabilities. DOM query and creation return handles owned
by the request scope; a query with no match returns the typed unit value.
Applications can inject replacements for deterministic tests or omit capabilities
they do not grant. Missing capabilities fail with typed errors.

The manifest capability list is an allowlist for this typed effect protocol. It
is not a general browser sandbox: Emscripten glue still imports the facilities
needed to instantiate Wasm, locate its module, and report stdout, stderr, or
aborts, and a target can explicitly link an Emscripten JavaScript library.
Deployments that run adversarial code must also inventory module imports and use
appropriate browser isolation.

The Fetch adapter preserves the standard HTTP method, headers, and body. A
`Std.Http.Request` uses `.v11` as a version-neutral compatibility sentinel because
Fetch neither accepts a requested HTTP version nor reveals the negotiated
response version. Responses expose `Std.Http.Status`, `Std.Http.Headers`, and the
body separately; callers supply a version if they convert one to
`Std.Http.Response`.

Fetch and virtual-file operations have byte limits. Timers, fetches, and worker
calls accept cancellation. DOM nodes, worker endpoints and other JavaScript
values use opaque generation-tagged handles retained by resource scopes.
Disposing a scope first aborts its work and then releases resources in reverse
acquisition order. A stale handle cannot name a later value that reuses the same
slot. A provider borrows an injected or DOM-owned handle table: disposal releases
that provider's scoped entries without invalidating a table shared by another
provider.

Manifest, Emscripten glue, and Wasm downloads also have configurable limits
which are enforced while their response streams are read. The defaults are 1,
64, and 512 MiB respectively.

`LeanWasm.Application.Description` owns initialization, state transitions, views,
effect continuations and subscription decoders. These functions and the model
stay in the Wasm heap. The browser receives versioned frames, scoped operations
and generation-tagged binding IDs through the byte-span ABI. It sends event
snapshots and effect completions back to the resident dispatcher.

`LeanApplicationClient` serializes commands through a bounded queue. Effects
execute concurrently, but their completions enter that same queue. A replaced or
cancelled effect cannot update a newer continuation. Subscription changes remove
old listeners, and disposal cancels work and releases handles. Overflow is an
explicit error. Browser events do not synchronously reenter Lean while it is
already executing a transition.

Each individual Lean invocation is synchronous. The scheduler supports asynchronous
application behavior through continuations; it does not suspend arbitrary native
blocking `IO`. Long computations belong in workers. A host can terminate a worker
when cooperative cancellation cannot interrupt a synchronous invocation.

The sibling `lean-web` module supplies the UI framework. Its Wasm backend uses
these resident applications with the existing semantic HTML representation,
incremental renderer, forms, routing, stylesheets and native server. Event handlers
remain Lean closures; the wire carries binding addresses rather than function
implementations. The backend shares the existing DOM host rather than duplicating
a UI framework inside the execution runtime.

The framework's current UI adapter invokes Wasm on the main thread and sends a
complete serialized view to the incremental DOM renderer. Its component effect
adapter supports HTTP; component-level subscriptions require further adaptation
and are explicitly rejected, even though the underlying runtime supports
subscriptions. The Wasm UI backend performs client rendering without server-view
hydration. Worker placement, incremental view messages and broader framework
effects remain separate integration work.

The virtual filesystem adapter refers to an Emscripten-mounted filesystem. It
does not grant access to the user's host filesystem. Fetch and WebSockets are the
appropriate browser transports; native TCP, process creation, and dynamic native
libraries are outside the application profile.

## Profiles

| Profile | Status | Deployment contract |
| --- | --- | --- |
| AOT application | Implemented | Static module graph, generated Emscripten factory and wasm32 module; no Lean module data in the browser. |
| Worker-hosted AOT | Implemented | The same application runtime behind correlated binary worker requests, cancellation and explicit disposal. |
| Shared-memory threads | Implemented, opt-in | Separate pthread runtime, bounded worker pool, worker-only loading, cross-origin isolation and explicit shutdown. |
| Dynamic modules | Implemented, opt-in | Separately served native Wasm modules against a declared main-module import set, with digest/ABI validation and one-time initialization. |
| Browser development | Implemented, opt-in | Persistent compiler worker with parser, elaborator, kernel, interpreter and exact 32-bit `.olean`/`.ir` module packs. |
| Direct JavaScript backend | Out of scope | Would require a new LCNF backend and compatible value, arithmetic, string, ownership and exception semantics. |

`loadLeanWasm` defaults to application loading. Dynamic and development engines
require an explicit matching `expected.profile`. Shared-memory profiles load in
a dedicated worker on a secure, cross-origin isolated origin. Their server must
supply COOP and COEP headers; localhost development is supported. The loader
checks actual shared memory before initializing Lean and terminates the pthread
pool during disposal.

Dynamic applications declare side libraries at build time. The build extracts
their actual Wasm imports, exports those symbols from the host, and packages
each side module against the final host digest. This avoids exporting every
compiler helper and exceeding browser limits. A side module may be downloaded
later, but it must match that declared ABI. Modules stay linked until the host
worker is disposed; arbitrary native-library loading and safe unloading are not
provided.

## Assurance boundary

The conformance application differentially exercises representation-sensitive
behavior: arbitrary `Nat` and `Int`, wrapping `UInt64` and target-width `USize`,
UTF-8 scalar/byte behavior, aliased array updates, higher-order closures, thunks,
mutable references, algebraic `Except`, current `Std.HashMap` and `Std.Http` code,
and a module from executable `Lean`. Module initialization separately performs
and catches a real `IO` exception before the runtime accepts calls. Chromium
tests execute this report, the typed
asynchronous host protocol, and an interactive Lean reducer through the generated
deployment.

Dynamic string inputs also exercise character-list conversion and reconstruction.
This found an upstream 32-bit boxing error: the empty list was represented as a
boxed `UInt32` instead of a scalar constructor. The runtime patch also gives shell
exit values their proper `UInt32` unboxing. The same fixes apply to the native
32-bit module producer and the Wasm runtime.

These tests establish concrete compatibility evidence. They do not prove the C
backend, Emscripten, Blink, or the host adapter correct. A visual theorem still
needs the semantic-view preservation and browser-model correspondence assumed by
that theorem.
