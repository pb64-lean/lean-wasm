import assert from "node:assert/strict";
import test from "node:test";
import { LEAN_WASM_SIDE_EXPORTS, validateLeanWasmSideManifest } from "./dynamic.mjs";
import type { LeanWasmManifest } from "./manifest.mjs";

const revision = "24bef91f9a20a45f074729e869461d374687de1c";
const mainDigest = "1".repeat(64);
const sideDigest = "2".repeat(64);

function main(): LeanWasmManifest {
  return {
    schemaVersion: 1,
    runtimeAbi: 1,
    id: "dynamic.host",
    leanVersion: "4.31.0-pre",
    leanRevision: revision,
    target: "wasm32-emscripten",
    wordBits: 32,
    profile: "dynamic",
    emscriptenVersion: "6.0.9",
    checksOleanRevision: true,
    useGmp: false,
    files: { glue: "host.mjs", wasm: "host.wasm", types: "host.d.mts" },
    sha256: { glue: "0".repeat(64), wasm: mainDigest },
    features: { memoryGrowth: true, threads: true, exceptions: "wasm" },
    capabilities: ["virtual-filesystem"],
    entryModule: "Host",
    modules: ["Host"],
    exports: [],
  };
}

function side(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runtimeAbi: 1,
    id: "dynamic.side",
    leanVersion: "4.31.0-pre",
    leanRevision: revision,
    emscriptenVersion: "6.0.9",
    target: "wasm32-emscripten",
    wordBits: 32,
    profile: "dynamic",
    file: "side_library.side.wasm",
    bytes: 4096,
    sha256: sideDigest,
    main: { id: "dynamic.host", wasmSha256: mainDigest },
    features: { threads: true, exceptions: "wasm", useGmp: false },
    entryModule: "Side",
    modules: ["Side"],
    exports: [...LEAN_WASM_SIDE_EXPORTS],
    dispatchMode: "io",
  };
}

test("side manifests bind an exact dynamic main artifact and adapter ABI", () => {
  const result = validateLeanWasmSideManifest(side(), main());
  assert.equal(result.main.wasmSha256, mainDigest);
  assert.equal(result.dispatchMode, "io");
  assert.equal(validateLeanWasmSideManifest({...side(), dispatchType: "bytes"}, main()).dispatchType, "bytes");
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.main));
  assert.ok(Object.isFrozen(result.features));
  assert.ok(Object.isFrozen(result.modules));
  assert.ok(Object.isFrozen(result.exports));
});

test("side manifests reject different mains, traversal, extra fields and adapter drift", () => {
  assert.throws(() => validateLeanWasmSideManifest({...side(), dispatchType: "invalid"}, main()), /dispatchType/);
  assert.throws(
    () => validateLeanWasmSideManifest({ ...side(), main: { id: "other", wasmSha256: mainDigest } }, main()),
    /different main runtime artifact/,
  );
  assert.throws(() => validateLeanWasmSideManifest({ ...side(), file: "../side.side.wasm" }, main()), /local.*basename/);
  assert.throws(() => validateLeanWasmSideManifest({ ...side(), extra: true }, main()), /unknown field extra/);
  assert.throws(
    () => validateLeanWasmSideManifest({ ...side(), exports: LEAN_WASM_SIDE_EXPORTS.slice(1) }, main()),
    /exact dynamic adapter ABI/,
  );
});
