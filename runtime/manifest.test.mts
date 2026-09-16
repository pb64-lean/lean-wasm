import assert from "node:assert/strict";
import test from "node:test";
import { ManifestError } from "./errors.mjs";
import { validateManifest } from "./manifest.mjs";

const valid = () => ({
  schemaVersion: 1,
  runtimeAbi: 1,
  id: "example.application",
  leanVersion: "4.34.0",
  leanRevision: "293d5d0c0c3f3dded4688b3ccd6a33939ac5102b",
  target: "wasm32-emscripten",
  wordBits: 32,
  profile: "application",
  files: { glue: "application.mjs", wasm: "application.wasm", types: "application.d.mts" },
  sha256: { glue: "0".repeat(64), wasm: "1".repeat(64) },
  features: { memoryGrowth: true, threads: false, exceptions: "wasm" },
  capabilities: ["fetch", "timer"],
  entryModule: "Example.Main",
  modules: ["Example.Main", "Example.Model"],
  exports: ["_lean_wasm_invoke"],
});

test("manifest validation normalizes and freezes a compatible application", () => {
  const manifest = validateManifest(valid(), { profile: "application", threads: false, capabilities: ["timer"] });
  assert.equal(manifest.wordBits, 32);
  assert.deepEqual(manifest.capabilities, ["fetch", "timer"]);
  assert.ok(Object.isFrozen(manifest));
  assert.ok(Object.isFrozen(manifest.features));
  assert.ok(Object.isFrozen(manifest.files));
  assert.ok(Object.isFrozen(manifest.sha256));
  assert.ok(Object.isFrozen(manifest.capabilities));
  assert.ok(Object.isFrozen(manifest.modules));
  assert.ok(Object.isFrozen(manifest.exports));
});

test("manifest validation rejects incompatible ABI, target, capabilities and artifacts", () => {
  assert.throws(() => validateManifest({ ...valid(), runtimeAbi: 2 }), ManifestError);
  const { sha256: _sha256, ...withoutIntegrity } = valid();
  assert.throws(() => validateManifest(withoutIntegrity), /must authenticate/);
  assert.throws(() => validateManifest({ ...valid(), wordBits: 64 }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), capabilities: ["timer", "timer"] }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), capabilities: ["process"] }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), features: { memoryGrowth: true, threads: false, exceptions: "javascript" } }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), entryModule: "Missing" }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), sha256: { glue: "0".repeat(64), wasm: "bad" } }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), sha256: { wasm: "0".repeat(64) } }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), exports: ["not-an-export"] }), /invalid Emscripten export/);
  assert.throws(() => validateManifest({ ...valid(), moduleData: ["Init.olean"] }), ManifestError);
  assert.throws(() => validateManifest({ ...valid(), memory: { initial: 1 } }), /unknown field memory/);
  assert.throws(() => validateManifest({ ...valid(), files: { ...valid().files, map: "application.map" } }), /unknown field map/);
  assert.throws(
    () => validateManifest({ ...valid(), files: { ...valid().files, glue: "\ud800.mjs" } }),
    error => error instanceof ManifestError && /unpaired UTF-16 surrogate/.test(error.message),
  );
  assert.throws(() => validateManifest(valid(), { leanRevision: "0".repeat(40) }), /Lean revision mismatch/);
});

test("development module data requires the matching compiler layout", () => {
  const compiler = {
    ...valid(), profile: "development", emscriptenVersion: "6.0.9", checksOleanRevision: true, useGmp: false,
    features: { ...valid().features, threads: true },
  };
  const manifest = validateManifest({ ...compiler, moduleData: ["Init.olean", "Init.olean.server", "Init.olean.private", "Init.ir.sig", "Init.ir"] });
  assert.deepEqual(manifest.moduleData, ["Init.olean", "Init.olean.server", "Init.olean.private", "Init.ir.sig", "Init.ir"]);
  assert.ok(Object.isFrozen(manifest.moduleData));
  assert.throws(
    () => validateManifest({ ...compiler, moduleData: ["Init.ir", "Init.ir"] }),
    /manifest\.moduleData contains duplicates/,
  );
  assert.throws(() => validateManifest({ ...compiler, useGmp: true }), /non-GMP/);
  assert.throws(() => validateManifest({ ...compiler, checksOleanRevision: false }), /checked module revisions/);
  assert.throws(() => validateManifest({ ...compiler, features: valid().features }), /threaded compiler/);
});
