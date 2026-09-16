import assert from "node:assert/strict";
import test from "node:test";
import { WorkerProtocolError } from "./errors.mjs";
import { ResourceScope } from "./scope.mjs";
import { WorkerClient } from "./worker-client.mjs";
import { WorkerHost } from "./worker-host.mjs";
import { LeanWasmRuntime } from "./loader.mjs";
import { installRuntimeWorker } from "./runtime-worker.mjs";
import { emscriptenEchoFixture } from "./test-fixture.mjs";
import { parseWorkerMessage, requestMessage } from "./worker-protocol.mjs";
import type { WorkerTransport } from "./worker-transport.mjs";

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
