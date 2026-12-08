import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createModule from "./app_wasm.mjs";

test("the standalone consumer initializes and dispatches through its WASM bundle", async () => {
  const wasmBinary = await readFile(new URL("./app_wasm.wasm", import.meta.url));
  const wasm = await createModule({ noInitialRun: true, wasmBinary });

  function consume(handle) {
    assert.notEqual(handle, 0);
    try {
      assert.equal(wasm._lean_wasm_result_status(handle), 0);
      const start = wasm._lean_wasm_result_ptr(handle);
      const end = start + wasm._lean_wasm_result_len(handle);
      return new TextDecoder().decode(wasm.HEAPU8.subarray(start, end));
    } finally {
      wasm._lean_wasm_result_drop(handle);
    }
  }

  assert.equal(consume(wasm._lean_wasm_initialize()), "");
  const input = new TextEncoder().encode("λ");
  const ptr = wasm._lean_wasm_alloc(input.length);
  try {
    assert.notEqual(ptr, 0);
    wasm.HEAPU8.set(input, ptr);
    assert.equal(consume(wasm._lean_wasm_invoke(ptr, input.length)), "Lean received: λ");
  } finally {
    wasm._lean_wasm_free(ptr);
    wasm._lean_wasm_finalize();
  }
});
