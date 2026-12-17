import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import test from "node:test";
import { ManifestError, WasmAbiError, WasmCallError } from "./errors.mjs";
import { LeanWasmRuntime, loadLeanWasm, loadLeanWasmManifest } from "./loader.mjs";
import type { EmscriptenModuleOptions } from "./loader.mjs";
import { echoFixture, emscriptenEchoFixture } from "./test-fixture.mjs";

const fixtureWasm = echoFixture();
const fixtureGlue = new TextEncoder().encode("export default function fixture() {}");
const fixtureChecksums = {
  glue: createHash("sha256").update(fixtureGlue).digest("hex"),
  wasm: createHash("sha256").update(fixtureWasm).digest("hex"),
};
const fetchFixture = (async input =>
  new Response(String(input).endsWith(".mjs") ? fixtureGlue : fixtureWasm, { status: 200 })) as typeof globalThis.fetch;

const validManifest = () => ({
  schemaVersion: 1,
  runtimeAbi: 1,
  id: "fixture",
  leanVersion: "4.35.0",
  leanRevision: "eb6cafb7290e8bd5f2937522d8d804f58f02bafc",
  target: "wasm32-emscripten",
  wordBits: 32,
  profile: "application",
  files: { glue: "fixture.mjs", wasm: "fixture.wasm", types: "fixture.d.mts" },
  sha256: fixtureChecksums,
  features: { memoryGrowth: true, threads: false, exceptions: "wasm" },
  capabilities: ["timer"],
  entryModule: "Fixture.Main",
  modules: ["Fixture.Main"],
  exports: [
    "_lean_wasm_abi_version",
    "_lean_wasm_initialize",
    "_lean_wasm_alloc",
    "_lean_wasm_free",
    "_lean_wasm_invoke",
    "_lean_wasm_result_status",
    "_lean_wasm_result_ptr",
    "_lean_wasm_result_len",
    "_lean_wasm_result_drop",
  ],
});

test("the Emscripten loader exchanges UTF-8 safely across memory growth", async () => {
  let factoryOptions: EmscriptenModuleOptions | undefined;
  const runtime = await LeanWasmRuntime.instantiateFactory(async options => {
    factoryOptions = options;
    return emscriptenEchoFixture();
  });
  assert.equal(factoryOptions?.noInitialRun, true);
  const originalMemoryBytes = runtime.memoryByteLength;
  assert.equal(runtime.invokeText("﻿A🦀é\0z"), "﻿A🦀é\0z");
  assert.ok(runtime.memoryByteLength > originalMemoryBytes);
  assert.equal(runtime.sharedMemory, false);
  assert.deepEqual(runtime.invokeBytes(Uint8Array.of(0, 1, 2, 127)), Uint8Array.of(0, 1, 2, 127));
  assert.throws(() => runtime.invokeBytes(Uint8Array.of(0xff)), /Lean call input is not valid UTF-8/);
  assert.throws(() => runtime.invokeBytes(Uint8Array.of(0xc0, 0x80)), /Lean call input is not valid UTF-8/);
  assert.throws(() => runtime.invokeText("\ud800"), /Lean call input contains an unpaired UTF-16 surrogate/);
  assert.throws(() => runtime.invokeText("\udc00"), /Lean call input contains an unpaired UTF-16 surrogate/);
  assert.throws(() => runtime.invokeText("\ud800A"), /Lean call input contains an unpaired UTF-16 surrogate/);
  runtime.dispose();
  assert.throws(() => runtime.invokeText("closed"), /runtime is closed/);
  runtime.dispose();
});

test("module disposal joins Lean work, terminates pthreads and releases loader resources once", async () => {
  const events: string[] = [];
  const module = await emscriptenEchoFixture();
  const runtime = await LeanWasmRuntime.instantiateFactory(async () => ({
    ...module,
    _lean_wasm_finalize: () => { events.push("finalize"); },
    PThread: { terminateAllThreads: () => { events.push("threads"); } },
  }), { onDispose: () => { events.push("release"); }, sharedMemory: false });
  runtime.dispose();
  runtime.dispose();
  assert.deepEqual(events, ["finalize", "threads", "release"]);
});

test("shared memory mismatches release pthreads before any Lean initialization", async () => {
  const events: string[] = [];
  const module = await emscriptenEchoFixture();
  await assert.rejects(LeanWasmRuntime.instantiateFactory(async () => ({
    ...module,
    _lean_wasm_initialize: () => { events.push("initialize"); return 0; },
    PThread: { terminateAllThreads: () => { events.push("threads"); } },
  }), { sharedMemory: true, onDispose: () => { events.push("release"); } }), /shared memory does not match/);
  assert.deepEqual(events, ["threads", "release"]);
});

test("the loader reports Lean failures and validates every returned memory span", async () => {
  const failed = await LeanWasmRuntime.instantiateFactory(async () =>
    emscriptenEchoFixture(echoFixture({ callStatus: 17, growMemory: false })));
  assert.throws(() => failed.invokeText("domain failure"), (error: unknown) =>
    error instanceof WasmCallError && error.status === 17 && error.message === "domain failure");
  const invalid = await LeanWasmRuntime.instantiateFactory(async () =>
    emscriptenEchoFixture(echoFixture({ resultPointerOffset: 65535, growMemory: false })));
  assert.throws(() => invalid.invokeText("outside"), WasmAbiError);
});

test("the loader enforces ABI and configured byte limits", async () => {
  await assert.rejects(() => LeanWasmRuntime.instantiateFactory(async () =>
    emscriptenEchoFixture(echoFixture({ abiVersion: 2 }))), /runtime ABI mismatch/);
  const runtime = await LeanWasmRuntime.instantiateFactory(async () =>
    emscriptenEchoFixture(echoFixture({ growMemory: false })), { maxInputBytes: 3, maxOutputBytes: 2 });
  assert.throws(() => runtime.invokeBytes(Uint8Array.of(1, 2, 3, 4)), /input exceeds/);
  assert.throws(() => runtime.invokeBytes(Uint8Array.of(1, 2, 3)), /result exceeds/);
});

test("null result handles and failed request allocation surface the adapter failure", async () => {
  const base = await emscriptenEchoFixture(echoFixture({ growMemory: false }));
  const nullHandle = {
    ...base,
    _lean_wasm_invoke: () => 0,
    _lean_wasm_result_status: (handle: number) => handle === 0 ? 2 : base._lean_wasm_result_status(handle),
    _lean_wasm_result_ptr: (handle: number) => handle === 0 ? 0 : base._lean_wasm_result_ptr(handle),
    _lean_wasm_result_len: (handle: number) => handle === 0 ? 0 : base._lean_wasm_result_len(handle),
  };
  const failedCall = LeanWasmRuntime.fromEmscriptenModule(nullHandle);
  assert.throws(() => failedCall.invokeText("request"), (error: unknown) =>
    error instanceof WasmCallError && error.status === 2);

  const failedAllocation = LeanWasmRuntime.fromEmscriptenModule({ ...base, _lean_wasm_alloc: () => 0 });
  assert.throws(() => failedAllocation.invokeText("request"), /could not allocate/);
});

test("standalone Wasm instantiation remains an explicit low-level path", async () => {
  const runtime = await LeanWasmRuntime.instantiateRaw(echoFixture());
  assert.equal(runtime.invokeText("raw"), "raw");
  runtime.dispose();
});

test("Wasm response loading falls back on a bad MIME type and never retries a throwing start", async () => {
  const runtime = await LeanWasmRuntime.instantiateRaw(new Response(echoFixture(), {
    headers: { "content-type": "application/octet-stream" },
  }));
  assert.equal(runtime.invokeText("fallback"), "fallback");
  runtime.dispose();

  // (module (import "env" "start" (func)) (start 0))
  const wasm = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 4, 1, 96, 0, 0,
    2, 13, 1, 3, 101, 110, 118, 5, 115, 116, 97, 114, 116, 0, 0,
    8, 1, 0,
  );
  let starts = 0;
  const failure = new Error("start failed");
  const response = new Response(wasm, { headers: { "content-type": "application/wasm" } });
  await assert.rejects(LeanWasmRuntime.instantiateRaw(response, {
    imports: { env: { start() { starts++; throw failure; } } },
  }), (error: unknown) => error instanceof WasmAbiError && error.cause === failure);
  assert.equal(starts, 1);
});

test("manifest loading imports generated glue and directs its factory to the declared Wasm", async () => {
  const imported: string[] = [];
  let factoryOptions: EmscriptenModuleOptions | undefined;
  const loaded = await loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/assets/fixture.manifest.json",
    fetch: fetchFixture,
    importModule: async (specifier, verifiedSource) => {
      imported.push(specifier);
      assert.deepEqual(verifiedSource, fixtureGlue);
      return {
        default: async (options?: EmscriptenModuleOptions) => {
          factoryOptions = options;
          return emscriptenEchoFixture();
        },
      };
    },
  });
  assert.deepEqual(imported, ["https://example.test/assets/fixture.mjs"]);
  assert.equal(factoryOptions?.noInitialRun, true);
  assert.equal(factoryOptions?.locateFile?.("fixture.wasm", "https://wrong.test/"), "https://example.test/assets/fixture.wasm");
  assert.equal(loaded.runtime.invokeText("ready"), "ready");
  loaded.runtime.dispose();
});

test("relative artifacts resolve beside the final redirected manifest URL", async () => {
  const redirectedManifest = new Response(JSON.stringify(validManifest()), { status: 200 });
  Object.defineProperty(redirectedManifest, "url", {
    value: "https://cdn.example.test/releases/v1/fixture.manifest.json",
  });
  const fetched: string[] = [];
  const fetchRedirect = (async input => {
    const url = String(input);
    fetched.push(url);
    if (url === "https://app.example.test/latest/fixture.manifest.json") return redirectedManifest;
    return fetchFixture(input);
  }) as typeof globalThis.fetch;
  const loaded = await loadLeanWasm("https://app.example.test/latest/fixture.manifest.json", {
    fetch: fetchRedirect,
    importModule: async (specifier, verifiedSource) => {
      assert.equal(specifier, "https://cdn.example.test/releases/v1/fixture.mjs");
      assert.deepEqual(verifiedSource, fixtureGlue);
      return { default: async () => emscriptenEchoFixture() };
    },
  });
  assert.deepEqual(fetched, [
    "https://app.example.test/latest/fixture.manifest.json",
    "https://cdn.example.test/releases/v1/fixture.mjs",
    "https://cdn.example.test/releases/v1/fixture.wasm",
  ]);
  loaded.runtime.dispose();
});

test("a validated manifest can be shared with a worker using its final response base", async () => {
  const redirectedManifest = new Response(JSON.stringify(validManifest()), { status: 200 });
  Object.defineProperty(redirectedManifest, "url", {
    value: "https://cdn.example.test/releases/v2/fixture.manifest.json",
  });
  const controller = new AbortController();
  let observedSignal: AbortSignal | null | undefined;
  const fetched = (async (_input, init) => {
    observedSignal = init?.signal;
    return redirectedManifest;
  }) as typeof globalThis.fetch;
  const loaded = await loadLeanWasmManifest("https://app.example.test/current/fixture.manifest.json", {
    expected: { profile: "application", threads: false },
    fetch: fetched,
    signal: controller.signal,
  });
  assert.equal(observedSignal, controller.signal);
  assert.equal(loaded.baseUrl?.href, "https://cdn.example.test/releases/v2/fixture.manifest.json");
  assert.equal(loaded.manifest.id, "fixture");
  assert.ok(Object.isFrozen(loaded.manifest));

  const aborted = new AbortController();
  const reason = new Error("deployment was cancelled");
  aborted.abort(reason);
  await assert.rejects(
    () => loadLeanWasmManifest(new Response(JSON.stringify(validManifest())), { signal: aborted.signal }),
    error => error === reason,
  );
});

test("fetched manifests reject nested and escaped duplicate keys and ill-formed Unicode", async () => {
  const encoded = JSON.stringify(validManifest());
  const nestedDuplicate = encoded.replace(
    '"glue":"fixture.mjs"',
    '"glue":"fixture.mjs","glue":"shadow.mjs"',
  );
  await assert.rejects(
    () => loadLeanWasmManifest(new Response(nestedDuplicate)),
    error => error instanceof ManifestError && /duplicate object key/.test(error.message),
  );

  const escapedDuplicate = encoded.replace(
    '"schemaVersion":1',
    '"schemaVersion":1,"schema\\u0056ersion":1',
  );
  await assert.rejects(
    () => loadLeanWasmManifest(new Response(escapedDuplicate)),
    error => error instanceof ManifestError && /duplicate object key/.test(error.message),
  );

  const unpairedSurrogate = encoded.replace(
    '"leanVersion":"4.35.0"',
    '"leanVersion":"\\ud800"',
  );
  await assert.rejects(
    () => loadLeanWasmManifest(new Response(unpairedSurrogate)),
    error => error instanceof ManifestError && /unpaired UTF-16 surrogate/.test(error.message),
  );

  const pairedSurrogate = encoded.replace(
    '"leanVersion":"4.35.0"',
    '"leanVersion":"4.35.0 \\ud83d\\ude80"',
  );
  const unicodeManifest = await loadLeanWasmManifest(new Response(pairedSurrogate));
  assert.equal(unicodeManifest.manifest.leanVersion, "4.35.0 🚀");
});

test("a declared checksum is verified before the Wasm bytes reach the factory", async () => {
  let received: BufferSource | undefined;
  let importedSource: Uint8Array | undefined;
  const loaded = await loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    importModule: async (_specifier, verifiedSource) => {
      importedSource = verifiedSource;
      return {
        default: async (options?: EmscriptenModuleOptions) => {
          received = options?.wasmBinary;
          return emscriptenEchoFixture(options?.wasmBinary ?? fixtureWasm);
        },
      };
    },
  });
  assert.deepEqual(importedSource, fixtureGlue);
  assert.ok(received instanceof ArrayBuffer);
  assert.equal(loaded.runtime.invokeText("verified"), "verified");
  loaded.runtime.dispose();

  await assert.rejects(() => loadLeanWasm({ ...validManifest(), sha256: { ...fixtureChecksums, wasm: "0".repeat(64) } }, {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    importModule: async () => ({ default: async () => emscriptenEchoFixture() }),
  }), /SHA-256 mismatch/);
});

test("portable checksum verification yields and honors loader cancellation", async () => {
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
  try {
    const largeWasm = new Uint8Array(2 * 1024 * 1024);
    const fetchLarge = (async input =>
      new Response(String(input).endsWith(".mjs") ? fixtureGlue : largeWasm, { status: 200 })) as typeof globalThis.fetch;
    const controller = new AbortController();
    const reason = new Error("deployment checksum cancelled");
    setTimeout(() => controller.abort(reason), 0);

    await assert.rejects(() => loadLeanWasm(validManifest(), {
      baseUrl: "http://example.test/fixture.manifest.json",
      fetch: fetchLarge,
      signal: controller.signal,
      importModule: async () => { throw new Error("cancelled bundle must not import glue"); },
    }), error => error === reason);
  } finally {
    if (cryptoDescriptor === undefined) delete (globalThis as { crypto?: Crypto }).crypto;
    else Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
  }
});

test("manifest, glue, and Wasm downloads are bounded before deployment", async () => {
  const manifestJson = JSON.stringify(validManifest());
  await assert.rejects(() => loadLeanWasm(new Response(manifestJson, { status: 200 }), {
    baseUrl: "https://example.test/fixture.manifest.json",
    maxManifestBytes: new TextEncoder().encode(manifestJson).byteLength - 1,
    fetch: fetchFixture,
  }), /deployment manifest exceeds/);

  await assert.rejects(() => loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    maxGlueBytes: fixtureGlue.byteLength - 1,
    fetch: fetchFixture,
    importModule: async () => { throw new Error("oversized glue must not be imported"); },
  }), /Emscripten glue exceeds/);

  await assert.rejects(() => loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    maxWasmBytes: fixtureWasm.byteLength - 1,
    fetch: fetchFixture,
    importModule: async () => { throw new Error("oversized Wasm must not import glue"); },
  }), /WebAssembly module exceeds/);
});

test("manifest loading requires bases and a default Emscripten factory", async () => {
  await assert.rejects(() => loadLeanWasm(validManifest(), { importModule: async () => ({}) }), ManifestError);
  await assert.rejects(() => loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    importModule: async () => ({}),
  }), /default module factory/);
  await assert.rejects(() => loadLeanWasm({
    ...validManifest(),
    exports: [...validManifest().exports, "_missing_declared_export"],
  }, {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    importModule: async () => ({ default: async () => emscriptenEchoFixture() }),
  }), /does not provide declared export _missing_declared_export/);
});

test("the AOT loader fails closed for dynamic and development manifests", async () => {
  await assert.rejects(() => loadLeanWasm({
    ...validManifest(),
    profile: "development",
    emscriptenVersion: "6.0.9",
    checksOleanRevision: true,
    useGmp: false,
    features: { ...validManifest().features, threads: true },
    moduleData: ["Init.olean", "Init.olean.server", "Init.olean.private", "Init.ir.sig", "Init.ir"],
  }, {
    baseUrl: "https://example.test/fixture.manifest.json",
    importModule: async () => { throw new Error("must not import glue"); },
  }), /does not support the development deployment profile/);

  await assert.rejects(() => loadLeanWasm({
    ...validManifest(),
    features: { ...validManifest().features, threads: true },
  }, {
    baseUrl: "https://example.test/fixture.manifest.json",
    importModule: async () => { throw new Error("must not import glue"); },
  }), /threaded applications must load in a cross-origin isolated browser worker/);
});

for (const failure of ["oversized glue", "HTTP error", "network failure"]) {
  test(`${failure} cancels and unlocks a pending Wasm body`, async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({cancel() { cancelled = true; }});
    await assert.rejects(loadLeanWasm(validManifest(), {
      baseUrl: "https://example.test/fixture.manifest.json",
      fetch: async input => {
        if (String(input).endsWith(".wasm")) return new Response(body);
        if (failure === "network failure") throw new Error("network failure");
        return new Response(fixtureGlue, {status: failure === "HTTP error" ? 503 : 200});
      },
      maxGlueBytes: fixtureGlue.length - 1,
    }), /Emscripten glue exceeds|HTTP 503|network failure/);
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });
}

test("cancellation during glue import prevents factory invocation", async () => {
  const controller = new AbortController();
  const reason = new Error("stopped while importing");
  let calls = 0;
  await assert.rejects(loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    signal: controller.signal,
    importModule: async () => {
      controller.abort(reason);
      return {default: () => { calls++; return emscriptenEchoFixture(); }};
    },
  }), error => error === reason);
  assert.equal(calls, 0);
});

test("aborting a stalled glue import immediately revokes the threaded script URL", async t => {
  for (const [name, value] of Object.entries({crossOriginIsolated: true, Worker: class {}})) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {configurable: true, value});
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const create = t.mock.method(URL, "createObjectURL", () => "blob:thread-script");
  const revoke = t.mock.method(URL, "revokeObjectURL", () => {});
  const manifest = validManifest();
  manifest.features.threads = true;
  const controller = new AbortController();
  const reason = new Error("import stalled");
  let started!: () => void;
  const importing = new Promise<void>(resolve => { started = resolve; });
  const load = loadLeanWasm(manifest, {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    signal: controller.signal,
    importModule() { started(); return new Promise(() => {}); },
  });
  await importing;
  assert.equal(create.mock.callCount(), 1);
  controller.abort(reason);
  await assert.rejects(Promise.race([load, new Promise(resolve => setImmediate(resolve))]), error => error === reason);
  assert.deepEqual(revoke.mock.calls.map(call => call.arguments), [["blob:thread-script"]]);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("an abandoned importer can reject after cancellation without an unhandled rejection", async () => {
  const controller = new AbortController();
  const reason = new Error("cancel import");
  let fail!: (error: Error) => void;
  await assert.rejects(loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    signal: controller.signal,
    importModule() {
      controller.abort(reason);
      return new Promise((_, reject) => { fail = reject; });
    },
  }), error => error === reason);
  fail(new Error("late rejection"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("cancellation during module preparation terminates threads before Lean initialization", async () => {
  const controller = new AbortController();
  const reason = new Error("stopped during preparation");
  const module = await emscriptenEchoFixture();
  const events: string[] = [];
  await assert.rejects(loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchFixture,
    signal: controller.signal,
    importModule: async () => ({default: () => ({
      ...module,
      _lean_wasm_initialize() { events.push("initialize"); return module._lean_wasm_initialize(); },
      PThread: {terminateAllThreads() { events.push("terminate"); }},
    })}),
    prepareModule() { controller.abort(reason); },
  }), error => error === reason);
  assert.deepEqual(events, ["terminate"]);
});
