import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  APPLICATION_WORKER_PROTOCOL,
  connectLeanApplicationWorker,
  installLeanApplicationWorker,
} from "./application-worker.mjs";
import type { LeanWasmManifest } from "./manifest.mjs";
import { requestMessage, successMessage, WORKER_PROTOCOL } from "./worker-protocol.mjs";
import { echoFixture, emscriptenEchoFixture } from "./test-fixture.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function manifest(glueDigest = "0".repeat(64), wasmDigest = "1".repeat(64)): LeanWasmManifest {
  return {
    schemaVersion: 1,
    runtimeAbi: 1,
    id: "application.worker.test",
    leanVersion: "4.test",
    leanRevision: "2".repeat(40),
    target: "wasm32-emscripten",
    wordBits: 32,
    profile: "application",
    files: { glue: "application.mjs", wasm: "application.wasm", types: "application.d.mts" },
    sha256: { glue: glueDigest, wasm: wasmDigest },
    features: { memoryGrowth: true, threads: false, exceptions: "wasm" },
    capabilities: [],
    entryModule: "Application",
    modules: ["Application"],
    exports: [
      "_lean_wasm_abi_version", "_lean_wasm_initialize", "_lean_wasm_alloc", "_lean_wasm_free",
      "_lean_wasm_invoke", "_lean_wasm_result_status", "_lean_wasm_result_ptr",
      "_lean_wasm_result_len", "_lean_wasm_result_drop", "_lean_wasm_finalize",
    ],
  };
}

class FakeBrowserWorker extends EventTarget {
  terminated = 0;
  readonly sent: unknown[] = [];
  respond: (value: unknown) => void = () => {};

  postMessage(value: unknown): void {
    this.sent.push(value);
    this.respond(value);
  }

  terminate(): void { this.terminated += 1; }
  emit(value: unknown): void { this.dispatchEvent(new MessageEvent("message", { data: value })); }
}

function ready(initialization: Record<string, unknown>, source = manifest()): Record<string, unknown> {
  return {
    protocol: APPLICATION_WORKER_PROTOCOL,
    kind: "ready",
    token: initialization.token,
    manifestId: source.id,
    glueSha256: source.sha256!.glue,
    wasmSha256: source.sha256!.wasm,
    runtimeInfo: {
      leanVersion: source.leanVersion,
      target: source.target,
      wordBits: source.wordBits,
      memoryBytes: 65536,
      threads: source.features.threads,
      moduleCount: source.modules.length,
      revision: source.leanRevision,
      execution: "worker",
    },
  };
}

test("application worker connection checks startup identity, invokes text, and terminates once", async () => {
  const worker = new FakeBrowserWorker();
  const source = manifest();
  worker.respond = value => {
    const input = value as Record<string, unknown>;
    if (input.protocol === APPLICATION_WORKER_PROTOCOL) {
      queueMicrotask(() => worker.emit(ready(input, source)));
    } else if (input.protocol === WORKER_PROTOCOL && input.kind === "request") {
      const body = input.body as Uint8Array;
      queueMicrotask(() => worker.emit(successMessage(input.id as number,
        input.method === "invoke" ? Uint8Array.from(body) : new Uint8Array())));
    }
  };
  const connection = await connectLeanApplicationWorker(worker as unknown as Worker, source, {
    baseUrl: "https://example.test/releases/application.manifest.json",
    startupDeadlineMs: 100,
  });
  assert.equal(connection.runtimeInfo.execution, "worker");
  assert.equal(connection.runtimeInfo.memoryBytes, 65536);
  assert.equal(await connection.invokeText("resident λ"), "resident λ");
  assert.equal(await connection.invokeText("🦀"), "🦀");
  const sent = worker.sent.length;
  for (const input of ["\ud800", "\udfff", "a\ud800b"]) {
    await assert.rejects(connection.invokeText(input), {name: "WasmAbiError"});
  }
  assert.equal(worker.sent.length, sent, "malformed text must fail before crossing the worker boundary");
  const first = connection.dispose();
  assert.equal(connection.dispose(), first);
  await first;
  assert.equal(worker.terminated, 1);
});

test("application worker startup rejects mismatched, failed, and silent workers", async () => {
  for (const mode of ["mismatch", "failure", "silent"] as const) {
    const worker = new FakeBrowserWorker();
    worker.respond = value => {
      const input = value as Record<string, unknown>;
      if (input.protocol !== APPLICATION_WORKER_PROTOCOL || mode === "silent") return;
      queueMicrotask(() => worker.emit(mode === "failure" ? {
        protocol: APPLICATION_WORKER_PROTOCOL,
        kind: "failure",
        token: input.token,
        code: "initialization",
        message: "declared startup failure",
      } : { ...ready(input), manifestId: "another.application" }));
    };
    await assert.rejects(connectLeanApplicationWorker(worker as unknown as Worker, manifest(), {
      baseUrl: "https://example.test/application.manifest.json",
      startupDeadlineMs: mode === "silent" ? 5 : 100,
    }), mode === "mismatch" ? /different runtime bundle/ : mode === "failure" ? /declared startup failure/ : /exceeded/);
    assert.equal(worker.terminated, 1);
  }
});

test("manifest fetch and validation failures terminate the owned worker", async () => {
  for (const mode of ["fetch", "invalid"] as const) {
    const worker = new FakeBrowserWorker();
    await assert.rejects(connectLeanApplicationWorker(worker as unknown as Worker,
      "https://example.test/application.manifest.json", {
        fetch: async () => {
          if (mode === "fetch") throw new Error("manifest unavailable");
          return new Response("{}", { headers: { "content-type": "application/json" } });
        },
      }));
    assert.equal(worker.terminated, 1);
    assert.deepEqual(worker.sent, []);
  }
});

test("the startup deadline includes a stalled manifest fetch", async () => {
  const worker = new FakeBrowserWorker();
  let fetchSignal: AbortSignal | null | undefined;
  const stalled = new Promise<Response>(() => {});
  await assert.rejects(connectLeanApplicationWorker(worker as unknown as Worker,
    "https://example.test/application.manifest.json", {
      startupDeadlineMs: 5,
      fetch: ((_input, init) => {
        fetchSignal = init?.signal;
        return stalled;
      }) as typeof globalThis.fetch,
    }), /exceeded its deadline/);
  assert.equal(fetchSignal?.aborted, true);
  assert.equal(worker.terminated, 1);
  assert.deepEqual(worker.sent, []);
});

test("connection disposal terminates a worker with a hung invocation", async () => {
  const worker = new FakeBrowserWorker();
  worker.respond = value => {
    const input = value as Record<string, unknown>;
    if (input.protocol === APPLICATION_WORKER_PROTOCOL) {
      queueMicrotask(() => worker.emit(ready(input)));
    }
  };
  const connection = await connectLeanApplicationWorker(worker as unknown as Worker, manifest(), {
    baseUrl: "https://example.test/application.manifest.json",
    shutdownDeadlineMs: 5,
  });
  const invocation = assert.rejects(connection.invokeText("never returns"), /disposed/);
  await connection.dispose();
  await invocation;
  assert.equal(worker.terminated, 1);
});

class FakeWorkerGlobal {
  readonly posted: unknown[] = [];
  readonly #listeners = new Set<(event: MessageEvent<unknown>) => void>();
  readonly #waiting: Array<{ predicate: (value: unknown) => boolean; accept: (value: unknown) => void }> = [];

  postMessage(value: unknown): void {
    this.posted.push(value);
    for (const waiter of [...this.#waiting]) {
      if (!waiter.predicate(value)) continue;
      this.#waiting.splice(this.#waiting.indexOf(waiter), 1);
      waiter.accept(value);
    }
  }

  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    if (type === "message") this.#listeners.add(listener);
  }

  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    if (type === "message") this.#listeners.delete(listener);
  }

  emit(value: unknown): void {
    const event = new MessageEvent("message", { data: value });
    for (const listener of [...this.#listeners]) listener(event);
  }

  next(predicate: (value: unknown) => boolean): Promise<unknown> {
    const existing = this.posted.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise(accept => this.#waiting.push({ predicate, accept }));
  }
}

test("worker installer loads authenticated bytes and serves the generic invoke transport", async () => {
  const glue = encoder.encode("export default function application() {}\n");
  const wasm = echoFixture();
  const source = manifest(digest(glue), digest(wasm));
  const endpoint = new FakeWorkerGlobal();
  const installation = installLeanApplicationWorker(endpoint, {
    initializationDeadlineMs: 100,
    fetch: (async input => {
      const url = String(input);
      if (url.endsWith("application.mjs")) return new Response(glue, { headers: { "content-length": String(glue.byteLength) } });
      if (url.endsWith("application.wasm")) return new Response(wasm, { headers: { "content-length": String(wasm.byteLength) } });
      return new Response("missing", { status: 404 });
    }) as typeof globalThis.fetch,
    importModule: async (_specifier, verifiedSource) => {
      assert.deepEqual(verifiedSource, glue);
      return { default: () => emscriptenEchoFixture(wasm) };
    },
  });
  endpoint.emit({
    protocol: APPLICATION_WORKER_PROTOCOL,
    kind: "initialize",
    token: "test:installer:1",
    manifest: source,
    baseUrl: "https://example.test/releases/application.manifest.json",
  });
  const readyMessage = await endpoint.next(value => (value as { kind?: unknown }).kind === "ready");
  assert.equal((readyMessage as { manifestId: string }).manifestId, source.id);
  const installed = await installation;
  assert.equal(installed.runtimeInfo.execution, "worker");

  endpoint.emit(requestMessage(1, "invoke", encoder.encode("through Wasm")));
  const response = await endpoint.next(value => (value as { kind?: unknown; id?: unknown }).kind === "response" &&
    (value as { id?: unknown }).id === 1) as { ok: boolean; body: Uint8Array };
  assert.equal(response.ok, true);
  assert.equal(decoder.decode(response.body), "through Wasm");

  endpoint.emit(requestMessage(2, "dispose", new Uint8Array()));
  await endpoint.next(value => (value as { kind?: unknown; id?: unknown }).kind === "response" &&
    (value as { id?: unknown }).id === 2);
  await installed.dispose();
});

test("worker shutdown drains its application before closing the transport", async () => {
  const {BrowserEffectProvider} = await import("./effect-provider.mjs");
  const worker = new FakeBrowserWorker();
  const commands: string[] = [];
  worker.respond = value => {
    const request = value as Record<string, unknown>;
    if (request.protocol === APPLICATION_WORKER_PROTOCOL) queueMicrotask(() => worker.emit(ready(request)));
    else if (request.protocol === WORKER_PROTOCOL && request.kind === "request") {
      if (request.method === "dispose") {
        commands.push("worker-dispose");
        queueMicrotask(() => worker.emit(successMessage(request.id as number, new Uint8Array())));
      } else {
        const command = JSON.parse(decoder.decode(request.body as Uint8Array));
        commands.push(command.kind);
        const response = command.kind === "initialize"
          ? {version: 2, kind: "frame", session: "shutdown", revision: "1", generation: "1", view: null, resourceScopes: [], effects: [], cancellations: [], subscriptions: [], outputs: []}
          : {version: 2, kind: "disposed", session: "shutdown", cancellations: []};
        queueMicrotask(() => worker.emit(successMessage(request.id as number, encoder.encode(JSON.stringify(response)))));
      }
    }
  };
  const connection = await connectLeanApplicationWorker(worker as unknown as Worker, manifest(), {baseUrl: "https://example.test/app.json", shutdownDeadlineMs: 100});
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const client = connection.createClient(provider, {session: "shutdown"});
  await client.initialize(null);
  await Promise.all([client.dispose(), connection.dispose()]);
  await provider.dispose();
  assert.deepEqual(commands, ["initialize", "dispose", "worker-dispose"]);
  assert.equal(worker.terminated, 1);
  assert.equal(client.disposed, true);
});

test("application-aware shutdown terminates a worker stuck in a Lean invocation", async () => {
  const {BrowserEffectProvider} = await import("./effect-provider.mjs");
  const worker = new FakeBrowserWorker();
  worker.respond = value => {
    const request = value as Record<string, unknown>;
    if (request.protocol === APPLICATION_WORKER_PROTOCOL) queueMicrotask(() => worker.emit(ready(request)));
    else if (request.protocol === WORKER_PROTOCOL && request.kind === "request" && request.method === "invoke") {
      const command = JSON.parse(decoder.decode(request.body as Uint8Array));
      if (command.kind === "initialize") queueMicrotask(() => worker.emit(successMessage(request.id as number, encoder.encode(JSON.stringify({
        version: 2, kind: "frame", session: "hung", revision: "1", generation: "1", view: null,
        resourceScopes: [], effects: [], cancellations: [], subscriptions: [], outputs: [],
      })))));
    }
  };
  const connection = await connectLeanApplicationWorker(worker as unknown as Worker, manifest(), {baseUrl: "https://example.test/app.json", shutdownDeadlineMs: 5});
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const client = connection.createClient(provider, {session: "hung"});
  await client.initialize(null);
  const invocation = assert.rejects(client.dispatch("never returns"), {name: "WorkerProtocolError", code: "closed"});
  await connection.dispose();
  await invocation;
  await assert.rejects(client.dispose(), {name: "WorkerProtocolError", code: "closed"});
  await provider.dispose();
  assert.equal(client.disposed, true);
  assert.equal(worker.terminated, 1);
});
