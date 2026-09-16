import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createLeanWasmModule from "./io_dispatcher_wasm.mjs";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

type LeanWasmModule = Awaited<ReturnType<typeof createLeanWasmModule>>;

function consume(module: LeanWasmModule, handle: number): { readonly status: number; readonly body: string } {
  assert.notEqual(handle, 0, "adapter result allocation failed");
  try {
    const status = module._lean_wasm_result_status(handle);
    const pointer = module._lean_wasm_result_ptr(handle);
    const length = module._lean_wasm_result_len(handle);
    return { status, body: decoder.decode(module.HEAPU8.subarray(pointer, pointer + length)) };
  } finally {
    module._lean_wasm_result_drop(handle);
  }
}

function invoke(module: LeanWasmModule, input: string): { readonly status: number; readonly body: string } {
  const bytes = encoder.encode(input);
  const pointer = module._lean_wasm_alloc(bytes.byteLength);
  assert.notEqual(pointer, 0);
  try {
    module.HEAPU8.set(bytes, pointer);
    return consume(module, module._lean_wasm_invoke(pointer, bytes.byteLength));
  } finally {
    module._lean_wasm_free(pointer);
  }
}

test("the IO dispatcher mode unwraps successes and contains Lean IO failures", async () => {
  const errors: string[] = [];
  const wasmBinary = await readFile(new URL("./io_dispatcher_wasm.wasm", import.meta.url));
  const module = await createLeanWasmModule({
    noInitialRun: true,
    wasmBinary,
    printErr: value => errors.push(value),
  });
  assert.deepEqual(consume(module, module._lean_wasm_initialize()), { status: 0, body: "" });
  assert.deepEqual(invoke(module, "Lean λ"), { status: 0, body: "io:Lean λ" });
  for (const value of [40, 41]) {
    const result = invoke(module, "state");
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.body), {initial: 40, value: String(value)});
  }
  assert.deepEqual(consume(module, module._lean_wasm_initialize()), { status: 0, body: "" });
  assert.deepEqual(JSON.parse(invoke(module, "state").body), {initial: 40, value: "42"});
  assert.deepEqual(invoke(module, "fail"), {
    status: 2,
    body: "Lean IO dispatcher failed; see stderr for the Lean exception",
  });
  assert.match(errors.join("\n"), /requested IO failure/);
  module._lean_wasm_finalize();
});
