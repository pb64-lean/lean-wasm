import assert from "node:assert/strict";
import test from "node:test";
import {
  createBrowserCapabilities,
  createFetchCapability,
  createMonotonicClockCapability,
  createRandomCapability,
  createTimerCapability,
  dispatchBrowserOperation,
} from "./capabilities.mjs";
import { createDomCapability } from "./dom.mjs";
import { CapabilityError, HandleError } from "./errors.mjs";
import { OpaqueHandleTable } from "./handles.mjs";
import { ResourceScope } from "./scope.mjs";
import { createEmscriptenVirtualFileSystem } from "./vfs.mjs";

test("timer and fetch capabilities propagate cancellation", async () => {
  let cleared = false;
  const setTimer = ((_: TimerHandler, _milliseconds?: number) => 7) as unknown as typeof globalThis.setTimeout;
  const clearTimer = ((handle: unknown) => { assert.equal(handle, 7); cleared = true; }) as typeof globalThis.clearTimeout;
  const timer = createTimerCapability(setTimer, clearTimer);
  const timerAbort = new AbortController();
  const reason = new Error("scope ended");
  const sleeping = timer.sleep(1000, { signal: timerAbort.signal });
  timerAbort.abort(reason);
  await assert.rejects(sleeping, error => error === reason);
  assert.equal(cleared, true);

  const fetchImpl = ((_: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  })) as typeof globalThis.fetch;
  const fetching = createFetchCapability(fetchImpl).request({ url: "https://example.test/slow" }, { signal: timerAbort.signal });
  await assert.rejects(fetching, error => error === reason);
});

test("fetch stops reading and cancels a streamed body at its byte limit", async () => {
  let cancelled = false;
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(pulls === 1 ? Uint8Array.of(1, 2, 3) : Uint8Array.of(4, 5, 6));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetchImpl = (async () => new Response(stream)) as typeof globalThis.fetch;
  await assert.rejects(
    () => createFetchCapability(fetchImpl, 5).request({ url: "https://example.test/large" }),
    (error: unknown) => error instanceof CapabilityError && error.code === "limit",
  );
  assert.equal(cancelled, true);
  assert.equal(pulls, 2);
});

test("fetch cancellation actively releases a stalled response-body reader", async () => {
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() { started(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const fetchImpl = (async () => new Response(stream)) as typeof globalThis.fetch;
  const controller = new AbortController();
  const reason = new Error("response read cancelled");
  const request = createFetchCapability(fetchImpl).request(
    { url: "https://example.test/stalled" },
    { signal: controller.signal },
  );
  await reading;
  controller.abort(reason);
  await assert.rejects(request, error => error === reason);
  assert.equal(cancelled, true);

  const completedController = new AbortController();
  const completedReason = new Error("cancelled as fetch completed");
  const completedFetch = (async () => {
    completedController.abort(completedReason);
    return new Response(null);
  }) as typeof globalThis.fetch;
  await assert.rejects(
    createFetchCapability(completedFetch).request(
      { url: "https://example.test/empty" },
      { signal: completedController.signal },
    ),
    error => error === completedReason,
  );
});

test("fetch omits empty GET and HEAD bodies and rejects nonempty ones", async () => {
  const calls: RequestInit[] = [];
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push(init ?? {});
    return new Response(Uint8Array.of(1), { status: 200 });
  }) as typeof globalThis.fetch;
  const capability = createFetchCapability(fetchImpl);
  await capability.request({ url: "https://example.test/get", method: "GET", body: new Uint8Array() });
  await capability.request({ url: "https://example.test/head", method: "HEAD", body: new Uint8Array() });
  assert.equal(calls[0]?.body, undefined);
  assert.equal(calls[1]?.body, undefined);
  await assert.rejects(
    () => capability.request({ url: "https://example.test/get", method: "GET", body: Uint8Array.of(1) }),
    (error: unknown) => error instanceof CapabilityError && error.code === "invalid-input",
  );
  for (const method of ["CONNECT", "trace", "TrAcK", "bad method"]) {
    await assert.rejects(
      () => capability.request({ url: "https://example.test/forbidden", method }),
      (error: unknown) => error instanceof CapabilityError && error.code === "invalid-input",
    );
  }
  assert.equal(calls.length, 2);
});

test("monotonic clock and secure random adapters enforce their contracts", () => {
  const readings = [1.5, 1.25, 2];
  const clock = createMonotonicClockCapability({ now: () => readings.shift()! });
  assert.equal(clock.nowNanoseconds(), 1_500_000n);
  assert.equal(clock.nowNanoseconds(), 1_500_000n);
  assert.equal(clock.nowNanoseconds(), 2_000_000n);

  let calls = 0;
  const source = {
    getRandomValues<Value extends ArrayBufferView>(value: Value): Value {
      calls += 1;
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(calls);
      return value;
    },
  } as Pick<Crypto, "getRandomValues">;
  const random = createRandomCapability(source, 70_000);
  const bytes = random.bytes(70_000);
  assert.equal(calls, 2);
  assert.equal(bytes[0], 1);
  assert.equal(bytes[65_535], 1);
  assert.equal(bytes[65_536], 2);
  assert.throws(() => random.bytes(70_001), CapabilityError);
});

test("the Emscripten VFS adapter copies bytes, bounds files, and checks cancellation", async () => {
  const files = new Map<string, Uint8Array>();
  const fileSystem = {
    readFile(path: string): Uint8Array { return files.get(path) ?? Uint8Array.of(); },
    writeFile(path: string, contents: ArrayBufferView | string): void {
      assert.notEqual(typeof contents, "string");
      const view = contents as ArrayBufferView;
      files.set(path, Uint8Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)));
    },
    unlink(path: string): void { files.delete(path); },
  };
  const vfs = createEmscriptenVirtualFileSystem(fileSystem, { maxFileBytes: 4 });
  const input = Uint8Array.of(1, 2, 3);
  await vfs.writeFile("/data.bin", input);
  input[0] = 9;
  assert.deepEqual(await vfs.readFile("/data.bin"), Uint8Array.of(1, 2, 3));
  await assert.rejects(() => vfs.writeFile("/large", Uint8Array.of(1, 2, 3, 4, 5)), /exceeds 4/);
  const aborted = new AbortController();
  aborted.abort(new Error("cancelled"));
  await assert.rejects(() => vfs.readFile("/data.bin", { signal: aborted.signal }), /cancelled/);
  await vfs.removeFile("/data.bin");
  assert.equal(files.has("/data.bin"), false);
});

test("DOM resources use generation-tagged handles and scope event listeners", async () => {
  class FakeElement {
    textContent: string | null = null;
    removed = 0;
    readonly attributes = new Map<string, string>();
    readonly children: FakeElement[] = [];
    readonly listeners = new Map<string, { listener: EventListener; capture: boolean }>();
    setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
    appendChild(child: FakeElement): FakeElement { this.children.push(child); return child; }
    remove(): void { this.removed += 1; }
    addEventListener(type: string, listener: EventListener, options?: boolean | AddEventListenerOptions): void {
      const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
      this.listeners.set(type, { listener, capture });
    }
    removeEventListener(type: string, listener: EventListener, options?: boolean | EventListenerOptions): void {
      const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
      const registered = this.listeners.get(type);
      if (registered?.listener === listener && registered.capture === capture) this.listeners.delete(type);
    }
  }
  const existing = new FakeElement();
  const created: FakeElement[] = [];
  const document = {
    querySelector: () => existing,
    createElement: () => { const value = new FakeElement(); created.push(value); return value; },
  } as unknown as Document;
  const handles = new OpaqueHandleTable();
  const dom = createDomCapability(document, handles);
  const scope = new ResourceScope();
  const parent = dom.querySelector("#root", scope)!;
  const child = dom.createElement("button", scope);
  dom.setText(child, "Run");
  dom.setAttribute(child, "role", "button");
  dom.appendChild(parent, child);
  const listener = () => {};
  const listenerOptions = { capture: false };
  dom.addEventListener(child, "click", listener, scope, listenerOptions);
  listenerOptions.capture = true;
  const inactiveScope = new ResourceScope();
  await inactiveScope.dispose();
  assert.throws(
    () => dom.addEventListener(child, "mouseover", () => {}, inactiveScope),
    (error: unknown) => error instanceof HandleError,
  );
  assert.equal(created[0]!.listeners.has("mouseover"), false);
  assert.equal(created[0]!.textContent, "Run");
  assert.equal(existing.children[0], created[0]);
  assert.equal(created[0]!.listeners.get("click")?.listener, listener);

  await scope.dispose();
  assert.equal(created[0]!.removed, 1);
  assert.equal(created[0]!.listeners.size, 0);
  assert.throws(() => dom.setText(child, "stale"), (error: unknown) =>
    error instanceof HandleError && error.code === "stale-handle");
});

test("the capability dispatcher exposes every browser-adapted capability explicitly", async () => {
  const capabilities = createBrowserCapabilities({
    fetch: null,
    console: null,
    performance: { now: () => 4 },
    crypto: { getRandomValues: value => value },
    document: null,
  });
  assert.equal(await dispatchBrowserOperation(capabilities, { kind: "monotonic-clock" }), 4_000_000n);
  assert.deepEqual(await dispatchBrowserOperation(capabilities, { kind: "random", count: 2 }), Uint8Array.of(0, 0));
  await assert.rejects(() => dispatchBrowserOperation(capabilities, { kind: "fetch", request: { url: "https://example.test" } }),
    (error: unknown) => error instanceof CapabilityError && error.code === "unavailable");
  await assert.rejects(() => dispatchBrowserOperation(capabilities, { kind: "dom.create", tagName: "div" }), /unavailable/);
});
