# Counter application

`Counter.dispatch` is a complete pure update/view boundary for a browser UI.
The main browser thread retains the last returned model and sends one request
for each user action to a dedicated module worker:

```text
41|2|increment
```

The fields are the current count, current positive step, and command. Supported
commands are `increment`, `decrement`, `reset`, and `step=N`. The response is:

```json
{
  "ok": true,
  "protocolVersion": 1,
  "model": { "count": "43", "step": "2" },
  "view": {
    "countText": "43",
    "summary": "Count 43; step 2",
    "canReset": true
  }
}
```

Integer fields are strings so JavaScript does not lose Lean `Int` or `Nat`
precision. Display and error strings use `LeanWasm.Wire.jsonString`, which
escapes HTML-significant characters. The `counter_wasm` target exports the
generic runtime adapter backed by `lean_wasm_counter_dispatch`.

The worker owns the Emscripten module and its linear memory. The page uses the
runtime's binary worker protocol, and a page-lifetime resource scope terminates
the worker and rejects pending calls on `pagehide`. The main thread fetches,
bounds, and validates the manifest once, then gives that exact metadata and its
final redirect URL to the worker. Both realms compare the generated glue and
WebAssembly SHA-256 digests in the ready handshake, preventing a stable bundle
name from hiding mixed policy or artifacts during a rolling deployment.

The Bazel `site` target stages the browser payload in a dedicated directory.
The development server exposes that directory, which contains the generated
Wasm module and manifest, compiled JavaScript, HTML, CSS, and runtime modules.
Lean sources, compiler artifacts, declarations, and unrelated runfiles are not
part of its document root.

The same dispatcher accepts `lean-wasm.v1/conformance`. The page invokes that
operation through the worker during startup and only becomes ready after the
wasm32 runtime passes its representation-sensitive checks, including exact
integers, UTF-8, persistent and mutable values, closures, thunks, exception
handling (including an `IO` throw/catch during initialization), `Std.Http`,
`Std.HashMap`, executable `Lean.Data.Json`, and 32-bit
`USize` behavior.

Startup also performs real asynchronous host effects. Lean encodes typed clock
and DOM requests containing a generation-tagged scope. The main thread's
`BrowserEffectProvider` checks the generated manifest allowlist, executes the
browser adapters, and returns typed completions. The completions go back through
the worker, where Lean strictly decodes them. The DOM handle returned for the
runtime-inspection row is then sent through Lean in a second request that changes
the row's visible text before the page reports that the host bridge passed.
