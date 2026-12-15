import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";
import { WorkerProtocolError } from "./errors.mjs";
import { decodePacket, encodeJsonPacket, encodePacket } from "./packet.mjs";
import { ResourceScope } from "./scope.mjs";
import { WorkerClient } from "./worker-client.mjs";
import { WorkerHost, type WorkerHandlerContext } from "./worker-host.mjs";
import { LeanWasmRuntime } from "./loader.mjs";
import { installRuntimeWorker } from "./runtime-worker.mjs";
import { emscriptenEchoFixture } from "./test-fixture.mjs";
import { parseWorkerMessage, requestMessage } from "./worker-protocol.mjs";
import { workerGlobalTransport, type WorkerTransport } from "./worker-transport.mjs";

class LoopbackTransport implements WorkerTransport {
  peer?: LoopbackTransport;
  readonly listeners = new Set<(message: unknown) => void>();
  readonly errorListeners = new Set<(error: unknown) => void>();
  terminated = false;

  post(message: unknown, transfer: readonly Transferable[] = []): void {
    if (this.terminated) throw new Error("transport terminated");
    const peer = this.peer;
    if (peer === undefined) throw new Error("transport is disconnected");
    const clone = structuredClone(message, { transfer: [...transfer] });
    queueMicrotask(() => {
      for (const listener of peer.listeners) listener(clone);
    });
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onError(listener: (error: unknown) => void): () => void {
    this.errorListeners.add(listener);
    return () => { this.errorListeners.delete(listener); };
  }

  fail(error: unknown): void {
    for (const listener of [...this.errorListeners]) listener(error);
  }

  terminate(): void { this.terminated = true; }
}

function transportPair(): readonly [LoopbackTransport, LoopbackTransport] {
  const left = new LoopbackTransport();
  const right = new LoopbackTransport();
  left.peer = right;
  right.peer = left;
  return [left, right];
}

test("runtime worker acknowledges disposal after finalization and pthread shutdown", async () => {
  const [clientTransport, hostTransport] = transportPair();
  const events: string[] = [];
  const module = await emscriptenEchoFixture();
  const runtime = LeanWasmRuntime.fromEmscriptenModule({
    ...module,
    _lean_wasm_finalize: () => events.push("finalize"),
    PThread: { terminateAllThreads: () => events.push("threads") },
  });
  const scope = new ResourceScope();
  installRuntimeWorker(scope, hostTransport, runtime);
  const client = new WorkerClient(clientTransport);
  await client.call("dispose", new Uint8Array());
  assert.deepEqual(events, ["finalize", "threads"]);
  await assert.rejects(client.call("invoke", new Uint8Array()), /disposed|closed/);
  await scope.dispose();
  assert.deepEqual(events, ["finalize", "threads"]);
  client.dispose();
});

test("worker client and host correlate binary calls and typed failures", async () => {
  const [clientTransport, hostTransport] = transportPair();
  const host = new WorkerHost(hostTransport, {
    echo: body => Uint8Array.from(body),
    fail: () => { throw new WorkerProtocolError("expected", "expected failure"); },
  });
  const client = new WorkerClient(clientTransport);
  assert.deepEqual(await client.call("echo", Uint8Array.of(1, 2, 3)), Uint8Array.of(1, 2, 3));
  await assert.rejects(() => client.call("missing", Uint8Array.of()), (error: unknown) =>
    error instanceof WorkerProtocolError && error.code === "unknown-method");
  await assert.rejects(() => client.call("fail", Uint8Array.of()), (error: unknown) =>
    error instanceof WorkerProtocolError && error.code === "expected");
  assert.equal(client.pending, 0);
  host.dispose();
  client.dispose();
});

test("worker cancellation aborts the running host request and scope disposal owns transports", async () => {
  const [clientTransport, hostTransport] = transportPair();
  let hostCancelled!: () => void;
  const cancelled = new Promise<void>(resolve => { hostCancelled = resolve; });
  const host = new WorkerHost(hostTransport, {
    wait: async (_body, context) => {
      await new Promise<void>(resolve => context.signal.addEventListener("abort", () => {
        hostCancelled();
        resolve();
      }, { once: true }));
      return Uint8Array.of();
    },
  });
  const scope = new ResourceScope();
  const client = WorkerClient.scoped(scope, clientTransport, { ownWorker: true });
  const controller = new AbortController();
  const reason = new Error("cancel request");
  const call = client.call("wait", Uint8Array.of(9), { signal: controller.signal });
  await new Promise<void>(resolve => queueMicrotask(resolve));
  controller.abort(reason);
  await assert.rejects(call, error => error === reason);
  await cancelled;
  assert.equal(host.running, 0);
  await scope.dispose();
  assert.equal(clientTransport.terminated, true);
  assert.equal(client.closed, true);
  host.dispose();
});

test("disposing a borrowed worker client cancels all pending requests and leaves the host reusable", async () => {
  const [clientTransport, hostTransport] = transportPair();
  const signals: AbortSignal[] = [];
  const host = new WorkerHost(hostTransport, {
    wait: (body, {signal}) => {
      signals.push(signal);
      return new Promise(resolve => signal.addEventListener("abort", () => resolve(body), {once: true}));
    },
    echo: body => body,
  });
  const client = new WorkerClient(clientTransport);
  const pending = [1, 2].map(value => assert.rejects(client.call("wait", Uint8Array.of(value)), {code: "closed"}));
  await Promise.resolve();
  assert.equal(host.running, 2);
  client.dispose();
  await Promise.all(pending);
  assert.equal(host.running, 0);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true]);
  assert.equal(clientTransport.terminated, false);
  assert.equal(clientTransport.listeners.size, 0);
  assert.equal(clientTransport.errorListeners.size, 0);
  const replacement = new WorkerClient(clientTransport);
  assert.deepEqual(await replacement.call("echo", Uint8Array.of(3)), Uint8Array.of(3));
  replacement.dispose();
  host.dispose();
});

test("disposing one of two concurrent borrowed clients only cancels its own call", async () => {
  const [clientTransport, hostTransport] = transportPair();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const signals: AbortSignal[] = [];
  const host = new WorkerHost(hostTransport, {
    wait: async (body, {signal}) => {
      signals.push(signal);
      await gate;
      return body;
    },
  });
  const first = new WorkerClient(clientTransport);
  const second = new WorkerClient(clientTransport);
  const survivor = first.call("wait", Uint8Array.of(1));
  const cancelled = assert.rejects(second.call("wait", Uint8Array.of(2)), {code: "closed"});
  await Promise.resolve();
  assert.equal(host.running, 2);
  second.dispose();
  await cancelled;
  assert.deepEqual(signals.map(signal => signal.aborted), [false, true]);
  assert.equal(host.running, 1);
  release();
  assert.deepEqual(await survivor, Uint8Array.of(1));
  assert.equal(host.running, 0);
  first.dispose();
  host.dispose();
});

test("borrowed clients apply their byte limit only to their own responses", async () => {
  const [clientTransport, hostTransport] = transportPair();
  let release!: () => void;
  const host = new WorkerHost(hostTransport, {
    wait: body => new Promise(resolve => { release = () => resolve(body); }),
    large: () => Uint8Array.of(2, 3),
  });
  // Dispose the second borrower just before the clients receive its queued response.
  const unsubscribe = clientTransport.onMessage(() => second.dispose());
  const first = new WorkerClient(clientTransport, {maxMessageBytes: 1});
  const second = new WorkerClient(clientTransport);
  const pending = first.call("wait", Uint8Array.of(1));
  await assert.rejects(second.call("large", Uint8Array.of()), {code: "closed"});
  unsubscribe();
  release();
  assert.deepEqual(await pending, Uint8Array.of(1));
  await assert.rejects(first.call("large", Uint8Array.of()), {code: "message-limit"});
  first.dispose();
  host.dispose();
});

test("separately evaluated worker clients use distinct IDs on a shared transport", async () => {
  const load = (copy: string): Promise<typeof import("./worker-client.mjs")> => import(`./worker-client.mjs?${copy}`);
  const [a, b] = await Promise.all([load("a"), load("b")]);
  assert.notEqual(a.WorkerClient, b.WorkerClient);
  const [clientTransport, hostTransport] = transportPair();
  const ids = new Set<number>();
  const host = new WorkerHost(hostTransport, {
    echo: (body, {id}) => { ids.add(id); return body; },
  });
  const first = new a.WorkerClient(clientTransport);
  const second = new b.WorkerClient(clientTransport);
  const results = await Promise.all([first.call("echo", Uint8Array.of(1)), second.call("echo", Uint8Array.of(2))]);
  assert.equal(ids.size, 2);
  assert.deepEqual(results, [Uint8Array.of(1), Uint8Array.of(2)]);
  first.dispose();
  second.dispose();
  host.dispose();
});

async function workerRealm() {
  const context = vm.createContext({ crypto });
  const modules = new Map<string, vm.SourceTextModule>();
  function load(name: string) {
    if (!modules.has(name)) {
      const source = readFileSync(new URL(name, import.meta.url), "utf8");
      modules.set(name, new vm.SourceTextModule(source, { context, identifier: name }));
    }
    return modules.get(name)!;
  }
  const entry = load("./worker-client.mjs");
  await entry.link(load);
  await entry.evaluate();
  return {
    Client: (entry.namespace as typeof import("./worker-client.mjs")).WorkerClient,
    Bytes: vm.runInContext("Uint8Array", context) as Uint8ArrayConstructor,
  };
}

test("borrowed clients in separate realms isolate cancellation and binary replies", { timeout: 10000 }, async t => {
  // Node 22 requires this flag to load the actual ES modules inside each VM context.
  if (!vm.SourceTextModule) {
    await promisify(execFile)(process.execPath, [
      "--experimental-vm-modules", `--test-name-pattern=^${t.name}$`,
      "--test-reporter=tap", "--test-reporter-destination=stderr", fileURLToPath(import.meta.url),
    ], { env: { ...process.env, NODE_TEST_CONTEXT: undefined }, timeout: 8000 });
    return;
  }
  await checkRealmIsolation();
  await checkRealmIsolation(Object.preventExtensions);
  await checkRealmIsolation(Object.freeze);
  await checkRealmIsolation(transport => new Proxy(transport, {set: () => false}));
  await checkRealmIsolation(transport => new Proxy(transport, {set: () => true}));
});

async function checkRealmIsolation(readOnly?: (transport: WorkerTransport) => WorkerTransport) {
  const [a, b] = await Promise.all([workerRealm(), workerRealm()]);
  assert.notEqual(a.Bytes, b.Bytes);
  const {port1, port2} = new MessageChannel();
  const endpoint = workerGlobalTransport(port1);
  const transport = readOnly ? readOnly(endpoint) : endpoint;
  const first = new a.Client(transport);
  const second = new b.Client(transport);
  const calls: WorkerHandlerContext[] = [];
  let ready!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const host = new WorkerHost(workerGlobalTransport(port2), {
    wait: async (body, context) => {
      calls.push(context);
      if (calls.length === 2) ready();
      await gate;
      return body;
    },
  });
  port1.start();
  port2.start();
  try {
    const survivor = first.call("wait", a.Bytes.of(0, 128, 255));
    const cancelled = assert.rejects(second.call("wait", b.Bytes.of(2)), {code: "closed"});
    await Promise.race([started, survivor, cancelled]);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({id}) => Number.isSafeInteger(id) && id > 0));
    assert.notEqual(calls[0].id, calls[1].id);
    if (readOnly) assert.ok(calls.every(({id}) => id > 1));
    const aborted = once(calls[1].signal, "abort");
    second.dispose();
    await Promise.all([cancelled, aborted]);
    assert.equal(calls[0].signal.aborted, false);
    assert.equal(first.pending, 1);
    assert.equal(host.running, 1);
    release();
    const reply = await survivor;
    assert.ok(reply instanceof a.Bytes);
    assert.deepEqual([...reply], [0, 128, 255]);
    assert.deepEqual([...await first.call("wait", Uint8Array.of(3))], [3]);
    assert.equal(calls[2].id, (readOnly ? calls[0].id : calls[1].id) + 1);
    assert.equal(host.running, 0);
  } finally {
    release();
    first.dispose();
    second.dispose();
    host.dispose();
    port1.close();
    port2.close();
  }
}

test("worker request IDs stop at the largest safe integer on the shared transport", async () => {
  const [transport, peer] = transportPair();
  const key = Symbol.for("lean-wasm.workerClient.nextRequestId");
  Object.defineProperty(transport, key, {value: Number.MAX_SAFE_INTEGER, writable: true});
  const host = new WorkerHost(peer, {
    echo: (body, {id}) => { assert.equal(id, Number.MAX_SAFE_INTEGER); return body; },
  });
  const client = new WorkerClient(transport);
  await client.call("echo", Uint8Array.of());
  await assert.rejects(client.call("echo", Uint8Array.of()), {code: "id-exhausted"});
  client.dispose();
  host.dispose();
});

test("worker and packet bodies accept foreign byte views and reject other view types", () => {
  const Bytes = vm.runInNewContext("Uint8Array") as Uint8ArrayConstructor;
  const bytes = Bytes.of(1, 0, 255, 2).subarray(1, 3);
  const message = requestMessage(1, "echo", bytes);
  assert.deepEqual(parseWorkerMessage(message), message);
  const encoded = encodeJsonPacket({bytes});
  const view = new Bytes(encoded.length + 2).subarray(1, -1);
  view.set(encoded);
  assert.deepEqual(decodePacket(view).attachments, [Uint8Array.of(0, 255)]);
  for (const body of [
    new DataView(bytes.buffer), new Int8Array(1), new Uint16Array(1), {},
    Object.defineProperty(new Int8Array(1), Symbol.toStringTag, {value: "Uint8Array"}),
  ]) {
    assert.throws(() => parseWorkerMessage({...message, body}), {code: "invalid-body"});
    assert.throws(() => encodePacket({metadata: "", attachments: [body as Uint8Array]}), /Uint8Array/);
  }
});

test("worker protocol validates identifiers, methods, and message limits", () => {
  assert.throws(() => requestMessage(0, "echo", Uint8Array.of()), /positive safe integer/);
  assert.throws(() => requestMessage(1, "bad method", Uint8Array.of()), /unsupported characters/);
  assert.throws(() => parseWorkerMessage({
    protocol: "lean-wasm/worker/1",
    kind: "request",
    id: 1,
    method: "echo",
    body: Uint8Array.of(1, 2),
  }, 1), /exceeds 1 byte/);
  assert.equal(parseWorkerMessage({ protocol: "another/protocol", id: 1, kind: "cancel" }), null);
});

test("worker transport and protocol failures close clients deterministically", async () => {
  const [clientTransport] = transportPair();
  const client = new WorkerClient(clientTransport);
  await assert.rejects(() => client.call("bad method", Uint8Array.of()), /unsupported characters/);
  assert.equal(client.closed, false);
  const pending = client.call("echo", Uint8Array.of(1));
  clientTransport.fail(new Error("worker crashed"));
  await assert.rejects(pending, (error: unknown) =>
    error instanceof WorkerProtocolError && error.code === "transport-failed");
  assert.equal(client.closed, true);
  await assert.rejects(() => client.call("echo", Uint8Array.of()), /worker client is closed/);
});

test("worker hosts answer malformed correlated requests and contain post failures", async () => {
  const [clientTransport, hostTransport] = transportPair();
  const received: unknown[] = [];
  clientTransport.onMessage(message => received.push(message));
  const host = new WorkerHost(hostTransport, { echo: body => body });
  clientTransport.post({
    protocol: "lean-wasm/worker/1",
    kind: "request",
    id: 7,
    method: "bad method",
    body: Uint8Array.of(),
  });
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  assert.equal((received[0] as { id: number }).id, 7);
  assert.equal((received[0] as { ok: boolean }).ok, false);

  hostTransport.terminated = true;
  assert.doesNotThrow(() => hostTransport.listeners.forEach(listener => listener({
    protocol: "lean-wasm/worker/1",
    kind: "request",
    id: 8,
    method: "missing",
    body: Uint8Array.of(),
  })));
  assert.equal(host.disposed, true);
});
