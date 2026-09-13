import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createReleaseModule from "./init_dispatcher_wasm.mjs";
import createDebugModule from "./init_dispatcher_debug_wasm.mjs";

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const maximumLightweightReleaseBytes = 3 * 1024 * 1024;

type LeanWasmModule = Awaited<ReturnType<typeof createReleaseModule>>;

function consumeResult(module: LeanWasmModule, handle: number): string {
  assert.notEqual(handle, 0, "adapter result allocation failed");
  try {
    assert.equal(module._lean_wasm_result_status(handle), 0);
    const pointer = module._lean_wasm_result_ptr(handle);
    const length = module._lean_wasm_result_len(handle);
    return decoder.decode(module.HEAPU8.subarray(pointer, pointer + length));
  } finally {
    module._lean_wasm_result_drop(handle);
  }
}

async function exercise(
  createModule: typeof createReleaseModule,
  wasmBinary: Uint8Array,
): Promise<void> {
  const module = await createModule({ noInitialRun: true, wasmBinary });
  assert.equal(consumeResult(module, module._lean_wasm_initialize()), "");
  const input = encoder.encode("Lean λ🚀");
  const pointer = module._lean_wasm_alloc(input.byteLength);
  assert.notEqual(pointer, 0);
  try {
    module.HEAPU8.set(input, pointer);
    assert.equal(
      consumeResult(module, module._lean_wasm_invoke(pointer, input.byteLength)),
      "Lean λ🚀|usize=32|nat=1208925819614629174718521",
    );
  } finally {
    module._lean_wasm_free(pointer);
    module._lean_wasm_finalize();
  }
}

test("the Init-only release profile stays lightweight and executes exact Lean values", async () => {
  const wasm = await readFile(new URL("./init_dispatcher_wasm.wasm", import.meta.url));
  assert.ok(
    wasm.byteLength <= maximumLightweightReleaseBytes,
    `Init-only release Wasm grew to ${wasm.byteLength} bytes; expected at most ${maximumLightweightReleaseBytes}`,
  );
  await exercise(createReleaseModule, wasm);
});

test("the debug profile emits a usable adjacent WebAssembly source map", async () => {
  const wasm = await readFile(new URL("./init_dispatcher_debug_wasm.wasm", import.meta.url));
  const sourceMapBytes = await readFile(new URL("./init_dispatcher_debug_wasm.wasm.map", import.meta.url));
  const sourceMap = JSON.parse(decoder.decode(sourceMapBytes)) as {
    readonly version?: unknown;
    readonly sources?: unknown;
    readonly sourcesContent?: unknown;
  };
  assert.equal(sourceMap.version, 3);
  assert.ok(Array.isArray(sourceMap.sources));
  assert.ok(sourceMap.sources.some(source =>
    typeof source === "string" && source.endsWith("/InitDispatcher.c")));
  assert.ok(Array.isArray(sourceMap.sourcesContent));
  const applicationSource = sourceMap.sources.findIndex(source =>
    typeof source === "string" && source.endsWith("/InitDispatcher.c"));
  assert.match(sourceMap.sourcesContent[applicationSource] as string, /lean_wasm_init_dispatch/);

  const compiled = await WebAssembly.compile(wasm);
  const urls = WebAssembly.Module.customSections(compiled, "sourceMappingURL");
  assert.equal(urls.length, 1);
  assert.equal(decoder.decode(urls[0]), "#init_dispatcher_debug_wasm.wasm.map");
  await exercise(createDebugModule, wasm);
});
