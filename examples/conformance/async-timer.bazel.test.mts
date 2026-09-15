import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createLeanWasmModule from "./async_timer_wasm.mjs";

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

function invoke(module: LeanWasmModule, input: string): string {
  const bytes = encoder.encode(input);
  const pointer = module._lean_wasm_alloc(bytes.byteLength);
  assert.notEqual(pointer, 0);
  try {
    module.HEAPU8.set(bytes, pointer);
    const result = consume(module, module._lean_wasm_invoke(pointer, bytes.byteLength));
    assert.equal(result.status, 0, result.body);
    return result.body;
  } finally {
    module._lean_wasm_free(pointer);
  }
}

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitFor(module: LeanWasmModule, operation: string, expected: string): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (invoke(module, operation) === expected) return;
    await delay(1);
  }
  assert.fail(`${operation} did not become ${expected}`);
}

test("Std.Async timers resolve and stop in the browser-compatible Wasm runtime", async () => {
  const wasmBinary = await readFile(new URL("./async_timer_wasm.wasm", import.meta.url));
  const module = await createLeanWasmModule({ noInitialRun: true, wasmBinary });
  assert.deepEqual(consume(module, module._lean_wasm_initialize()), { status: 0, body: "" });
  try {
    const nativeErrors = invoke(module, "native-errors").split("\n");
    assert.equal(nativeErrors.length, 34);
    for (const result of nativeErrors) {
      assert.match(result, /^[a-z-]+:native (TCP sockets|UDP sockets|DNS operations|process signals|system operations) are unavailable in the browser$/);
    }
    assert.equal(invoke(module, "sleep:200"), "started");
    assert.equal(invoke(module, "sleep-status"), "pending");
    await delay(10);
    assert.equal(invoke(module, "sleep-status"), "pending");
    await waitFor(module, "sleep-status", "completed");

    assert.equal(invoke(module, "cancellable:40"), "started");
    await waitFor(module, "cancellable-status", "pending");
    assert.equal(invoke(module, "stop"), "stopped");
    await waitFor(module, "cancellable-status", "cancelled");

    assert.equal(invoke(module, "cancellable:2147483648"), "started");
    await waitFor(module, "cancellable-status", "pending");
    await delay(10);
    assert.equal(invoke(module, "cancellable-status"), "pending");
    assert.equal(invoke(module, "stop"), "stopped");
    await waitFor(module, "cancellable-status", "cancelled");

    assert.equal(invoke(module, "interval"), "started");
    await waitFor(module, "interval-status", "completed:3");
    await delay(30);
    assert.equal(invoke(module, "interval-status"), "completed:3");

    const originalSetTimeout = globalThis.setTimeout;
    let finalizedTimerFired = false;
    const instrumentedSetTimeout = ((
      callback: (...args: unknown[]) => void,
      milliseconds?: number,
      ...args: unknown[]
    ) => originalSetTimeout(() => {
      if (milliseconds === 37) finalizedTimerFired = true;
      callback(...args);
    }, milliseconds)) as typeof globalThis.setTimeout;
    globalThis.setTimeout = instrumentedSetTimeout;
    try {
      assert.equal(invoke(module, "sleep:37"), "started");
      module._lean_wasm_finalize();
      await new Promise<void>(resolve => originalSetTimeout(resolve, 60));
      assert.equal(finalizedTimerFired, false);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  } finally {
    module._lean_wasm_finalize();
  }
});
