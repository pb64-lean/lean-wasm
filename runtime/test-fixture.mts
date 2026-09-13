function leb(value: number): number[] {
  const result: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    result.push(byte);
  } while (value !== 0);
  return result;
}

function vector(items: readonly number[][]): number[] {
  return [...leb(items.length), ...items.flat()];
}

function section(id: number, body: number[]): number[] {
  return [id, ...leb(body.length), ...body];
}

function name(value: string): number[] {
  const bytes = new TextEncoder().encode(value);
  return [...leb(bytes.length), ...bytes];
}

function type(parameters: number[], results: number[]): number[] {
  return [0x60, ...leb(parameters.length), ...parameters, ...leb(results.length), ...results];
}

function exported(nameValue: string, kind: number, index: number): number[] {
  return [...name(nameValue), kind, ...leb(index)];
}

function body(instructions: number[]): number[] {
  const value = [0x00, ...instructions, 0x0b];
  return [...leb(value.length), ...value];
}

export interface EchoFixtureOptions {
  readonly abiVersion?: number;
  readonly callStatus?: number;
  readonly growMemory?: boolean;
  readonly resultPointerOffset?: number;
}

export function echoFixture(options: EchoFixtureOptions = {}): Uint8Array<ArrayBuffer> {
  const abiVersion = options.abiVersion ?? 1;
  const callStatus = options.callStatus ?? 0;
  const pointerOffset = options.resultPointerOffset ?? 0;
  const i32 = 0x7f;
  const types = vector([
    type([], [i32]),
    type([i32], [i32]),
    type([i32, i32], []),
    type([i32, i32], [i32]),
    type([i32], []),
  ]);
  const functions = [0, 1, 2, 0, 3, 1, 1, 1, 4].map(index => leb(index));
  const memory = vector([[0x00, ...leb(1)]]);
  const globals = vector([
    [i32, 0x01, 0x41, ...leb(1024), 0x0b],
    [i32, 0x01, 0x41, 0x00, 0x0b],
    [i32, 0x01, 0x41, 0x00, 0x0b],
  ]);
  const exports = vector([
    exported("memory", 0x02, 0),
    exported("lean_wasm_abi_version", 0x00, 0),
    exported("lean_wasm_alloc", 0x00, 1),
    exported("lean_wasm_free", 0x00, 2),
    exported("lean_wasm_initialize", 0x00, 3),
    exported("lean_wasm_invoke", 0x00, 4),
    exported("lean_wasm_result_status", 0x00, 5),
    exported("lean_wasm_result_ptr", 0x00, 6),
    exported("lean_wasm_result_len", 0x00, 7),
    exported("lean_wasm_result_drop", 0x00, 8),
  ]);
  const grow = options.growMemory === false ? [] : [0x41, 0x01, 0x40, 0x00, 0x1a];
  const status = [
    0x20, 0x00,
    0x41, 0x02,
    0x46,
    0x04, i32,
    0x41, ...leb(callStatus),
    0x05,
    0x41, 0x00,
    0x0b,
  ];
  const resultPointer = pointerOffset === 0
    ? [0x23, 0x01]
    : [0x23, 0x01, 0x41, ...leb(pointerOffset), 0x6a];
  const code = vector([
    body([0x41, ...leb(abiVersion)]),
    body([0x23, 0x00, 0x23, 0x00, 0x20, 0x00, 0x6a, 0x24, 0x00]),
    body([]),
    body([0x41, 0x01]),
    body([0x20, 0x00, 0x24, 0x01, 0x20, 0x01, 0x24, 0x02, ...grow, 0x41, 0x02]),
    body(status),
    body(resultPointer),
    body([0x23, 0x02]),
    body([]),
  ]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, types),
    ...section(3, vector(functions)),
    ...section(5, memory),
    ...section(6, globals),
    ...section(7, exports),
    ...section(10, code),
  ]);
}

export async function emscriptenEchoFixture(
  source: BufferSource = echoFixture(),
): Promise<EmscriptenLeanWasmModule> {
  const { instance } = await WebAssembly.instantiate(source);
  const wasm = instance.exports as Record<string, WebAssembly.ExportValue>;
  const memory = wasm.memory;
  if (!(memory instanceof WebAssembly.Memory)) throw new TypeError("fixture does not export memory");
  const required = (name: string): ((...args: number[]) => number | void) => {
    const value = wasm[name];
    if (typeof value !== "function") throw new TypeError(`fixture does not export ${name}`);
    return value as (...args: number[]) => number | void;
  };
  const module = {
    _lean_wasm_abi_version: required("lean_wasm_abi_version"),
    _lean_wasm_initialize: required("lean_wasm_initialize"),
    _lean_wasm_alloc: required("lean_wasm_alloc"),
    _lean_wasm_free: required("lean_wasm_free"),
    _lean_wasm_invoke: required("lean_wasm_invoke"),
    _lean_wasm_result_status: required("lean_wasm_result_status"),
    _lean_wasm_result_ptr: required("lean_wasm_result_ptr"),
    _lean_wasm_result_len: required("lean_wasm_result_len"),
    _lean_wasm_result_drop: required("lean_wasm_result_drop"),
    _lean_wasm_finalize: () => {},
  };
  Object.defineProperty(module, "HEAPU8", {
    configurable: false,
    enumerable: true,
    get: () => new Uint8Array(memory.buffer),
  });
  return module as unknown as EmscriptenLeanWasmModule;
}
import type { EmscriptenLeanWasmModule } from "./loader.mjs";
