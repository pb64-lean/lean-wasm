import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  decodeDevelopmentModulePack,
  DEVELOPMENT_PROTOCOL,
  DEVELOPMENT_MODULE_PACK_SCHEMA,
  DevelopmentCompilerClient,
  DevelopmentRuntimeError,
  loadDevelopmentModulePack,
  prepareDevelopmentModulePacks,
} from "./development.mjs";
import type { DevelopmentModulePackManifest, DevelopmentResponse } from "./development.mjs";
import type { EmscriptenLeanWasmModule } from "./loader.mjs";
import { parseWorkerMessage, successMessage } from "./worker-protocol.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const revision = "a".repeat(40);

interface BuiltPack {
  readonly manifest: DevelopmentModulePackManifest;
  readonly compressed: Uint8Array<ArrayBuffer>;
}

function buildPack(contents: Readonly<Record<string, string | Uint8Array>>, revisionValue = revision, legacyModules: readonly string[] = [], level?: number): BuiltPack {
  const files = Object.entries(contents)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  let offset = 0;
  const entries = files.map(([path, value]) => {
    const bytes = typeof value === "string" ? new Uint8Array(84 + encoder.encode(value).byteLength) : value;
    if (typeof value === "string") {
      bytes.set(encoder.encode("olean"));
      bytes[5] = 2;
      bytes.set(encoder.encode(revisionValue), 40);
      bytes.set(encoder.encode(value), 84);
    }
    const entry = { path, offset, size: bytes.byteLength, bytes };
    offset += bytes.byteLength;
    return entry;
  });
  const header = encoder.encode(JSON.stringify({
    schemaVersion: DEVELOPMENT_MODULE_PACK_SCHEMA,
    revision: revisionValue,
    wordBits: 32,
    useGmp: false,
    legacyModules,
    files: entries.map(({ path, offset: entryOffset, size }) => ({ path, offset: entryOffset, size })),
  }));
  const raw = new Uint8Array(4 + header.byteLength + offset);
  new DataView(raw.buffer).setUint32(0, header.byteLength, true);
  raw.set(header, 4);
  for (const entry of entries) raw.set(entry.bytes, 4 + header.byteLength + entry.offset);
  const compressed = Uint8Array.from(gzipSync(raw, {level}));
  const modules = files.filter(([path]) => path.endsWith(".olean")).length;
  return {
    manifest: {
      schemaVersion: DEVELOPMENT_MODULE_PACK_SCHEMA,
      revision: revisionValue,
      wordBits: 32,
      useGmp: false,
      file: "init-modules.pack.gz",
      bytes: compressed.byteLength,
      uncompressedBytes: raw.byteLength,
      sha256: createHash("sha256").update(compressed).digest("hex"),
      modules,
    },
    compressed,
  };
}

const validFiles = {
  "Init/Prelude.ir": "ir-data",
  "Init/Prelude.ir.sig": "ir-signature",
  "Init/Prelude.olean": "olean-data",
  "Init/Prelude.olean.private": "private-data",
  "Init/Prelude.olean.server": "server-data",
};

test("development module packs authenticate, validate, and mount complete Lean module artifacts", async () => {
  const built = buildPack(validFiles);
  const pack = await decodeDevelopmentModulePack(built.manifest, built.compressed, { expectedRevision: revision });
  assert.deepEqual(pack.files, [
    { path: "Init/Prelude.ir", size: 91 },
    { path: "Init/Prelude.ir.sig", size: 96 },
    { path: "Init/Prelude.olean", size: 94 },
    { path: "Init/Prelude.olean.private", size: 96 },
    { path: "Init/Prelude.olean.server", size: 95 },
  ]);
  assert.equal("contents" in pack.files[0]!, false);

  const directories: string[] = [];
  const writes = new Map<string, string>();
  const module = {
    FS: {
      mkdirTree: (path: string) => { directories.push(path); },
      writeFile: (path: string, bytes: Uint8Array) => { writes.set(path, decoder.decode(bytes.subarray(84))); },
    },
  } as unknown as EmscriptenLeanWasmModule;
  await prepareDevelopmentModulePacks([pack], { libraryRoot: "/lean" })(module);
  assert.ok(directories.includes("/lean/lib/lean"));
  assert.equal(writes.get("/lean/lib/lean/Init/Prelude.ir"), "ir-data");
  assert.equal(writes.get("/lean/lib/lean/Init/Prelude.olean"), "olean-data");
  assert.equal(writes.get("/lean/lib/lean/Init/Prelude.ir.sig"), "ir-signature");
  assert.equal(writes.get("/lean/lib/lean/Init/Prelude.olean.private"), "private-data");
  assert.equal(writes.get("/lean/lib/lean/Init/Prelude.olean.server"), "server-data");

  const damaged = Uint8Array.from(built.compressed);
  damaged[damaged.length - 1]! ^= 1;
  await assert.rejects(
    () => decodeDevelopmentModulePack(built.manifest, damaged),
    (error: unknown) => error instanceof DevelopmentRuntimeError && error.code === "pack" && /SHA-256 mismatch/.test(error.message),
  );
});

test("development module packs reject traversal, incomplete modules, mixed revisions, and duplicate mounts", async () => {
  const traversal = buildPack(Object.fromEntries(Object.entries(validFiles).map(([path, value]) => [path.replace("Init/Prelude", "../Bad"), value])));
  await assert.rejects(
    () => decodeDevelopmentModulePack(traversal.manifest, traversal.compressed),
    /invalid module path/,
  );
  for (const missing of Object.keys(validFiles)) {
    const incomplete = buildPack(Object.fromEntries(Object.entries(validFiles).filter(([path]) => path !== missing)));
    await assert.rejects(() => decodeDevelopmentModulePack(incomplete.manifest, incomplete.compressed), /file count/, missing);
  }
  const orphaned = buildPack(Object.fromEntries(Object.entries(validFiles).map(([path, value]) =>
    [path.endsWith(".ir.sig") ? "Other.ir.sig" : path, value])));
  await assert.rejects(() => decodeDevelopmentModulePack(orphaned.manifest, orphaned.compressed), /missing module artifact/);
  const legacy = buildPack(validFiles);
  await assert.rejects(() => decodeDevelopmentModulePack({...legacy.manifest, schemaVersion: 1}, legacy.compressed), /unsupported module pack schema/);

  const firstBuilt = buildPack(validFiles);
  const secondBuilt = buildPack(validFiles, "b".repeat(40));
  const first = await decodeDevelopmentModulePack(firstBuilt.manifest, firstBuilt.compressed);
  const second = await decodeDevelopmentModulePack(secondBuilt.manifest, secondBuilt.compressed);
  assert.throws(() => prepareDevelopmentModulePacks([first, second]), /different Lean revisions/);
  assert.throws(() => prepareDevelopmentModulePacks([first, first]), /occurs in more than one pack/);
});

test("development module loader resolves the authenticated pack beside its manifest", async () => {
  const built = buildPack(validFiles);
  const requested: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith("modules.json")) {
      return new Response(JSON.stringify(built.manifest), { status: 200 });
    }
    if (url.endsWith("init-modules.pack.gz")) return new Response(built.compressed, { status: 200 });
    return new Response("missing", { status: 404 });
  };
  const pack = await loadDevelopmentModulePack("https://example.test/runtime/modules.json", { fetch });
  assert.equal(pack.manifest.revision, revision);
  assert.deepEqual(requested, [
    "https://example.test/runtime/modules.json",
    "https://example.test/runtime/init-modules.pack.gz",
  ]);
});

test("development module loader resolves packs beside the final redirected manifest URL", async () => {
  const built = buildPack(validFiles);
  const redirectedManifest = new Response(JSON.stringify(built.manifest), { status: 200 });
  Object.defineProperty(redirectedManifest, "url", {
    value: "https://cdn.example.test/releases/v1/modules.json",
  });
  const requested: string[] = [];
  const fetch = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    requested.push(url);
    if (url === "https://app.example.test/latest/modules.json") return redirectedManifest;
    if (url === "https://cdn.example.test/releases/v1/init-modules.pack.gz") {
      return new Response(built.compressed, { status: 200 });
    }
    return new Response("missing", { status: 404 });
  };
  const pack = await loadDevelopmentModulePack("https://app.example.test/latest/modules.json", { fetch });
  assert.equal(pack.manifest.revision, revision);
  assert.deepEqual(requested, [
    "https://app.example.test/latest/modules.json",
    "https://cdn.example.test/releases/v1/init-modules.pack.gz",
  ]);
});

type Listener = (event: MessageEvent<unknown>) => void;

class FakeCompilerWorker {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  readonly operations: string[] = [];
  readonly requests: Record<string, unknown>[] = [];
  ignoreCompile = false;
  deferDispose = false;
  disposeRequests = 0;
  disposeReply?: () => void;
  terminated = false;

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let listeners = this.listeners.get(type);
    if (listeners === undefined) { listeners = new Set(); this.listeners.set(type, listeners); }
    listeners.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(value: unknown): void {
    if (this.terminated) throw new Error("worker terminated");
    if (value !== null && typeof value === "object" &&
        (value as { protocol?: unknown }).protocol === DEVELOPMENT_PROTOCOL) {
      queueMicrotask(() => this.emit("message", {
        protocol: DEVELOPMENT_PROTOCOL,
        kind: "ready",
        manifestId: "development-test",
        leanRevision: revision,
        modules: 1,
      }));
      return;
    }
    const message = parseWorkerMessage(value);
    if (message === null || message.kind !== "request") return;
    if (message.method === "dispose") {
      this.disposeRequests += 1;
      this.disposeReply = () => this.emit("message", successMessage(message.id, new Uint8Array()));
      if (!this.deferDispose) queueMicrotask(this.disposeReply);
      return;
    }
    const request = JSON.parse(decoder.decode(message.body)) as Record<string, unknown> & { operation: string; source?: string };
    this.requests.push(request);
    this.operations.push(request.operation);
    if (request.operation === "compile" && this.ignoreCompile) return;
    const response: DevelopmentResponse = {
      ok: true,
      accepted: request.operation === "compile",
      revision: request.operation === "compile" ? 1 : 0,
      cachedEnvironments: request.operation === "compile" ? 1 : 0,
      diagnostics: request.operation === "compile" ? [{
        severity: "information", message: request.source ?? "", line: 1, column: 0, endLine: 1, endColumn: 1,
      }] : [],
      error: "",
    };
    queueMicrotask(() => this.emit("message", successMessage(message.id, encoder.encode(JSON.stringify(response)))));
  }

  terminate(): void { this.terminated = true; }

  emit(type: string, data: unknown): void {
    const event = new MessageEvent(type, { data });
    for (const listener of this.listeners.get(type) ?? []) {
      if (typeof listener === "function") (listener as Listener)(event);
      else listener.handleEvent(event);
    }
  }
}

function clientOptions(deadlineMs = 100): Parameters<typeof DevelopmentCompilerClient.create>[1] {
  return {
    compilerManifestUrl: "https://example.test/compiler/manifest.json",
    moduleManifestUrls: ["https://example.test/compiler/modules.json"],
    deadlineMs,
  };
}

test("development compiler client initializes once and serializes typed commands", async () => {
  const worker = new FakeCompilerWorker();
  const client = await DevelopmentCompilerClient.create(worker as unknown as Worker, clientOptions());
  const [left, right] = await Promise.all([
    client.compile({ source: "#check Nat" }),
    client.compile({ source: "#check String" }),
  ]);
  assert.equal(left.accepted, true);
  assert.equal(left.diagnostics[0]?.message, "#check Nat");
  assert.equal(right.diagnostics[0]?.message, "#check String");
  assert.deepEqual(worker.operations, ["initialize", "compile", "compile"]);
  assert.deepEqual(Object.keys(worker.requests[0]!).sort(), [
    "fileName", "libraryRoot", "maxHeartbeats", "maxRecDepth", "operation", "session", "source",
  ]);
  await client.status();
  await client.reset();
  assert.deepEqual(worker.operations.slice(-2), ["status", "reset"]);
  await client.dispose();
  await client.dispose();
  assert.equal(client.closed, true);
  assert.equal(worker.terminated, true);
});

test("compiler sessions and document release share the serialized worker queue", async () => {
  const worker = new FakeCompilerWorker();
  const client = await DevelopmentCompilerClient.create(worker as unknown as Worker, clientOptions());
  await Promise.all([
    client.execute({ session: "left", source: "def shared := 41" }),
    client.execute({ session: "right", source: "def shared := 42" }),
  ]);
  assert.deepEqual(worker.requests.slice(1).map(request => [request.operation, request.session]),
    [["execute", "left"], ["execute", "right"]]);
  await client.closeSession("left");
  await client.closeDocument("Example.lean");
  assert.deepEqual(worker.operations.slice(-2), ["closeSession", "closeDocument"]);
  await assert.rejects(client.execute({ session: "", source: "#check Nat" }), /session/);
  await assert.rejects(client.closeDocument("λ".repeat(3000)), /UTF-8/);
  await client.dispose();
});

test("idle compiler disposal waits for runtime cleanup and shares concurrent completion", async () => {
  const worker = new FakeCompilerWorker();
  const client = await DevelopmentCompilerClient.create(worker as unknown as Worker, clientOptions());
  await client.initialize();
  worker.deferDispose = true;
  const closing = client.dispose();
  assert.equal(client.dispose(), closing);
  assert.equal(client.closed, true);
  assert.equal(worker.terminated, false);
  assert.equal(worker.disposeRequests, 1);
  await assert.rejects(client.status(), /disposed|closed/i);
  worker.disposeReply!();
  await closing;
  assert.equal(worker.terminated, true);
});

test("idle compiler disposal still terminates an unresponsive cleanup host", async () => {
  const worker = new FakeCompilerWorker();
  const client = await DevelopmentCompilerClient.create(worker as unknown as Worker, clientOptions());
  worker.deferDispose = true;
  await client.dispose();
  assert.equal(worker.terminated, true);
  assert.equal(worker.disposeRequests, 1);
});

test("compiler deadlines and explicit disposal immediately terminate work and reject pending calls", async () => {
  const timedWorker = new FakeCompilerWorker();
  const timed = await DevelopmentCompilerClient.create(timedWorker as unknown as Worker, clientOptions(20));
  await timed.initialize();
  timedWorker.ignoreCompile = true;
  await assert.rejects(
    () => timed.compile({ source: "partial def loop : Nat := loop", deadlineMs: 5 }),
    (error: unknown) => error instanceof DevelopmentRuntimeError && error.code === "deadline",
  );
  assert.equal(timed.closed, true);
  assert.equal(timedWorker.terminated, true);

  const stoppedWorker = new FakeCompilerWorker();
  const stopped = await DevelopmentCompilerClient.create(stoppedWorker as unknown as Worker, clientOptions());
  await stopped.initialize();
  stoppedWorker.ignoreCompile = true;
  const pending = stopped.compile({ source: "partial def loop : Nat := loop" });
  await new Promise<void>(resolve => queueMicrotask(resolve));
  await stopped.dispose();
  await assert.rejects(pending, /disposed|closed/i);
  assert.equal(stopped.closed, true);
  assert.equal(stoppedWorker.terminated, true);
});

test("module artifacts validate their own revision and require explicit legacy metadata", async () => {
  const wrongRevision = new Uint8Array(84);
  wrongRevision.set(encoder.encode("olean")); wrongRevision[5] = 2;
  wrongRevision.set(encoder.encode("b".repeat(40)), 40);
  const mixed = buildPack({...validFiles, "Init/Prelude.ir.sig": wrongRevision});
  await assert.rejects(decodeDevelopmentModulePack(mixed.manifest, mixed.compressed), /serialized module revision mismatch/);
  const legacyFiles = Object.fromEntries(Object.entries(validFiles).map(([path, value]) => [path, path.endsWith(".olean") ? value : new Uint8Array()]));
  const damaged = buildPack(legacyFiles);
  await assert.rejects(decodeDevelopmentModulePack(damaged.manifest, damaged.compressed), /disagree with compiled legacy\/module metadata/);
  const legacy = buildPack(legacyFiles, revision, ["Init/Prelude"]);
  const pack = await decodeDevelopmentModulePack(legacy.manifest, legacy.compressed);
  const paths: string[] = [];
  pack.mount({FS: {mkdirTree() {}, writeFile(path: string) { paths.push(path); }}} as unknown as EmscriptenLeanWasmModule);
  assert.deepEqual(paths, ["/lean/lib/lean/Init/Prelude.olean"]);
});


test("development initialization releases a ready worker when client construction fails", async () => {
  const worker = new FakeCompilerWorker();
  await assert.rejects(DevelopmentCompilerClient.create(worker as unknown as Worker, {
    ...clientOptions(), maxMessageBytes: 0,
  }), /maxMessageBytes/);
  assert.equal(worker.terminated, true);
});

test("pack decoding mounts the same compressed bytes that were authenticated", async () => {
  // Stored gzip blocks keep the same length across zlib versions.
  const built = buildPack(validFiles, revision, [], 0);
  const replacement = buildPack({...validFiles, "Init/Prelude.ir": "changed"}, revision, [], 0);
  assert.equal(replacement.compressed.length, built.compressed.length);
  const decoding = decodeDevelopmentModulePack(built.manifest, built.compressed);
  built.compressed.set(replacement.compressed);
  const writes = new Map<string, string>();
  (await decoding).mount({FS: {
    mkdirTree() {},
    writeFile(path: string, bytes: Uint8Array) { writes.set(path, decoder.decode(bytes.subarray(84))); },
  }} as unknown as EmscriptenLeanWasmModule);
  assert.equal(writes.get("/lean/lib/lean/Init/Prelude.ir"), "ir-data");
});

test("prepared module mounts keep the validated pack list", async () => {
  const built = buildPack(validFiles);
  const pack = await decodeDevelopmentModulePack(built.manifest, built.compressed);
  const packs = [pack];
  const mount = prepareDevelopmentModulePacks(packs);
  packs.push(pack);
  const paths: string[] = [];
  await mount({FS: {
    mkdirTree() {},
    writeFile(path: string) { paths.push(path); },
  }} as unknown as EmscriptenLeanWasmModule);
  assert.deepEqual(paths, pack.files.map(file => "/lean/lib/lean/" + file.path));
});
