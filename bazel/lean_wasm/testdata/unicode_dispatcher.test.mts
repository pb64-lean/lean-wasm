import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createLeanWasmModule from "./unicode_dispatcher_wasm.mjs";

test("AOT infers the compiler initializer for a quoted Unicode module containing dots", async () => {
  const wasmBinary = await readFile(new URL("./unicode_dispatcher_wasm.wasm", import.meta.url));
  const module = await createLeanWasmModule({noInitialRun: true, wasmBinary});
  const initialized = module._lean_wasm_initialize();
  assert.equal(module._lean_wasm_result_status(initialized), 0);
  module._lean_wasm_result_drop(initialized);
  const input = new TextEncoder().encode("輸入");
  const pointer = module._lean_wasm_alloc(input.length);
  module.HEAPU8.set(input, pointer);
  const result = module._lean_wasm_invoke(pointer, input.length);
  module._lean_wasm_free(pointer);
  try {
    assert.equal(module._lean_wasm_result_status(result), 0);
    const start = module._lean_wasm_result_ptr(result);
    assert.equal(new TextDecoder().decode(module.HEAPU8.subarray(start, start + module._lean_wasm_result_len(result))), "已初始化 λ:輸入");
  } finally {
    module._lean_wasm_result_drop(result);
    module._lean_wasm_finalize();
  }
});
