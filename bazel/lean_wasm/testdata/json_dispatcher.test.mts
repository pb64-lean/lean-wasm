import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createLeanWasmModule from "./json_dispatcher_wasm.mjs";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

type LeanWasmModule = Awaited<ReturnType<typeof createLeanWasmModule>>;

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

test("Lean.Data.Json parses and prints JSON through the Wasm adapter", async () => {
  const glue = await readFile(new URL("./json_dispatcher_wasm.mjs", import.meta.url));
  const wasmBinary = await readFile(new URL("./json_dispatcher_wasm.wasm", import.meta.url));
  const manifest = JSON.parse(
    await readFile(new URL("./json_dispatcher_wasm.manifest.json", import.meta.url), "utf8"),
  ) as { readonly sha256?: { readonly glue?: unknown; readonly wasm?: unknown } };
  assert.equal(
    manifest.sha256?.glue,
    createHash("sha256").update(glue).digest("hex"),
    "manifest must bind the exact Emscripten glue bytes",
  );
  assert.equal(
    manifest.sha256?.wasm,
    createHash("sha256").update(wasmBinary).digest("hex"),
    "manifest must bind the exact Wasm bytes",
  );
  const module = await createLeanWasmModule({
    noInitialRun: true,
    wasmBinary,
    // A supplied, authenticated binary must be authoritative. This deliberately unusable path
    // catches generated glue that silently ignores the incoming wasmBinary option and fetches or
    // reads the adjacent deployment artifact again.
    locateFile: path => `file:///lean-wasm-must-not-load/${path}`,
  });
  assert.equal(consumeResult(module, module._lean_wasm_initialize()), "");

  const input = encoder.encode(' { "value" : [true, null] } ');
  const pointer = module._lean_wasm_alloc(input.byteLength);
  assert.notEqual(pointer, 0);
  try {
    module.HEAPU8.set(input, pointer);
    const result = consumeResult(module, module._lean_wasm_invoke(pointer, input.byteLength));
    assert.equal(result, '{"value":[true,null]}');
  } finally {
    module._lean_wasm_free(pointer);
    module._lean_wasm_finalize();
  }
});
