import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ManifestError, WasmAbiError, WasmCallError } from "./errors.mjs";
import { LeanWasmRuntime, loadLeanWasm } from "./loader.mjs";
import type { EmscriptenModuleOptions } from "./loader.mjs";
import { echoFixture, emscriptenEchoFixture } from "./test-fixture.mjs";

const validManifest = () => ({
  schemaVersion: 1,
  runtimeAbi: 1,
  id: "fixture",
  leanVersion: "4.31.0",
  leanRevision: "24bef91f9a20a45f074729e869461d374687de1c",
  target: "wasm32-emscripten",
  wordBits: 32,
  profile: "application",
  files: { glue: "fixture.mjs", wasm: "fixture.wasm", types: "fixture.d.mts" },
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
  const originalBuffer = runtime.memory.buffer;
  assert.equal(runtime.invokeText("A🦀é\0z"), "A🦀é\0z");
  assert.notEqual(runtime.memory.buffer, originalBuffer);
  assert.deepEqual(runtime.invokeBytes(Uint8Array.of(0, 1, 2, 255)), Uint8Array.of(0, 1, 2, 255));
  runtime.dispose();
  assert.throws(() => runtime.invokeText("closed"), /runtime is closed/);
  runtime.dispose();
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

test("manifest loading imports generated glue and directs its factory to the declared Wasm", async () => {
  const imported: string[] = [];
  let factoryOptions: EmscriptenModuleOptions | undefined;
  const loaded = await loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/assets/fixture.manifest.json",
    importModule: async specifier => {
      imported.push(specifier);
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

test("a declared checksum is verified before the Wasm bytes reach the factory", async () => {
  const bytes = echoFixture();
  const checksum = createHash("sha256").update(bytes).digest("hex");
  let received: BufferSource | undefined;
  const fetchImpl = (async () => new Response(bytes, { status: 200 })) as typeof globalThis.fetch;
  const loaded = await loadLeanWasm({ ...validManifest(), sha256: { wasm: checksum } }, {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchImpl,
    importModule: async () => ({
      default: async (options?: EmscriptenModuleOptions) => {
        received = options?.wasmBinary;
        return emscriptenEchoFixture(options?.wasmBinary ?? bytes);
      },
    }),
  });
  assert.ok(received instanceof ArrayBuffer);
  assert.equal(loaded.runtime.invokeText("verified"), "verified");
  loaded.runtime.dispose();

  await assert.rejects(() => loadLeanWasm({ ...validManifest(), sha256: { wasm: "0".repeat(64) } }, {
    baseUrl: "https://example.test/fixture.manifest.json",
    fetch: fetchImpl,
    importModule: async () => ({ default: async () => emscriptenEchoFixture() }),
  }), /SHA-256 mismatch/);
});

test("manifest loading requires bases and a default Emscripten factory", async () => {
  await assert.rejects(() => loadLeanWasm(validManifest(), { importModule: async () => ({}) }), ManifestError);
  await assert.rejects(() => loadLeanWasm(validManifest(), {
    baseUrl: "https://example.test/fixture.manifest.json",
    importModule: async () => ({}),
  }), /default module factory/);
});

test("the AOT loader fails closed for dynamic and development manifests", async () => {
  await assert.rejects(() => loadLeanWasm({
    ...validManifest(),
    profile: "development",
    moduleData: ["Init.olean", "Init.ir"],
  }, {
    baseUrl: "https://example.test/fixture.manifest.json",
    importModule: async () => { throw new Error("must not import glue"); },
  }), /does not support the development deployment profile/);
});
