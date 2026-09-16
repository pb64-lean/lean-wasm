import assert from "node:assert/strict";
import test from "node:test";
import { WorkerBrokerHost, createBrokeredWorkerConstructor } from "./worker-broker.mjs";
import type { WorkerGlobalEndpoint } from "./worker-transport.mjs";

class Child extends EventTarget {
  terminated = 0;
  readonly posts: Array<{ data: unknown; transfer: Transferable[] }> = [];
  postMessage(data: unknown, transfer: Transferable[] = []): void {
    this.posts.push(structuredClone({ data, transfer }, { transfer }));
  }
  terminate(): void { this.terminated += 1; }
  emit(data: unknown, ports: MessagePort[] = []): void {
    this.dispatchEvent(new MessageEvent("message", { data, ports }));
  }
}

function environment(options: { maxWorkers?: number; createWorker?: (url: string, settings: WorkerOptions) => Worker } = {}) {
  const outer = new Child();
  const children: Child[] = [];
  const requests: Array<{ url: string; settings: WorkerOptions }> = [];
  const host = new WorkerBrokerHost(outer as unknown as Worker, {
    ...options,
    createWorker: options.createWorker ?? ((url, settings) => {
      requests.push({ url, settings });
      const child = new Child();
      children.push(child);
      return child as unknown as Worker;
    }),
  });
  const endpoint: WorkerGlobalEndpoint = {
    postMessage(data, transfer = []) { outer.emit(structuredClone(data, { transfer })); },
    addEventListener() {}, removeEventListener() {},
  };
  const Constructor = createBrokeredWorkerConstructor(endpoint, { baseUrl: "https://example.test/worker/main.mjs" });
  return { outer, children, requests, host, Constructor };
}

async function until(condition: () => boolean): Promise<void> {
  const end = Date.now() + 1000;
  while (!condition()) {
    if (Date.now() > end) assert.fail("worker message did not arrive");
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function nextMessage(worker: Worker): Promise<MessageEvent> {
  return new Promise(resolve => worker.addEventListener("message", resolve, { once: true }));
}

test("broker preserves worker options, message order, and exact outgoing transfer lists", async () => {
  const { host, Constructor, children, requests } = environment();
  const worker = new Constructor("../thread.mjs", { type: "module", name: "em-pthread", credentials: "omit" });
  try {
    assert.deepEqual(requests, [{ url: "https://example.test/thread.mjs", settings: { type: "module", name: "em-pthread", credentials: "omit" } }]);
    const moved = new Uint8Array([1, 2, 3]);
    const copied = new Uint8Array([4, 5]);
    worker.postMessage({ moved, copied }, [moved.buffer]);
    assert.equal(moved.byteLength, 0);
    assert.equal(copied.byteLength, 2);
    worker.postMessage("second");
    await until(() => children[0].posts.length === 2);
    const first = children[0].posts[0];
    const data = first.data as { moved: Uint8Array; copied: Uint8Array };
    assert.deepEqual([...data.moved], [1, 2, 3]);
    assert.deepEqual([...data.copied], [4, 5]);
    assert.deepEqual(first.transfer, [data.moved.buffer]);
    assert.equal(children[0].posts[1].data, "second");
    const duplicate = new ArrayBuffer(2);
    assert.throws(() => worker.postMessage(duplicate, [duplicate, duplicate]), { name: "DataCloneError" });
  } finally { worker.terminate(); host.dispose(); }
});

test("broker relays cyclic values, shared views, maps, sets, buffers, and event ports", async () => {
  const { host, Constructor, children } = environment();
  const worker = new Constructor("thread.mjs");
  const channel = new MessageChannel();
  let receivedPort: MessagePort | undefined;
  try {
    const buffer = new Uint8Array([3, 7, 9]);
    const shared = new SharedArrayBuffer(16);
    const data: Record<string, unknown> = { buffer, view: new DataView(buffer.buffer), shared: new Uint32Array(shared) };
    data.self = data;
    data.map = new Map([[buffer, new Set([buffer.buffer, data])]]);
    const received = nextMessage(worker);
    children[0].emit(data, [channel.port2]);
    assert.equal(buffer.byteLength, 0, "owned buffers move onward without copying their contents");
    const event = await received;
    const output = event.data as typeof data;
    assert.equal(output.self, output);
    assert.deepEqual([...output.buffer as Uint8Array], [3, 7, 9]);
    assert.equal((output.view as DataView).buffer, (output.buffer as Uint8Array).buffer);
    assert.equal((output.map as Map<unknown, Set<unknown>>).get(output.buffer)?.has(output), true);
    Atomics.store(output.shared as Uint32Array, 0, 41);
    assert.equal(new Uint32Array(shared)[0], 41);
    receivedPort = event.ports[0];
    const portMessage = new Promise(resolve => { channel.port1.onmessage = event => resolve(event.data); });
    receivedPort.postMessage("port relayed");
    assert.equal(await portMessage, "port relayed");
  } finally { receivedPort?.close(); channel.port1.close(); channel.port2.close(); worker.terminate(); host.dispose(); }
});

test("broker moves an explicit MessagePort to the child and supports serialize options", async () => {
  const { host, Constructor, children } = environment();
  const worker = new Constructor("thread.mjs");
  const channel = new MessageChannel();
  let receivedPort: MessagePort | undefined;
  try {
    worker.postMessage({ port: channel.port2 }, { transfer: [channel.port2] });
    await until(() => children[0].posts.length === 1);
    receivedPort = (children[0].posts[0].data as { port: MessagePort }).port;
    assert.equal(children[0].posts[0].transfer[0], receivedPort);
    const received = new Promise(resolve => { channel.port1.onmessage = event => resolve(event.data); });
    receivedPort.postMessage(19);
    assert.equal(await received, 19);
  } finally { receivedPort?.close(); channel.port1.close(); channel.port2.close(); worker.terminate(); host.dispose(); }
});

test("broker bounds children, releases capacity, and terminates every owned child exactly once", async () => {
  const { host, Constructor, children, outer } = environment({ maxWorkers: 1 });
  let leaked = 0;
  outer.addEventListener("message", () => { leaked += 1; });
  const first = new Constructor("thread.mjs");
  const rejected = new Constructor("overflow.mjs");
  const error = new Promise<ErrorEvent>(resolve => { rejected.onerror = resolve; });
  try {
    assert.match((await error).message, /limit exceeded/);
    assert.equal(children.length, 1);
    first.terminate();
    first.terminate();
    await until(() => children[0].terminated === 1);
    const second = new Constructor("replacement.mjs");
    assert.equal(children.length, 2);
    host.dispose();
    host.dispose();
    assert.deepEqual(children.map(child => child.terminated), [1, 1]);
    const late = new Constructor("late.mjs");
    assert.equal(children.length, 2, "a closed group cannot create late children");
    assert.match((await new Promise<ErrorEvent>(resolve => { late.onerror = resolve; })).message, /owner is closed/);
    assert.equal(leaked, 0, "private worker creation messages do not reach application listeners");
    late.terminate();
    second.terminate();
  } finally { first.terminate(); rejected.terminate(); host.dispose(); }
});

test("broker closes a child created during reentrant owner disposal", () => {
  const child = new Child();
  let host: WorkerBrokerHost;
  const setup = environment({ createWorker() { host.dispose(); return child as unknown as Worker; } });
  host = setup.host;
  const worker = new setup.Constructor("thread.mjs");
  assert.equal(child.terminated, 1);
  host.dispose();
  assert.equal(child.terminated, 1);
  worker.terminate();
});

test("broker rejects a transferred creation request queued before owner disposal", async () => {
  const outer = new Child();
  let creations = 0;
  const host = new WorkerBrokerHost(outer as unknown as Worker, { createWorker() {
    creations += 1;
    return new Child() as unknown as Worker;
  } });
  let queued: unknown;
  const Constructor = createBrokeredWorkerConstructor({ postMessage(data: unknown, transfer: Transferable[]) {
    queued = structuredClone(data, { transfer });
  } });
  const worker = new Constructor("https://example.test/thread.mjs");
  const error = new Promise<ErrorEvent>(resolve => { worker.onerror = resolve; });
  host.dispose();
  outer.emit(queued);
  assert.match((await error).message, /owner is closed/);
  assert.equal(creations, 0);
  worker.terminate();
});

test("broker counts pending creations against its configured capacity", async () => {
  let nested: Worker | undefined;
  let nestedError: Promise<ErrorEvent> | undefined;
  let creations = 0;
  const setup = environment({ maxWorkers: 1, createWorker() {
    creations += 1;
    nested = new setup.Constructor("nested.mjs");
    nestedError = new Promise(resolve => { nested!.onerror = resolve; });
    return new Child() as unknown as Worker;
  } });
  const worker = new setup.Constructor("thread.mjs");
  try {
    assert.match((await nestedError!).message, /limit exceeded/);
    assert.equal(creations, 1);
  } finally { nested?.terminate(); worker.terminate(); setup.host.dispose(); }
});

test("broker forwards creation errors and child errors without swallowing message listeners", async () => {
  const failed = environment({ createWorker() { throw new Error("creation failed"); } });
  const rejected = new failed.Constructor("thread.mjs");
  try {
    assert.match((await new Promise<ErrorEvent>(resolve => { rejected.onerror = resolve; })).message, /creation failed/);
  } finally { rejected.terminate(); failed.host.dispose(); }
  const { host, Constructor, children } = environment();
  const worker = new Constructor("thread.mjs");
  try {
    const errors = new Promise<ErrorEvent>(resolve => worker.addEventListener("error", resolve, { once: true }));
    children[0].dispatchEvent(Object.assign(new Event("error"), { message: "child failed", filename: "thread.mjs", lineno: 7, colno: 2 }));
    const error = await errors;
    assert.equal(error.message, "child failed");
    assert.equal(error.lineno, 7);
    const malformed = new Promise(resolve => { worker.onmessageerror = resolve; });
    children[0].dispatchEvent(new MessageEvent("messageerror"));
    await malformed;
    const values: unknown[] = [];
    worker.onmessage = event => { values.push(event.data); };
    const listener = (event: MessageEvent) => { values.push(`listener:${event.data}`); };
    worker.addEventListener("message", listener);
    children[0].emit("one");
    await until(() => values.length === 2);
    worker.removeEventListener("message", listener);
    children[0].emit("two");
    await until(() => values.length === 3);
    assert.deepEqual(values, ["one", "listener:one", "two"]);
  } finally { worker.terminate(); host.dispose(); }
});
