import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import createLeanWasmModule from "./conformance_wasm.mjs";

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const maximumApplicationBytes = 8 * 1024 * 1024;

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
    assert.equal(result.status, 0);
    return result.body;
  } finally {
    module._lean_wasm_free(pointer);
  }
}

test("the AOT Wasm runtime preserves Lean values under repeated allocation pressure", async () => {
  const wasmBinary = await readFile(new URL("./conformance_wasm.wasm", import.meta.url));
  assert.ok(
    wasmBinary.byteLength <= maximumApplicationBytes,
    `conformance Wasm grew to ${wasmBinary.byteLength} bytes; expected at most ${maximumApplicationBytes}`,
  );
  const module = await createLeanWasmModule({ noInitialRun: true, wasmBinary });
  assert.deepEqual(consume(module, module._lean_wasm_initialize()), { status: 0, body: "" });
  try {
    const prefixCases = [
      ["layout:", ""],
      ["layout:a\0b", "a\0b"],
      ["layout:board", "board"],
      ["layout:list", "list"],
      ["layout:λ🙂𐐷", "λ🙂𐐷"],
    ] as const;
    for (let pass = 0; pass < 256; pass += 1) {
      for (const [input, expected] of prefixCases) {
        const response = JSON.parse(invoke(module, input)) as {
          readonly ok?: unknown;
          readonly payload?: unknown;
        };
        assert.equal(response.ok, true, `prefix dispatch pass ${pass} for ${JSON.stringify(input)}`);
        assert.equal(response.payload, expected, `prefix round trip pass ${pass} for ${JSON.stringify(input)}`);
      }
    }
    for (let pass = 0; pass < 4; pass += 1) {
      for (const source of ["", "abc", "λ🙂𐐷", "a\0b", "x".repeat(4096)]) {
        const bytes = JSON.parse(invoke(module, "bytes:" + source));
        assert.equal(bytes.ok, true);
        assert.equal(bytes.payload, true, "ByteArray copy, append, and sharing");
      }
      const response = JSON.parse(invoke(module, "lean-wasm.v1/conformance")) as {
        readonly ok?: unknown;
        readonly payload?: unknown;
      };
      assert.equal(response.ok, true);
      assert.equal(typeof response.payload, "object");
      const report = response.payload as {
        readonly passed?: unknown;
        readonly fixedWidth?: Record<string, unknown>;
        readonly usize?: Record<string, unknown>;
        readonly float?: Record<string, unknown>;
        readonly allocationChecksum?: unknown;
      };
      assert.equal(report.passed, true);
      assert.deepEqual(report.fixedWidth, {
        uint8: "1",
        uint16: "1",
        uint32: "1",
        uint64: "1",
        int8: "-128",
        int16: "-32768",
        int32: "-2147483648",
        int64: "-9223372036854775808",
      });
      assert.deepEqual(report.usize, { bits: 32, wrapped: "0", signedWrapped: "-2147483648" });
      assert.deepEqual(report.float, {
        resultBits: "4618722892845154304",
        specialValues: true,
      });
      assert.equal(report.allocationChecksum, "6442418176");
    }
  } finally {
    module._lean_wasm_finalize();
  }
});
