import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { LeanApplicationClient } from "./application-client.mjs";
import { createDomCapability } from "./dom.mjs";
import { LEAN_WASM_SIDE_EXPORTS, LeanWasmDynamicHost, validateLeanWasmSideManifest } from "./dynamic.mjs";
import { BrowserEffectProvider } from "./effect-provider.mjs";
import { LeanWasmRuntime } from "./loader.mjs";
import type { LeanWasmManifest } from "./manifest.mjs";
import { decodePacket, encodeJsonPacket } from "./packet.mjs";
import { echoFixture, emscriptenEchoFixture } from "./test-fixture.mjs";

const revision = "eb6cafb7290e8bd5f2937522d8d804f58f02bafc";
const mainDigest = "1".repeat(64);
const sideDigest = "2".repeat(64);

function main(): LeanWasmManifest {
  return {
    schemaVersion: 1,
    runtimeAbi: 1,
    id: "dynamic.host",
    leanVersion: "4.35.0",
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
    leanVersion: "4.35.0",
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

async function dynamicFixture(link?: (scope: Record<string, unknown>, events: string[]) => void | Promise<void>) {
  const events: string[] = [];
  const bytes = echoFixture();
  const module = {
    ...await emscriptenEchoFixture(bytes),
    _lean_wasm_finalize() { events.push("host"); },
    FS: { mkdirTree() {}, writeFile() {}, unlink() { events.push("unlink"); } },
    async loadDynamicLibrary(_path: string, _flags: unknown, scope: Record<string, unknown>) {
      for (const name of LEAN_WASM_SIDE_EXPORTS) scope[name] = () => 0;
      scope.lean_wasm_side_abi_version = () => 1;
      scope.lean_wasm_side_dispose = () => { events.push("side"); };
      await link?.(scope, events);
      return true;
    },
  };
  const host = new LeanWasmDynamicHost(main(), LeanWasmRuntime.fromEmscriptenModule(module), module);
  const manifest = { ...side(), bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const options = { baseUrl: "https://example.test/", fetch: async () => new Response(bytes) };
  return { host, manifest, options, events, heap: module.HEAPU8 };
}

test("side-module input limits allow compact completion and split binding releases", async () => {
  const commands: string[] = [], errors: unknown[] = [];
  const ids = Array.from({length: 16}, (_, i) => String(i + 1));
  const releases: string[][] = [];
  const frame = (revision: string) => ({
    version: 2, kind: "frame", session: "s", revision, generation: revision, view: null,
    effects: [], subscriptions: [], resourceScopes: [], cancellations: [], outputs: [],
  });
  function dispatch(input: Uint8Array) {
    const {kind, session, scope, requestId, bindingIds} = JSON.parse(decodePacket(input).metadata);
    commands.push(kind);
    if (kind === "initialize") return {...frame("1"),
      effects: [{version: 2, requestId: "1", scope, resourceScope: null, operation: {kind: "domQuery", selector: "#node"}}],
      subscriptions: ids.map(bindingId => ({key: bindingId, bindingId, generation: "1", resourceScope: null,
        source: {kind: "dom", selector: "#node", eventType: "click",
          options: {capture: false, passive: false, once: false, preventDefault: false, stopPropagation: false}}})),
    };
    if (kind === "release") {
      releases.push(bindingIds);
      return {version: 2, kind: "released", session};
    }
    if (kind === "dispatch") return frame("3");
    if (kind === "dispose") return {version: 2, kind: "disposed", session, cancellations: []};
    assert.equal(kind, "completeLimit");
    assert.equal(requestId, "1");
    return frame("2");
  }
  const { host, manifest, options, heap } = await dynamicFixture(scope => {
    scope.lean_wasm_side_alloc = () => 1;
    scope.lean_wasm_side_invoke = (pointer: number, length: number) => {
      const reply = encodeJsonPacket(dispatch(heap.subarray(pointer, pointer + length)));
      heap.set(reply);
      return reply.length;
    };
    scope.lean_wasm_side_result_len = (length: number) => length;
  });
  const loaded = await host.loadSideModule({...manifest, dispatchType: "bytes"}, {...options, maxInputBytes: 128});
  const root = {querySelector: () => new EventTarget()} as unknown as Document;
  const dom = createDomCapability(root);
  const provider = new BrowserEffectProvider({dom}, {allowedCapabilities: ["dom"]});
  const client = new LeanApplicationClient(loaded, provider, {session: "s", root, onError: error => errors.push(error)});
  try {
    await client.initialize(null);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(errors, []);
    assert.deepEqual(commands, ["initialize", "completeLimit", "release", "release"]);
    assert.deepEqual(releases, [ids.slice(0, 8), ids.slice(8)]);
    assert.equal(client.activeEffects, 0);
    assert.equal(dom.handles.size, 0);
    assert.equal((await client.dispatch(null)).revision, "3");
  } finally {
    await client.dispose();
    await provider.dispose();
    host.dispose();
  }
});

test("dynamic hosts close loaded side modules synchronously before finalizing the runtime", async () => {
  const { host, manifest, options, events } = await dynamicFixture();
  const loaded = await host.loadSideModule(manifest, options);
  assert.equal(await host.loadSideModule(manifest, options), loaded);
  host.dispose();
  assert.equal(loaded.closed, true);
  assert.throws(() => loaded.invokeText("after disposal"), /closed/);
  host.dispose();
  assert.deepEqual(events, ["unlink", "side", "host"]);
});

test("failed side initialization drops the result and closes the unpublished adapter", async () => {
  const { host, manifest, options, events } = await dynamicFixture((scope, log) => {
    scope.lean_wasm_side_initialize = () => { log.push("init"); return 0; };
    // The generated adapter reports status 2 if allocation of the result handle failed.
    scope.lean_wasm_side_result_status = () => 2;
    scope.lean_wasm_side_result_drop = () => { log.push("drop"); };
  });
  await assert.rejects(host.loadSideModule(manifest, options), { phase: "initialization", status: 2 });
  assert.deepEqual(events, ["unlink", "init", "drop", "side"]);
  host.dispose();
  assert.deepEqual(events, ["unlink", "init", "drop", "side", "host"]);
});

test("host disposal waits for linking and closes the late adapter before finalization", async () => {
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { host, manifest, options, events } = await dynamicFixture(async (scope, log) => {
    scope.lean_wasm_side_initialize = () => { log.push("init"); return 0; };
    log.push("link started");
    start();
    await gate;
    log.push("link completed");
  });
  const loading = host.loadSideModule(manifest, options);
  await started;
  host.dispose();
  assert.equal(host.closed, true);
  assert.throws(() => host.invokeText("after disposal"), /closed/);
  assert.deepEqual(events, ["link started"]);
  release();
  await assert.rejects(loading, /host is closed/);
  host.dispose();
  assert.deepEqual(events, ["link started", "link completed", "unlink", "side", "host"]);
});
