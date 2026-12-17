import assert from "node:assert/strict";
import test from "node:test";
import { OpaqueHandleTable } from "./handles.mjs";
import { ResourceScope } from "./scope.mjs";
import { closeWebSocket, sendWebSocket, startBrowserSubscription } from "./subscriptions.mjs";
import type { HostSubscriptionContext, HostSubscriptionExtension, SubscriptionEnvironment, SubscriptionSource } from "./subscriptions.mjs";
import type { OpaqueHandle } from "./handles.mjs";

const turn = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

function fixture(environment: SubscriptionEnvironment = {}, extensions = new Map<string, HostSubscriptionExtension>()) {
  const owner = new ResourceScope();
  const handles = new OpaqueHandleTable();
  const events: unknown[] = [], failures: unknown[] = [];
  return { owner, handles, events, failures,
    start: (source: Exclude<SubscriptionSource, {kind: "dom"}>) =>
      startBrowserSubscription(source, owner, handles, extensions, environment, 1024, value => events.push(value), value => failures.push(value)),
    async dispose() { await owner.dispose(); await handles.dispose(); },
  };
}

test("media queries emit their initial state and stop notifications on scope disposal", async () => {
  const query = Object.assign(new EventTarget(), {matches: true, media: "(min-width: 10px)"});
  const f = fixture({matchMedia: () => query as unknown as MediaQueryList});
  const scope = f.start({kind: "mediaQuery", query: query.media});
  await turn();
  assert.deepEqual(f.events, [{matches: true, media: query.media}]);
  query.matches = false;
  query.dispatchEvent(new Event("change"));
  assert.equal(f.events.length, 2);
  await scope.dispose();
  query.dispatchEvent(new Event("change"));
  assert.equal(f.events.length, 2);
  await f.dispose();
});

test("observers expose geometry, preserve options, disconnect, and ignore queued callbacks", async () => {
  const target = {} as Element;
  const root = {querySelector: () => target} as unknown as ParentNode;
  const rect = {x: 1, y: 2, width: 10, height: 20, top: 2, right: 11, bottom: 22, left: 1};
  let resizeCallback!: ResizeObserverCallback, intersectionCallback!: IntersectionObserverCallback;
  let disconnected = 0;
  class Resize {
    constructor(callback: ResizeObserverCallback) { resizeCallback = callback; }
    observe(actual: Element, options: ResizeObserverOptions) { assert.equal(actual, target); assert.equal(options.box, "border-box"); }
    disconnect() { disconnected++; }
  }
  class Intersection {
    constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
      intersectionCallback = callback; assert.deepEqual(options.threshold, [0, 0.5, 1]);
    }
    observe(actual: Element) { assert.equal(actual, target); }
    disconnect() { disconnected++; }
  }
  const f = fixture({root, ResizeObserver: Resize as unknown as typeof ResizeObserver,
    IntersectionObserver: Intersection as unknown as typeof IntersectionObserver});
  const resize = f.start({kind: "resize", selector: "#box", box: "border-box"});
  const intersection = f.start({kind: "intersection", selector: "#box", rootSelector: null, rootMargin: "0px", thresholds: [0, 0.5, 1]});
  await turn();
  const resized = [{target, contentRect: rect, contentBoxSize: [{inlineSize: 10, blockSize: 20}], borderBoxSize: [], devicePixelContentBoxSize: []}] as unknown as ResizeObserverEntry[];
  resizeCallback(resized, {} as ResizeObserver);
  intersectionCallback([{target, time: 5, isIntersecting: true, intersectionRatio: 1, boundingClientRect: rect, intersectionRect: rect, rootBounds: null}] as unknown as IntersectionObserverEntry[], {} as IntersectionObserver);
  assert.equal(f.events.length, 2);
  await resize.dispose(); await intersection.dispose();
  resizeCallback(resized, {} as ResizeObserver);
  assert.equal(f.events.length, 2);
  assert.equal(disconnected, 2);
  assert.deepEqual(f.failures, []);
  await f.dispose();
});

test("extension setup cancellation suppresses late callbacks and runs late cleanup exactly once", async () => {
  let context!: HostSubscriptionContext, cleaned = 0;
  let finish!: (cleanup: () => void) => void;
  const pending = new Promise<() => void>(resolve => { finish = resolve; });
  const f = fixture({}, new Map([["delayed", (_payload, supplied) => {context = supplied; return pending;}]]));
  const subscription = f.start({kind: "extension", name: "delayed", payload: "{}"});
  await turn();
  context.emit({value: 1});
  const closing = subscription.dispose();
  assert.equal(context.signal.aborted, true);
  context.emit({value: 2});
  await turn();
  assert.equal(subscription.state, "disposing");
  finish(() => { cleaned++; });
  await closing;
  assert.equal(subscription.state, "disposed");
  await turn();
  assert.deepEqual(f.events, [{value: 1}]);
  assert.equal(cleaned, 1);
  await f.dispose();
});

test("source construction failures release owned resources and arrive as typed failures", async () => {
  let cleaned = 0;
  const f = fixture({}, new Map([["broken", (_payload, context) => {
    context.scope.defer(() => {cleaned++;}); throw new Error("setup failed");
  }]]));
  const source = f.start({kind: "extension", name: "broken", payload: ""});
  await turn();
  assert.deepEqual(f.failures, [{code: "hostException", message: "setup failed"}]);
  assert.equal(source.active, false);
  assert.equal(cleaned, 1);
  await f.dispose();
});

test("WebSocket subscriptions exchange bounded text and bytes and close with their owner", async () => {
  let socket!: Socket;
  class Socket extends EventTarget {
    binaryType = "blob"; protocol = "chat"; readyState = 1; bufferedAmount = 0;
    sent: unknown[] = []; closes: unknown[] = [];
    constructor(url: string, protocols: string[]) { super(); assert.equal(url, "wss://example.test/chat"); assert.deepEqual(protocols, ["chat"]); socket = this; }
    send(data: unknown) { this.sent.push(data); }
    close(code?: number, reason?: string) { this.closes.push([code, reason]); }
  }
  const f = fixture({WebSocket: Socket as unknown as typeof WebSocket});
  const scope = f.start({kind: "webSocket", url: "wss://example.test/chat", protocols: ["chat"]});
  await turn();
  socket.dispatchEvent(new Event("open"));
  const handle = (f.events[0] as {socket: OpaqueHandle}).socket;
  const task = f.owner.fork();
  sendWebSocket(f.handles, task, handle, "hello", 1024);
  sendWebSocket(f.handles, task, handle, new Uint8Array([0, 255]), 1024);
  assert.deepEqual(socket.sent, ["hello", new Uint8Array([0, 255])]);
  const unrelated = new ResourceScope();
  assert.throws(() => sendWebSocket(f.handles, unrelated, handle, "x", 1024), /another resource scope/);
  socket.dispatchEvent(new MessageEvent("message", {data: "hello"}));
  socket.dispatchEvent(new MessageEvent("message", {data: new Uint8Array([0, 255]).buffer}));
  await turn();
  assert.deepEqual(f.events.slice(1), [{kind: "message", data: {kind: "text", value: "hello"}}, {kind: "message", data: {kind: "bytes", value: Uint8Array.of(0, 255)}}]);
  socket.bufferedAmount = 1024;
  assert.throws(() => sendWebSocket(f.handles, task, handle, "x", 1024), /buffer limit/);
  assert.throws(() => closeWebSocket(f.handles, task, handle, 1001, "bye"), /close code/);
  closeWebSocket(f.handles, task, handle, 1000, "bye");
  await scope.dispose();
  assert.equal(socket.closes.length, 2);
  assert.throws(() => sendWebSocket(f.handles, task, handle, "x", 1024), /stale/);
  socket.dispatchEvent(new MessageEvent("message", {data: "late"}));
  await turn();
  assert.equal(f.events.length, 3);
  await unrelated.dispose(); await f.dispose();
});
