import {decodePacket, encodeJsonPacket, restorePacketValue} from "./packet.mjs";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import type { BrowserCapabilities, TimerCapability } from "./capabilities.mjs";
import {
  APPLICATION_DOCUMENT_SELECTOR,
  APPLICATION_WINDOW_SELECTOR,
  ApplicationQueueError,
  LeanApplicationClient,
} from "./application-client.mjs";
import { BrowserEffectProvider } from "./effect-provider.mjs";
import { createDomCapability } from "./dom.mjs";
import { WorkerProtocolError } from "./errors.mjs";
import { LeanWasmRuntime } from "./loader.mjs";
import { emscriptenEchoFixture } from "./test-fixture.mjs";
import { OpaqueHandleTable } from "./handles.mjs";
import { ResourceScope } from "./scope.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import { WorkerClient } from "./worker-client.mjs";
import { WorkerHost } from "./worker-host.mjs";
import { workerGlobalTransport } from "./worker-transport.mjs";

class FakeElement extends EventTarget { value = "5"; }

test("synchronous queries read resident state without queuing frames or using async transports", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const commands: string[] = [];
  let syncCalls = 0;
  const views: unknown[] = [];
  const invokeBytes = (bytes: Uint8Array): Uint8Array => {
    const packet = decodePacket(bytes);
    const command = restorePacketValue(JSON.parse(packet.metadata), packet.attachments) as {kind: string; session: string; payload: unknown};
    commands.push(command.kind);
    if (command.kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session: command.session, cancellations: []});
    return encodeJsonPacket(JSON.parse(frame(command.session, {slot: 1, generation: 1}, 1)));
  };
  let response: unknown;
  const client = new LeanApplicationClient({invokeBytes, invokeBytesSync(bytes) {
    syncCalls++;
    const packet = decodePacket(bytes);
    const command = restorePacketValue(JSON.parse(packet.metadata), packet.attachments) as {kind: string; session: string; payload: unknown};
    assert.equal(command.kind, "query");
    return encodeJsonPacket(response ?? {version: 2, kind: "query", session: command.session, payload: {count: 7, input: command.payload}});
  }}, provider, {onFrame: frame => {views.push(frame.view);}});
  assert.equal(client.canQuerySync, true);
  assert.throws(() => client.querySync(null), /current state/);
  assert.equal(syncCalls, 0);
  await client.initialize(null);
  assert.deepEqual(client.querySync({$binary: 3}), {count: 7, input: {$binary: 3}});
  assert.equal(client.queuedCommands, 0);
  assert.deepEqual(commands, ["initialize"]);
  assert.deepEqual(views, [{revision: 1}]);
  assert.throws(() => client.querySync(new Uint8Array([1])), /binary attachments/);
  assert.equal(syncCalls, 1);
  response = {version: 2, kind: "query", session: "wrong-session", payload: null};
  assert.throws(() => client.querySync(null), /incompatible/);
  response = JSON.parse(frame(client.session, {slot: 1, generation: 1}, 2));
  assert.throws(() => client.querySync(null), /incompatible/);
  response = {version: 2, kind: "query", session: client.session, payload: new Uint8Array([2])};
  assert.throws(() => client.querySync(null), /binary attachments/);
  response = {version: 2, kind: "error", code: "application", message: "unsupported query"};
  assert.throws(() => client.querySync(null), /unsupported query/);
  assert.deepEqual(views, [{revision: 1}]);
  await client.dispose();
  const finalCalls = syncCalls;
  assert.throws(() => client.querySync(null), /current state/);
  assert.equal(syncCalls, finalCalls);

  const worker = new LeanApplicationClient({invokeBytes: async bytes => invokeBytes(bytes)}, provider);
  await worker.initialize(null);
  const asyncCalls = commands.length;
  assert.equal(worker.canQuerySync, false);
  assert.throws(() => worker.querySync(null), /unavailable/);
  assert.equal(commands.length, asyncCalls);
  await worker.dispose();
  await provider.dispose();
});
class FakeRoot {
  constructor(readonly element: FakeElement) {}
  querySelector(selector: string): Element | null {
    return selector === "#increment" ? this.element as unknown as Element : null;
  }
}

function frame(
  session: string,
  scope: { slot: number; generation: number },
  revision: number,
  options: { effect?: boolean; cancel?: boolean; subscription?: boolean } = {},
): string {
  return JSON.stringify({
    version: 2, kind: "frame", session, revision: String(revision), generation: String(revision),
    view: { revision },
    resourceScopes: [],
    effects: options.effect
      ? [{ version: 2, requestId: "1", scope, resourceScope: null, operation: { kind: "sleep", milliseconds: "1000" } }]
      : [],
    cancellations: options.cancel ? ["1"] : [],
    subscriptions: options.subscription ? [{
      bindingId: String(revision), generation: String(revision), key: "increment",
      source: { kind: "dom", selector: "#increment", eventType: "click", options: { capture: false, passive: false, once: false, preventDefault: true, stopPropagation: false } }, resourceScope: null,
    }] : [],
    outputs: [],
  });
}

async function eventually(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error("condition was not reached");
}

test("the application client binds events and cancels scoped effects through generated frames", async () => {
  const timer: TimerCapability = {
    sleep(_milliseconds, context = {}) {
      return new Promise((_resolve, reject) => {
        context.signal?.addEventListener("abort", () => reject(context.signal?.reason), { once: true });
      });
    },
  };
  const provider = new BrowserEffectProvider({ timer }, { allowedCapabilities: ["timer"] });
  const element = new FakeElement();
  const commands: string[] = [];
  const errors: unknown[] = [];
  let scope: { slot: number; generation: number } | undefined;
  let revision = 0;
  const client = new LeanApplicationClient<{ revision: number }, never>(async source => {
    const command = JSON.parse(source) as Record<string, unknown>;
    commands.push(String(command.kind));
    if (command.kind === "initialize") {
      scope = command.scope as typeof scope;
      return frame("scheduler-test", scope!, ++revision, { effect: true, subscription: true });
    }
    if (command.kind === "event") {
      const payload = command.payload as Record<string, unknown>;
      assert.equal(payload.type, "click");
      assert.deepEqual(payload.target, { value: "5" });
      return frame("scheduler-test", scope!, ++revision, { cancel: true, subscription: true });
    }
    if (command.kind === "release") {
      assert.deepEqual(command.bindingIds, ["1"]);
      return JSON.stringify({ version: 2, kind: "released", session: "scheduler-test" });
    }
    if (command.kind === "dispose") {
      return JSON.stringify({ version: 2, kind: "disposed", session: "scheduler-test", cancellations: [] });
    }
    throw new Error(`unexpected ${String(command.kind)}`);
  }, provider, {
    session: "scheduler-test", root: new FakeRoot(element) as unknown as ParentNode,
    onError: error => errors.push(error),
  });

  await client.initialize({ count: 0 });
  assert.equal(client.activeEffects, 1);
  const click = new Event("click", { cancelable: true });
  element.dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  await eventually(() => commands.includes("release") && client.activeEffects === 0);
  assert.equal(client.activeEffects, 0);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(commands, ["initialize", "event", "release"]);
  assert.deepEqual(errors, []);
  await client.dispose();
  await provider.dispose();
});

test("applications sharing a provider isolate effects, cancellation, and disposal", async () => {
  for (const resourceScope of [null, "component"] as const) {
    for (const action of ["cancel", "dispose", ...(resourceScope === null ? [] : ["remove"])] as const) {
      const calls: {signal: AbortSignal; finish: () => void}[] = [];
      const errors: unknown[] = [];
      const completions: string[] = [];
      const provider = new BrowserEffectProvider({timer: {
        sleep(_milliseconds, context = {}) {
          return new Promise<void>(resolve => { calls.push({signal: context.signal!, finish: resolve}); });
        },
      }}, {allowedCapabilities: ["timer"]});
      const create = (session: string) => {
        let scope!: OpaqueHandle;
        let revision = 0;
        return new LeanApplicationClient(async source => {
          const command = JSON.parse(source);
          if (command.kind === "initialize") scope = command.scope;
          if (command.kind === "dispose") return JSON.stringify({
            version: 2, kind: "disposed", session, cancellations: ["1"],
          });
          if (command.kind === "complete") {
            assert.equal(command.completion.kind, "success");
            completions.push(session);
          }
          const response = JSON.parse(frame(session, scope, ++revision, {
            effect: command.kind === "initialize", cancel: command.payload === "cancel",
          }));
          if (resourceScope !== null) {
            response.resourceScopes = command.payload === "remove" ? [] : [{key: resourceScope, parent: null}];
            for (const effect of response.effects) effect.resourceScope = resourceScope;
          }
          return JSON.stringify(response);
        }, provider, {session, onError: error => errors.push(error)});
      };
      const first = create("first");
      const second = create("second");
      await first.initialize(null);
      await second.initialize(null);
      assert.equal(calls.length, 2);
      assert.equal(provider.pending, 2);
      if (action === "dispose") await first.dispose();
      else await first.dispatch(action);
      assert.equal(calls[0]!.signal.aborted, true, `${resourceScope}/${action} cancels its effect`);
      assert.equal(calls[1]!.signal.aborted, false, `${resourceScope}/${action} preserves the other application`);
      assert.equal(first.activeEffects, 0);
      assert.equal(second.activeEffects, 1);
      calls[0]!.finish();
      calls[1]!.finish();
      await eventually(() => completions.length === 1);
      assert.deepEqual(completions, ["second"]);
      assert.deepEqual(errors, []);
      await first.dispose();
      await second.dispose();
      await provider.dispose();
    }
  }
});

test("application subscriptions can target the owning document and window", async () => {
  const provider = new BrowserEffectProvider({}, { allowedCapabilities: [] });
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { nodeType: 9, defaultView: window });
  const root = {
    ownerDocument: document,
    querySelector(): Element | null { return null; },
  } as unknown as ParentNode;
  let revision = 0;
  const events: Record<string, unknown>[] = [];
  const applicationFrame = (session: string, scope: unknown): string => JSON.stringify({
    version: 2,
    kind: "frame",
    session,
    revision: String(++revision),
    generation: String(revision),
    view: null,
    resourceScopes: [],
    effects: [],
    cancellations: [],
    subscriptions: [APPLICATION_DOCUMENT_SELECTOR, APPLICATION_WINDOW_SELECTOR].map((selector, index) => ({
      bindingId: String(revision * 2 + index),
      generation: String(revision),
      key: selector,
      source: { kind: "dom", selector,
        eventType: selector === APPLICATION_DOCUMENT_SELECTOR ? "visibilitychange" : "resize",
        options: { capture: false, passive: true, once: false, preventDefault: false, stopPropagation: false } },
      resourceScope: null,
    })),
    outputs: [],
  });
  let scope: unknown;
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source) as Record<string, unknown>;
    if (command.kind === "initialize") scope = command.scope;
    if (command.kind === "event") events.push(command.payload as Record<string, unknown>);
    if (command.kind === "release") {
      return JSON.stringify({ version: 2, kind: "released", session: "global-events" });
    }
    if (command.kind === "dispose") {
      return JSON.stringify({ version: 2, kind: "disposed", session: "global-events", cancellations: [] });
    }
    return applicationFrame("global-events", scope);
  }, provider, { root, session: "global-events" });

  await client.initialize(null);
  document.dispatchEvent(new Event("visibilitychange"));
  await eventually(() => events.length === 1);
  window.dispatchEvent(new Event("resize"));
  await eventually(() => events.length === 2);
  assert.deepEqual(events.map(event => event.type), ["visibilitychange", "resize"]);
  for (const event of events) assert.deepEqual(event.target, {});
  await client.dispose();
  await provider.dispose();
});

test("legacy initialization fits a 100-character command and a 180-character frame", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const lengths: number[] = [];
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    lengths.push(source.length);
    if (source.length > 100) return JSON.stringify({version: 2, kind: "error", code: "limit", message: "input too long"});
    return JSON.stringify({...JSON.parse(frame(session, scope, 1)), view: null});
  }, provider, {session: "s", maxJsonChars: 180});
  assert.equal((await client.initialize("0")).revision, "1");
  assert.deepEqual(lengths, [95]);
  await client.dispose();
  await provider.dispose();
});

test("two captured clicks share one retired decoder while an older completion runs first", async () => {
  let finishTimer!: () => void, finishDispatch!: () => void;
  const provider = new BrowserEffectProvider({timer: {
    sleep: () => new Promise<void>(resolve => { finishTimer = resolve; }),
  }}, {allowedCapabilities: ["timer"]});
  const element = new FakeElement();
  const commands: string[] = [], errors: unknown[] = [];
  const retained = new Set<string>();
  const dispatchGate = new Promise<void>(resolve => { finishDispatch = resolve; });
  let revision = 0;
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, bindingId, bindingIds} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") {
      commands.push("release " + bindingIds.join(","));
      for (const id of bindingIds) assert.ok(retained.delete(id), "duplicate release");
      return JSON.stringify({version: 2, kind: "released", session});
    }
    commands.push(kind);
    if (kind === "dispatch") await dispatchGate;
    if (kind === "event") {
      assert.equal(bindingId, "1");
      assert.ok(retained.has(bindingId));
    }
    assert.ok(retained.size < 3, "no room for the next binding");
    retained.add(String(++revision));
    return frame(session, scope, revision, {subscription: true, effect: kind === "initialize"});
  }, provider, {
    root: new FakeRoot(element) as unknown as ParentNode, onError: error => errors.push(error),
  });

  await client.initialize(null);
  const dispatch = client.dispatch(null);
  finishTimer();
  await eventually(() => client.queuedCommands === 1);
  element.dispatchEvent(new Event("click"));
  element.dispatchEvent(new Event("click"));
  finishDispatch();
  await dispatch;
  await eventually(() => errors.length > 0 || (revision === 5 && retained.size === 1));
  assert.deepEqual(errors, []);
  assert.deepEqual(commands, ["initialize", "dispatch", "complete", "release 2", "event", "release 3",
    "event", "release 1", "release 4"]);
  assert.equal(client.activeEffects, 0);
  assert.deepEqual([...retained], ["5"]);
  await client.dispose();
  await provider.dispose();
});

test("continuous captures cannot overtake an older completion that retains the subscription", async () => {
  let finishTimer!: () => void;
  const provider = new BrowserEffectProvider({timer: {
    sleep: () => new Promise<void>(resolve => { finishTimer = resolve; }),
  }}, {allowedCapabilities: ["timer"]});
  const element = new FakeElement();
  const order: string[] = [], errors: unknown[] = [];
  const retained = new Set<string>();
  let revision = 0, events = 0;
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, bindingId, bindingIds} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") {
      for (const id of bindingIds) assert.ok(retained.delete(id));
      return JSON.stringify({version: 2, kind: "released", session});
    }
    order.push(kind);
    if (kind === "event") {
      assert.ok(retained.has(bindingId));
      if (++events === 1) {
        finishTimer();
        await eventually(() => client.queuedCommands === 1);
      }
      await Promise.resolve();
      if (events < 8) element.dispatchEvent(new Event("click"));
    }
    assert.ok(retained.size < 3, "no room for the next binding");
    retained.add(String(++revision));
    return frame(session, scope, revision, {subscription: true, effect: kind === "initialize"});
  }, provider, {root: new FakeRoot(element) as unknown as ParentNode, onError: error => errors.push(error)});
  await client.initialize(null);
  element.dispatchEvent(new Event("click"));
  await eventually(() => errors.length > 0 || (revision === 10 && retained.size === 1));
  assert.deepEqual(errors, []);
  assert.deepEqual(order, ["initialize", "event", "complete", ...Array(7).fill("event")]);
  assert.deepEqual([...retained], ["10"]);
  assert.equal(client.activeEffects, 0);
  await client.dispose();
  await provider.dispose();
});

test("captured extension events preserve their bytes and fit a 128-byte input limit", async () => {
  let emit!: (payload: unknown) => void;
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
    subscriptions: new Map([["watch", (_, context) => { emit = context.emit; }]])});
  const events: unknown[] = [], releases: string[] = [], errors: unknown[] = [];
  let revision = 0;
  const client = new LeanApplicationClient({invokeBytes(bytes) {
    if (bytes.byteLength > 128) throw new WorkerProtocolError("input-limit", "input too large");
    const {metadata, attachments} = decodePacket(bytes);
    const {kind, session, scope, bindingId, bindingIds, payload} = JSON.parse(metadata);
    if (kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") {
      releases.push(...bindingIds);
      return encodeJsonPacket({version: 2, kind: "released", session});
    }
    if (kind === "event") events.push([bindingId, bytes.byteLength, restorePacketValue(payload, attachments)]);
    const next = JSON.parse(frame(session, scope, ++revision, {subscription: true}));
    next.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
    return encodeJsonPacket(next);
  }}, provider, {session: "s", onError: error => errors.push(error)});
  await client.initialize(null);
  const dispatch = client.dispatch(null);
  const bytes = new Uint8Array(5).fill(1);
  emit(bytes);
  bytes.fill(2);
  emit(bytes);
  bytes.fill(3);
  await dispatch;
  await eventually(() => errors.length > 0 || releases.length === 3);
  assert.deepEqual(errors, []);
  assert.deepEqual(events, [["1", 120, new Uint8Array(5).fill(1)], ["1", 120, new Uint8Array(5).fill(2)]]);
  assert.deepEqual(releases, ["2", "1", "3"]);
  await client.dispose();
  await provider.dispose();
});

for (const failure of ["rejected", "lost reply", "presentation"]) {
  test(`captured event cleanup after ${failure}`, async () => {
    const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
    const element = new FakeElement();
    const releases: string[] = [], errors: unknown[] = [];
    let revision = 0;
    const client = new LeanApplicationClient(async source => {
      const {kind, session, scope, bindingIds} = JSON.parse(source);
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      if (kind === "release") {
        releases.push(...bindingIds);
        return JSON.stringify({version: 2, kind: "released", session});
      }
      if (kind === "event") {
        if (failure === "lost reply") throw new Error(failure);
        if (failure === "rejected") return JSON.stringify({version: 2, kind: "error", code: "application", message: failure});
      }
      return frame(session, scope, ++revision, {subscription: true});
    }, provider, {root: new FakeRoot(element) as unknown as ParentNode, onError: error => errors.push(error),
      onFrame(frame) { if (frame.revision === "3" && failure === "presentation") throw new Error(failure); }});
    await client.initialize(null);
    const dispatch = client.dispatch(null);
    element.dispatchEvent(new Event("click"));
    await dispatch;
    await eventually(() => errors.length > 0 && (client.disposed || releases.length === (failure === "presentation" ? 2 : 1)));
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), new RegExp(failure));
    assert.deepEqual(releases, failure === "rejected" ? ["1"] : failure === "presentation" ? ["1", "2"] : []);
    assert.equal(client.disposed, failure === "lost reply");
    await client.dispose();
    await provider.dispose();
  });
}

test("once subscriptions stay consumed across queued frames and restart after removal", async () => {
  const provider = new BrowserEffectProvider({}, { allowedCapabilities: [] });
  const element = new FakeElement();
  let revision = 0;
  let events = 0;
  let enabled = true;
  let releaseDispatch: (() => void) | undefined;
  let dispatchWait: Promise<void> | undefined;
  const errors: unknown[] = [];
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source) as Record<string, unknown>;
    if (command.kind === "release") return JSON.stringify({ version: 2, kind: "released", session: "once" });
    if (command.kind === "dispose") return JSON.stringify({ version: 2, kind: "disposed", session: "once", cancellations: [] });
    if (command.kind === "dispatch") await dispatchWait;
    if (command.kind === "event") events++;
    const value = JSON.parse(frame("once", { slot: 1, generation: 1 }, ++revision, { subscription: enabled }));
    if (enabled) value.subscriptions[0].source.options.once = true;
    return JSON.stringify(value);
  }, provider, {
    session: "once", root: new FakeRoot(element) as unknown as ParentNode,
    onError: error => errors.push(error),
  });
  await client.initialize(null);
  dispatchWait = new Promise(resolve => { releaseDispatch = resolve; });
  const pending = client.dispatch(null);
  element.dispatchEvent(new Event("click"));
  releaseDispatch!();
  await pending;
  element.dispatchEvent(new Event("click"));
  await client.dispatch(null);
  assert.equal(events, 1);
  element.dispatchEvent(new Event("click"));
  await client.dispatch(null);
  assert.equal(events, 1);
  enabled = false;
  await client.dispatch(null);
  enabled = true;
  await client.dispatch(null);
  element.dispatchEvent(new Event("click"));
  await client.dispatch(null);
  assert.equal(events, 2);
  assert.deepEqual(errors, []);
  await client.dispose();
  await provider.dispose();
});

test("all Wasm invocations are serialized and the external command queue is bounded", async () => {
  const provider = new BrowserEffectProvider({}, { allowedCapabilities: [] });
  let scope: { slot: number; generation: number } | undefined;
  let revision = 0;
  let concurrent = 0;
  let maximumConcurrent = 0;
  let releaseFirst: (() => void) | undefined;
  let dispatches = 0;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const invoke = async (source: string): Promise<string> => {
    const command = JSON.parse(source) as Record<string, unknown>;
    concurrent += 1;
    maximumConcurrent = Math.max(maximumConcurrent, concurrent);
    try {
      if (command.kind === "initialize") scope = command.scope as typeof scope;
      if (command.kind === "dispatch" && ++dispatches === 1) await firstGate;
      if (command.kind === "dispose") {
        return JSON.stringify({ version: 2, kind: "disposed", session: "queue-test", cancellations: [] });
      }
      return frame("queue-test", scope!, ++revision);
    } finally { concurrent -= 1; }
  };
  const client = new LeanApplicationClient(invoke, provider, { session: "queue-test", maxQueuedCommands: 1 });
  await client.initialize(null);
  const first = client.dispatch("first");
  const second = client.dispatch("second");
  await assert.rejects(client.dispatch("overflow"), (error: unknown) =>
    error instanceof ApplicationQueueError && error.code === "overflow");
  releaseFirst!();
  await Promise.all([first, second]);
  assert.equal(maximumConcurrent, 1);
  await client.dispose();
  await provider.dispose();
});

test("effect completion re-enters Lean through the same queue exactly once", async () => {
  const capabilities: BrowserCapabilities = { timer: { async sleep() {} } };
  const provider = new BrowserEffectProvider(capabilities, { allowedCapabilities: ["timer"] });
  let scope: { slot: number; generation: number } | undefined;
  let revision = 0;
  const commands: string[] = [];
  const frames: number[] = [];
  const client = new LeanApplicationClient<{ revision: number }, never>(async source => {
    const command = JSON.parse(source) as Record<string, unknown>;
    commands.push(String(command.kind));
    if (command.kind === "initialize") {
      scope = command.scope as typeof scope;
      return frame("completion-test", scope!, ++revision, { effect: true });
    }
    if (command.kind === "complete") return frame("completion-test", scope!, ++revision);
    if (command.kind === "dispose") {
      return JSON.stringify({ version: 2, kind: "disposed", session: "completion-test", cancellations: [] });
    }
    throw new Error(`unexpected ${String(command.kind)}`);
  }, provider, { session: "completion-test", onFrame: value => frames.push(Number(value.revision)) });
  await client.initialize(null);
  await eventually(() => commands.includes("complete"));
  assert.deepEqual(commands, ["initialize", "complete"]);
  assert.deepEqual(frames, [1, 2]);
  assert.equal(client.activeEffects, 0);
  await client.dispose();
  await provider.dispose();
});

test("a full completion backlog closes the session and cancels remaining effects", async () => {
  const timers: Array<{finish: () => void; signal: AbortSignal}> = [];
  const provider = new BrowserEffectProvider({timer: {
    sleep(_milliseconds, context = {}) {
      return new Promise<void>(finish => timers.push({finish, signal: context.signal!}));
    },
  }}, {allowedCapabilities: ["timer"]});
  const commands: string[] = [];
  const errors: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ids = ["1", "2", "3", "4"];
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    commands.push(command.kind);
    if (command.kind === "initialize") {
      const initial = JSON.parse(frame(command.session, command.scope, 1, {effect: true}));
      initial.effects = ids.map(requestId => ({...initial.effects[0], requestId}));
      return JSON.stringify(initial);
    }
    if (command.kind === "dispatch") {
      await gate;
      return frame(command.session, command.scope, 2);
    }
    if (command.kind === "dispose") {
      return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: ids});
    }
    throw new Error(`unexpected ${command.kind}`);
  }, provider, {maxQueuedCommands: 1, maxWaitingCompletions: 1, onError: error => errors.push(error)});
  await client.initialize(null);
  assert.equal(timers.length, 4);
  const current = assert.rejects(client.dispatch(null), {code: "disposed"});
  for (const timer of timers.slice(0, 3)) timer.finish();
  await eventually(() => errors.length === 1);
  assert.ok(errors[0] instanceof ApplicationQueueError && errors[0].code === "overflow");
  assert.equal(client.activeEffects, 0);
  assert.equal(timers[3].signal.aborted, true);
  await assert.rejects(client.dispatch(null), {code: "disposed"});
  release();
  await current;
  await eventually(() => client.disposed && commands.includes("dispose"));
  assert.deepEqual(commands, ["initialize", "dispatch", "dispose"]);
  assert.equal(errors.length, 1);
  assert.equal(provider.pending, 0);
  await provider.dispose();
});

test("completion overflow closes all Fetch transactions while dispatch is still blocked", async () => {
  const handles = new OpaqueHandleTable();
  const closed: string[] = [];
  let finishOpens!: () => void;
  const opening = new Promise<void>(resolve => { finishOpens = resolve; });
  const provider = new BrowserEffectProvider({fetch: {
    async request() { throw new Error("unexpected buffered request"); },
    async open(request) {
      await opening;
      return {
        async write() { throw new Error("unexpected write"); },
        async finish() { throw new Error("unexpected finish"); },
        async read() { throw new Error("unexpected read"); },
        async dispose() { closed.push(request.url); },
      };
    },
  }}, {allowedCapabilities: ["fetch"], handles});
  const commands: string[] = [];
  const errors: unknown[] = [];
  const urls = ["https://example.test/1", "https://example.test/2", "https://example.test/3"];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    commands.push(command.kind);
    if (command.kind === "initialize") {
      const initial = JSON.parse(frame(command.session, command.scope, 1));
      initial.resourceScopes = [{key: "child", parent: null}];
      initial.effects = urls.map((url, index) => ({
        version: 2, requestId: String(index + 1), scope: command.scope, resourceScope: index ? "child" : null,
        operation: {kind: "fetchOpen", request: {
          url, method: "POST", version: "HTTP/1.1", headers: [], body: {kind: "stream", expectedBytes: null},
          authentication: {kind: "anonymous"}, credentials: "omit", redirect: "error", originPolicy: {kind: "any"},
          limits: {requestBytes: "8388608", responseBytes: "8388608", headerBytes: "65536"},
        }},
      }));
      return JSON.stringify(initial);
    }
    if (command.kind === "dispatch") {
      await blocked;
      return frame(command.session, command.scope, 2);
    }
    if (command.kind === "dispose") {
      return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: ["1", "2", "3"]});
    }
    throw new Error(`unexpected ${command.kind}`);
  }, provider, {maxQueuedCommands: 1, maxWaitingCompletions: 1, onError: error => errors.push(error)});
  await client.initialize(null);
  assert.equal(provider.pending, 3);
  const dispatch = assert.rejects(client.dispatch(null), {code: "disposed"});
  finishOpens();
  await eventually(() => errors.length > 0);
  assert.ok(errors[0] instanceof ApplicationQueueError && errors[0].code === "overflow");
  await Promise.all([dispatch, assert.rejects(client.dispose(), {code: "overflow"})]);
  assert.equal(client.disposed, true);
  assert.equal(client.activeEffects, 0);
  assert.equal(provider.pending, 0);
  assert.equal(handles.size, 0);
  assert.deepEqual(closed.sort(), urls);
  assert.deepEqual(commands, ["initialize", "dispatch"]);
  release();
  await eventually(() => commands.includes("dispose"));
  assert.deepEqual(commands, ["initialize", "dispatch", "dispose"]);
  assert.equal(errors.length, 1);
  await provider.dispose();
  await handles.dispose();
});

test("a queued effect completion is discarded when an earlier frame cancels it", async () => {
  let finishTimer: (() => void) | undefined;
  const provider = new BrowserEffectProvider({
    timer: {
      sleep() { return new Promise<void>(resolve => { finishTimer = resolve; }); },
    },
  }, { allowedCapabilities: ["timer"] });
  let scope: { slot: number; generation: number } | undefined;
  let finishDispatch: (() => void) | undefined;
  let dispatchStarted: (() => void) | undefined;
  const dispatchGate = new Promise<void>(resolve => { finishDispatch = resolve; });
  const started = new Promise<void>(resolve => { dispatchStarted = resolve; });
  const commands: string[] = [];
  const errors: unknown[] = [];
  let revision = 0;
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source) as Record<string, unknown>;
    commands.push(String(command.kind));
    if (command.kind === "initialize") {
      scope = command.scope as typeof scope;
      return frame("cancel-before-complete", scope!, ++revision, { effect: true });
    }
    if (command.kind === "dispatch") {
      dispatchStarted!();
      await dispatchGate;
      return frame("cancel-before-complete", scope!, ++revision, { cancel: true });
    }
    if (command.kind === "dispose") {
      return JSON.stringify({ version: 2, kind: "disposed", session: "cancel-before-complete", cancellations: [] });
    }
    throw new Error(`unexpected ${String(command.kind)}`);
  }, provider, { session: "cancel-before-complete", onError: error => errors.push(error) });

  await client.initialize(null);
  const dispatch = client.dispatch(null);
  await started;
  finishTimer!();
  await eventually(() => client.queuedCommands === 1);
  finishDispatch!();
  await dispatch;
  await eventually(() => client.queuedCommands === 0);
  assert.deepEqual(commands, ["initialize", "dispatch"]);
  assert.equal(client.activeEffects, 0);
  assert.deepEqual(errors, []);
  await client.dispose();
  await provider.dispose();
});

test("completed resources follow task and component scopes, including remounts", async () => {
  const lifecycle: string[] = [];
  const retained: OpaqueHandle[] = [];
  const handles = new OpaqueHandleTable();
  const provider = new BrowserEffectProvider({}, {
    allowedCapabilities: ["extension:resource"], handles,
    extensions: new Map([["resource", (label, context) => {
      retained.push(context.handles.retain(context.scope, "host-object", { label }, () => { lifecycle.push(`cleanup:${label}`); }));
      return label;
    }]]),
  });
  let owner!: { slot: number; generation: number };
  let revision = 0;
  let stage = "running";
  let requestId = 0;
  const response = (create = false) => JSON.stringify({
    version: 2, kind: "frame", session: "resources", revision: String(++revision), generation: String(revision),
    view: stage,
    resourceScopes: stage === "unmounted" ? [] : stage === "running"
      ? [{ key: "task", parent: "component" }, { key: "component", parent: null }]
      : [{ key: "component", parent: null }],
    effects: create ? ["task", "component"].map(resourceScope => ({
      version: 2, requestId: String(++requestId), scope: owner, resourceScope,
      operation: { kind: "extension", name: "resource", payload: resourceScope },
    })) : [],
    cancellations: [], subscriptions: [], outputs: [],
  });
  const errors: unknown[] = [];
  const client = new LeanApplicationClient<string>(async source => {
    const command = JSON.parse(source) as { kind: string; scope: typeof owner; payload: string };
    if (command.kind === "initialize") { owner = command.scope; return response(true); }
    if (command.kind === "dispatch") { stage = command.payload; return response(stage === "running"); }
    if (command.kind === "complete") return response();
    if (command.kind === "dispose") return JSON.stringify({ version: 2, kind: "disposed", session: "resources", cancellations: [] });
    throw new Error(`unexpected ${command.kind}`);
  }, provider, { session: "resources", onFrame: value => lifecycle.push(`frame:${value.view}`), onError: error => errors.push(error) });
  await client.initialize(null);
  await eventually(() => client.activeEffects === 0);
  assert.equal(handles.size, 2);
  await client.dispatch("finished");
  assert.equal(handles.size, 1);
  assert.ok(lifecycle.indexOf("cleanup:task") < lifecycle.indexOf("frame:finished"));
  assert.equal(lifecycle.includes("cleanup:component"), false);
  await client.dispatch("unmounted");
  assert.equal(handles.size, 0);
  assert.ok(lifecycle.indexOf("cleanup:component") < lifecycle.indexOf("frame:unmounted"));
  await client.dispatch("running");
  await eventually(() => client.activeEffects === 0);
  assert.equal(handles.size, 2);
  for (const handle of retained.slice(0, 2)) assert.throws(() => handles.get(handle, "host-object"));
  await client.dispose();
  assert.equal(handles.size, 0);
  assert.deepEqual(errors, []);
  await provider.dispose();
  await handles.dispose();
});

test("removing a scope disposes in-flight resources and ignores late host completion", async () => {
  let finish!: (value: string) => void;
  let cleaned = 0;
  let completionCount = 0;
  const provider = new BrowserEffectProvider({}, {
    allowedCapabilities: ["extension:resource"],
    extensions: new Map([["resource", (_payload, context) => {
      context.scope.defer(() => { cleaned++; });
      return new Promise<string>(resolve => { finish = resolve; });
    }]]),
  });
  let revision = 0;
  let scope!: { slot: number; generation: number };
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source) as { kind: string; scope: typeof scope };
    if (command.kind === "complete") completionCount++;
    if (command.kind === "dispose") return JSON.stringify({ version: 2, kind: "disposed", session: "remove-scope", cancellations: [] });
    const initial = command.kind === "initialize";
    if (initial) scope = command.scope;
    return JSON.stringify({
      version: 2, kind: "frame", session: "remove-scope", revision: String(++revision), generation: String(revision), view: null,
      resourceScopes: initial ? [{ key: "task", parent: null }] : [],
      effects: initial ? [{ version: 2, requestId: "1", scope, resourceScope: "task", operation: { kind: "extension", name: "resource", payload: "" } }] : [],
      cancellations: [], subscriptions: [], outputs: [],
    });
  }, provider, { session: "remove-scope" });
  await client.initialize(null);
  await client.dispatch(null);
  assert.equal(cleaned, 1);
  assert.equal(client.activeEffects, 0);
  assert.equal(provider.pending, 0);
  finish("too late");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(completionCount, 0);
  await client.dispose();
  await provider.dispose();
});

test("scope cleanup failures are reported after the complete replacement frame is accepted", async () => {
  const seen: string[] = [];
  const provider = new BrowserEffectProvider({}, {
    allowedCapabilities: ["extension:resource"],
    extensions: new Map([["resource", (_payload, context) => {
      context.scope.defer(() => { seen.push("cleanup"); throw new Error("cleanup failed"); });
      return "opened";
    }]]),
  });
  let scope!: OpaqueHandle;
  let revision = 0;
  let mounted = true;
  const client = new LeanApplicationClient<boolean>(async source => {
    const command = JSON.parse(source) as { kind: string; scope: OpaqueHandle };
    if (command.kind === "dispose") return JSON.stringify({ version: 2, kind: "disposed", session: "cleanup-error", cancellations: [] });
    if (command.kind === "dispatch") mounted = false;
    const initial = command.kind === "initialize";
    if (initial) scope = command.scope;
    return JSON.stringify({
      version: 2, kind: "frame", session: "cleanup-error", revision: String(++revision), generation: String(revision), view: mounted,
      resourceScopes: mounted ? [{ key: "component", parent: null }] : [],
      effects: initial ? [{ version: 2, requestId: "1", scope, resourceScope: "component", operation: { kind: "extension", name: "resource", payload: "" } }] : [],
      cancellations: [], subscriptions: [], outputs: [],
    });
  }, provider, { session: "cleanup-error", onFrame: value => seen.push(`frame:${value.view}`), onError: error => {
    assert.ok(error instanceof AggregateError);
    seen.push("error");
  } });
  await client.initialize(null);
  await eventually(() => client.activeEffects === 0);
  await client.dispatch(null);
  assert.deepEqual(seen.slice(-3), ["cleanup", "frame:false", "error"]);
  await client.dispose();
  await provider.dispose();
});


test("subscription setup failure delivers a typed message without skipping frame effects and can recover", async () => {
  let revision = 0, timerCalls = 0, failures = 0, clicks = 0, present = false;
  let scope: unknown;
  const element = new EventTarget();
  const errors: unknown[] = [];
  const outputs: unknown[] = [];
  const provider = new BrowserEffectProvider({ timer: { async sleep() { timerCalls++; } } }, { allowedCapabilities: ["timer"] });
  const client = new LeanApplicationClient(async input => {
    const command = JSON.parse(input) as Record<string, unknown>;
    if (command.kind === "initialize") scope = command.scope;
    if (command.kind === "release") return JSON.stringify({version: 2, kind: "released", session: "setup"});
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: "setup", cancellations: []});
    if (command.kind === "subscriptionError") {
      failures++;
      assert.deepEqual(command.error, {code: "unavailable", message: "subscription watch matched no element"});
    }
    if (command.kind === "event") clicks++;
    if (command.kind === "dispatch") present = true;
    revision++;
    return JSON.stringify({version: 2, kind: "frame", session: "setup", revision: String(revision), generation: String(revision), view: null,
      resourceScopes: [], cancellations: [], outputs: command.kind === "initialize" ? ["rendered"] : [],
      effects: command.kind === "initialize" ? [{version: 2, requestId: "1", scope, resourceScope: null, operation: {kind: "sleep", milliseconds: "1"}}] : [],
      subscriptions: [{bindingId: String(revision), generation: String(revision), key: "watch", source: {kind: "dom", selector: "#conditional", eventType: "click", options: {capture: false, passive: false, once: false, preventDefault: false, stopPropagation: false}}, resourceScope: null}],
    });
  }, provider, { session: "setup", root: {querySelector: () => present ? element : null} as unknown as ParentNode,
    onError: error => errors.push(error), onOutput: output => outputs.push(output) });
  await client.initialize(null);
  await eventually(() => failures === 1 && client.activeEffects === 0);
  assert.equal(timerCalls, 1);
  assert.deepEqual(outputs, ["rendered"]);
  await client.dispatch(null);
  element.dispatchEvent(new Event("click"));
  await eventually(() => clicks === 1);
  assert.equal(failures, 1, "an unchanged failed source must not generate an error loop");
  assert.deepEqual(errors, []);
  await client.dispose();
  await provider.dispose();
});

test("a throwing addEventListener reports once per failure until registration succeeds", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const element = new FakeElement();
  const add = element.addEventListener.bind(element);
  let broken = true, revision = 0;
  element.addEventListener = (...args) => {
    if (broken) throw new Error("registration failed");
    add(...args);
  };
  const failures: string[] = [], errors: unknown[] = [];
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, bindingId} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") return JSON.stringify({version: 2, kind: "released", session});
    if (kind === "subscriptionError") failures.push(bindingId);
    // Bound a regression so an endless chain of microtasks cannot hang the test runner.
    return frame(session, scope, ++revision, {subscription: failures.length < 3});
  }, provider, {root: new FakeRoot(element) as unknown as ParentNode, onError: error => errors.push(error)});
  await client.initialize(null);
  await client.dispatch(null);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(failures, ["1"]);
  broken = false;
  await client.dispatch(null);
  assert.equal(getEventListeners(element, "click").length, 1);
  broken = true;
  const failed = await client.dispatch(null);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(failures, ["1", failed.subscriptions[0].bindingId]);
  assert.deepEqual(errors, []);
  await client.dispose();
  await provider.dispose();
});

test("a denied subscription sends only the capability error code and message to Lean", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const failures: unknown[] = [];
  const errors: unknown[] = [];
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    if (command.kind === "initialize") {
      const initial = JSON.parse(frame(command.session, command.scope, 1, {subscription: true}));
      initial.subscriptions[0].source = {kind: "extension", name: "blocked", payload: ""};
      return JSON.stringify(initial);
    }
    if (command.kind === "subscriptionError") {
      failures.push(command.error);
      return frame(command.session, command.scope, 2);
    }
    if (command.kind === "release") return JSON.stringify({version: 2, kind: "released", session: command.session});
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: []});
    throw new Error(`unexpected ${command.kind}`);
  }, provider, {onError: error => errors.push(error)});
  await client.initialize(null);
  await eventually(() => failures.length + errors.length > 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, [{code: "unavailable", message: "capability extension:blocked was not declared"}]);
  await client.dispose();
  await provider.dispose();
});

test("push subscriptions persist across frames, replace by source identity, and suppress disposed callbacks", async () => {
  let revision = 0, payload = "first", visible = true, starts = 0, cleaned = 0;
  const contexts: import("./subscriptions.mjs").HostSubscriptionContext[] = [];
  const events: unknown[] = [], errors: unknown[] = [];
  const provider = new BrowserEffectProvider({}, { allowedCapabilities: ["extension:push"],
    subscriptions: new Map([["push", (_input, context) => {starts++; contexts.push(context); return () => {cleaned++;};}]]) });
  const client = new LeanApplicationClient(async input => {
    const command = JSON.parse(input) as Record<string, unknown>;
    if (command.kind === "release") return JSON.stringify({version: 2, kind: "released", session: "push"});
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: "push", cancellations: []});
    if (command.kind === "event") events.push(command.payload);
    if (command.kind === "dispatch" && command.payload === "replace") payload = "second";
    if (command.kind === "dispatch" && command.payload === "remove") visible = false;
    revision++;
    return JSON.stringify({version: 2, kind: "frame", session: "push", revision: String(revision), generation: String(revision), view: null,
      resourceScopes: [{key: "component", parent: null}], effects: [], cancellations: [], outputs: [],
      subscriptions: visible ? [{key: "channel", bindingId: String(revision), generation: String(revision), resourceScope: "component",
        source: {kind: "extension", name: "push", payload}}] : []});
  }, provider, {session: "push", onError: error => errors.push(error)});
  await client.initialize(null);
  await eventually(() => starts === 1);
  await client.dispatch("unrelated");
  contexts[0]!.emit({count: 1});
  await eventually(() => events.length === 1);
  assert.equal(starts, 1);
  await client.dispatch("replace");
  await eventually(() => starts === 2 && cleaned === 1);
  contexts[0]!.emit({count: 2});
  contexts[1]!.emit({count: 3});
  await eventually(() => events.length === 2);
  await client.dispatch("remove");
  await eventually(() => cleaned === 2);
  contexts[1]!.emit({count: 4});
  await client.dispatch("flush");
  assert.deepEqual(events, [{count: 1}, {count: 3}]);
  assert.deepEqual(errors, []);
  await client.dispose(); await provider.dispose();
});

test("observer subscriptions follow replaced DOM targets without restarting on unrelated frames", async () => {
  let revision = 0, target = {} as Element, starts = 0, disconnected = 0;
  const observed: Element[] = [];
  class Observer {
    constructor(_callback: ResizeObserverCallback) { starts++; }
    observe(value: Element) { observed.push(value); }
    disconnect() { disconnected++; }
  }
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["dom"]});
  const client = new LeanApplicationClient(async text => {
    const command = JSON.parse(text) as Record<string, unknown>;
    if (command.kind === "release") return JSON.stringify({version: 2, kind: "released", session: "resize"});
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: "resize", cancellations: []});
    revision++;
    return JSON.stringify({version: 2, kind: "frame", session: "resize", revision: String(revision), generation: String(revision), view: command.payload,
      resourceScopes: [], effects: [], cancellations: [], outputs: [], subscriptions: [{key: "size", bindingId: String(revision), generation: String(revision), resourceScope: null,
        source: {kind: "resize", selector: "#box", box: "content-box"}}]});
  }, provider, {session: "resize", root: {querySelector: () => target} as unknown as ParentNode,
    subscriptionEnvironment: {ResizeObserver: Observer as unknown as typeof ResizeObserver},
    onFrame(frame) { if (frame.view === "replace") target = {} as Element; }});
  await client.initialize(null);
  await eventually(() => starts === 1);
  await client.dispatch("unrelated");
  assert.equal(starts, 1);
  await client.dispatch("replace");
  await eventually(() => starts === 2 && disconnected === 1);
  assert.notEqual(observed[0], observed[1]);
  await client.dispose(); await provider.dispose();
  assert.equal(disconnected, 2);
});

test("concurrent worker and client shutdown share cleanup after provider disposal", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let disposeCalls = 0;
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    if (command.kind === "initialize") return frame("shutdown", command.scope, 1);
    if (command.kind === "dispose") {
      disposeCalls++;
      await pending;
      return JSON.stringify({version: 2, kind: "disposed", session: "shutdown", cancellations: []});
    }
    throw new Error(`unexpected ${command.kind}`);
  }, provider, {session: "shutdown"});
  await client.initialize(null);
  const graceful = client.dispose();
  assert.equal(client.dispose(), graceful);
  await provider.dispose();
  finish();
  await graceful;
  assert.equal(disposeCalls, 1);
  assert.equal(client.disposed, true);
  await client.dispose();
});

test("disposal waits for in-flight initialization and closes Lean without presenting the frame", async () => {
  const commands: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider = new BrowserEffectProvider({timer: {async sleep() { commands.push("effect"); }}}, {allowedCapabilities: ["timer"]});
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    commands.push(command.kind);
    if (command.kind === "initialize") {
      await gate;
      return frame(command.session, command.scope, 1, {effect: true});
    }
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: ["1"]});
    throw new Error(`unexpected ${command.kind}`);
  }, provider, {onFrame: () => commands.push("frame")});
  const initialized = assert.rejects(client.initialize(null), {name: "ApplicationQueueError", code: "disposed"});
  const disposed = client.dispose();
  assert.deepEqual(commands, ["initialize"]);
  release();
  await Promise.all([initialized, disposed]);
  assert.deepEqual(commands, ["initialize", "dispose"]);
  assert.equal(client.initialized, false);
  assert.equal(client.disposed, true);
  await provider.dispose();
});

test("disposal closes a committed session when local initialization decoding fails", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  let live = false;
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    if (command.kind === "initialize") {
      live = true;
      const initial = JSON.parse(frame(command.session, command.scope, 1));
      return JSON.stringify({...initial, outputs: [1, 2]});
    }
    assert.equal(command.kind, "dispose");
    assert.equal(live, true);
    live = false;
    return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: []});
  }, provider, {maxOutputs: 1});
  await assert.rejects(client.initialize(null), /outputs exceeds 1/);
  assert.equal(client.initialized, false);
  assert.equal(live, true);
  await client.dispose();
  assert.equal(live, false);
  assert.equal(client.disposed, true);
  await provider.dispose();
});

test("disposal waits for a pre-commit initialization error and leaves no session to close", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const commands: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new LeanApplicationClient(async source => {
    commands.push(JSON.parse(source).kind);
    await gate;
    return JSON.stringify({version: 2, kind: "error", code: "application", message: "invalid initial model"});
  }, provider);
  const initialized = assert.rejects(client.initialize(null), {code: "remote", message: "application: invalid initial model"});
  const disposed = client.dispose();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(client.disposed, false);
  release();
  await Promise.all([initialized, disposed]);
  assert.deepEqual(commands, ["initialize"]);
  assert.equal(client.disposed, true);
  await provider.dispose();
});

test("an ambiguous initialization failure tolerates an already empty remote session", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const commands: string[] = [];
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    commands.push(command.kind);
    if (command.kind === "initialize") throw new Error("lost initialization response");
    return JSON.stringify({version: 2, kind: "error", code: "application", message: "application is not initialized"});
  }, provider);
  await assert.rejects(client.initialize(null), /lost initialization response/);
  await client.dispose();
  assert.deepEqual(commands, ["initialize", "dispose"]);
  await provider.dispose();
});

for (const callback of ["onFrame", "onOutput", "addEventListener"] as const) {
  test(`disposing from ${callback} stops frame delivery and leaves no listeners or effects`, async () => {
    let starts = 0;
    const provider = new BrowserEffectProvider({timer: {async sleep() { starts++; }}}, {allowedCapabilities: ["timer"]});
    const element = new FakeElement();
    const outputs: unknown[] = [];
    const commands: string[] = [];
    const client = new LeanApplicationClient(async source => {
      const command = JSON.parse(source);
      commands.push(command.kind);
      if (command.kind === "initialize") {
        const initial = JSON.parse(frame(command.session, command.scope, 1, {subscription: true, effect: true}));
        return JSON.stringify({...initial, outputs: [1, 2]});
      }
      assert.equal(command.kind, "dispose");
      if (callback === "onFrame") throw new Error("remote disposal failed");
      return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: ["1"]});
    }, provider, {
      root: new FakeRoot(element) as unknown as ParentNode,
      onFrame() {
        if (callback === "onFrame") return client.dispose();
      },
      onOutput(value) {
        outputs.push(value);
        if (callback === "onOutput") return client.dispose();
      },
    });
    if (callback === "addEventListener") {
      const add = element.addEventListener.bind(element);
      element.addEventListener = (...args) => { add(...args); void client.dispose(); };
    }
    await assert.rejects(client.initialize(null), {code: "disposed"});
    if (callback === "onFrame") await assert.rejects(client.dispose(), /remote disposal failed/);
    else await client.dispose();
    assert.equal(client.disposed, true);
    assert.deepEqual(commands, ["initialize", "dispose"]);
    assert.deepEqual(outputs, callback === "onOutput" ? [1] : []);
    assert.equal(getEventListeners(element, "click").length, 0);
    assert.equal(starts, 0);
    assert.equal(client.activeEffects, 0);
    await provider.dispose();
  });
}

test("disposal cancels queued commands and prevents a pending frame from painting or starting effects", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let effects = 0;
  let scope!: OpaqueHandle;
  let frames = 0;
  const commands: string[] = [];
  const provider = new BrowserEffectProvider({timer: {sleep: async () => { effects++; }}}, {allowedCapabilities: ["timer"]});
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    commands.push(command.kind);
    if (command.kind === "initialize") { scope = command.scope; return frame("pending-shutdown", scope, 1); }
    if (command.kind === "dispatch") {
      await pending;
      return frame("pending-shutdown", scope, 2, {effect: true, subscription: true});
    }
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: "pending-shutdown", cancellations: []});
    throw new Error(`unexpected ${command.kind}`);
  }, provider, {session: "pending-shutdown", onFrame: () => { frames++; }});
  await client.initialize(null);
  const current = assert.rejects(client.dispatch("current"), {name: "ApplicationQueueError", code: "disposed"});
  const queued = assert.rejects(client.dispatch("queued"), {name: "ApplicationQueueError", code: "disposed"});
  const disposed = client.dispose();
  finish();
  await Promise.all([current, queued, disposed]);
  assert.deepEqual(commands, ["initialize", "dispatch", "dispose"]);
  assert.equal(frames, 1);
  assert.equal(effects, 0);
  await provider.dispose();
});


test("queued byte messages snapshot caller buffers before later commands run", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const received: unknown[] = [];
  let revision = 0;
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const client = new LeanApplicationClient({invokeBytes: async bytes => {
    const packet = decodePacket(bytes);
    const command = JSON.parse(packet.metadata);
    if (command.kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session: command.session, cancellations: []});
    if (command.kind === "dispatch") {
      if (received.length === 0) { received.push("held"); await held; }
      received.push(restorePacketValue(command.payload, packet.attachments));
    }
    return encodeJsonPacket(JSON.parse(frame(command.session, {slot: 1, generation: 1}, ++revision)));
  }}, provider);
  await client.initialize(null);
  const first = client.dispatch("first");
  const buffer = new Uint8Array([7]);
  const second = client.dispatch({buffer});
  buffer[0] = 99;
  release();
  await Promise.all([first, second]);
  assert.deepEqual(received, ["held", "first", {buffer: new Uint8Array([7])}]);
  await client.dispose();
  await provider.dispose();
});

test("queued controls change metadata without accepting frames and preserve command order", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const commands: string[] = [];
  const views: unknown[] = [];
  let resolveFirst: (() => void) | undefined;
  let controlCount = 0, revision = 0;
  const client = new LeanApplicationClient({async invokeBytes(bytes) {
    const packet = decodePacket(bytes);
    const command = restorePacketValue(JSON.parse(packet.metadata), packet.attachments) as {kind: string; session: string; payload: unknown};
    commands.push(command.kind);
    if (command.kind === "control") {
      controlCount++;
      if (controlCount === 1) await new Promise<void>(resolve => {resolveFirst = resolve;});
      return encodeJsonPacket({version: 2, kind: "control", session: command.session, payload: command.payload});
    }
    if (command.kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session: command.session, cancellations: []});
    return encodeJsonPacket(JSON.parse(frame(command.session, {slot: 1, generation: 1}, ++revision)));
  }}, provider, {maxQueuedCommands: 2, onFrame: frame => {views.push(frame.view);}});
  assert.equal(client.canControl, false);
  await assert.rejects(client.control(null), /current state/);
  await client.initialize(null);
  assert.equal(client.canControl, true);
  const capture = client.control({kind: "capture", payload: {$binary: 3}});
  const release = client.control({kind: "release"});
  const changed = client.dispatch(null);
  assert.equal(client.canControl, false);
  assert.deepEqual(commands, ["initialize", "control"]);
  resolveFirst!();
  assert.deepEqual(await capture, {kind: "capture", payload: {$binary: 3}});
  assert.deepEqual(await release, {kind: "release"});
  await changed;
  assert.deepEqual(commands, ["initialize", "control", "control", "dispatch"]);
  assert.deepEqual(views, [{revision: 1}, {revision: 2}]);
  assert.equal(client.canControl, true);
  const before = commands.length;
  await assert.rejects(client.control(new Uint8Array([1])), /binary attachments/);
  assert.equal(commands.length, before);
  await client.dispose();
  assert.equal(client.canControl, false);
  await assert.rejects(client.control(null), /current state/);
  await provider.dispose();
});

test("full view recovery stays in the active job and delivers the original outputs once", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const commands: string[] = [];
  const outputs: unknown[] = [];
  let received = 0;
  let failFull = false;
  let recovered = 0;
  const client = new LeanApplicationClient<{full?: boolean}, unknown>({async invokeBytes(bytes) {
    const packet = decodePacket(bytes);
    const command = restorePacketValue(JSON.parse(packet.metadata), packet.attachments) as {kind: string; session: string};
    commands.push(command.kind);
    if (command.kind === "control") return encodeJsonPacket({version: 2, kind: "control", session: command.session, payload: {full: true}});
    if (command.kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session: command.session, cancellations: []});
    const value = JSON.parse(frame(command.session, {slot: 1, generation: 1}, ++received));
    value.view = {};
    value.outputs = [received];
    return encodeJsonPacket(value);
  }}, provider, {
    onFrame: frame => {if (!frame.view.full || failFull) throw new Error("view-base");},
    recoverView: (_frame, error) => {
      assert.equal((error as Error).message, "view-base");
      recovered++;
      return {payload: {kind: "resync"}, decode: payload => payload as {full: boolean}};
    },
    onOutput: output => {outputs.push(output);},
  });
  await client.initialize(null);
  assert.deepEqual(commands, ["initialize", "control"]);
  assert.deepEqual(outputs, [1]);
  failFull = true;
  await assert.rejects(client.dispatch(null), /view-base/);
  assert.equal(recovered, 2);
  assert.deepEqual(commands, ["initialize", "control", "dispatch", "control"]);
  assert.deepEqual(outputs, [1]);
  await client.dispose();
  await provider.dispose();
});

test("view recovery preserves the original effect and subscription until presentation succeeds", async () => {
  let starts = 0;
  let cancelled = 0;
  const provider = new BrowserEffectProvider({timer: {sleep(_milliseconds, context = {}) {
    starts++;
    return new Promise<void>((_resolve, reject) => context.signal?.addEventListener("abort", () => {
      cancelled++;
      reject(context.signal?.reason);
    }, {once: true}));
  }}}, {allowedCapabilities: ["timer"]});
  const element = new FakeElement();
  const commands: string[] = [];
  const outputs: unknown[] = [];
  let revision = 0;
  let scope!: {slot: number; generation: number};
  const client = new LeanApplicationClient<{full: boolean}, unknown>(async source => {
    const command = JSON.parse(source) as {kind: string; session: string; scope: typeof scope};
    commands.push(command.kind);
    if (command.kind === "initialize") scope = command.scope;
    if (command.kind === "control") {
      assert.equal(starts, 0);
      assert.equal(element.dispatchEvent(new Event("click", {cancelable: true})), true);
      return JSON.stringify({version: 2, kind: "control", session: command.session, payload: {full: true}});
    }
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: ["1"]});
    if (command.kind === "release") return JSON.stringify({version: 2, kind: "released", session: command.session});
    const value = JSON.parse(frame(command.session, scope, ++revision, {effect: command.kind === "initialize", subscription: true}));
    value.view = {full: command.kind !== "initialize"};
    value.outputs = [revision];
    return JSON.stringify(value);
  }, provider, {
    root: new FakeRoot(element) as unknown as ParentNode,
    onFrame: frame => {if (!frame.view.full) throw new Error("base-generation");},
    recoverView: (_frame, error) => (error as Error).message === "base-generation"
      ? {payload: {kind: "resync"}, decode: payload => payload as {full: boolean}} : null,
    onOutput: value => {outputs.push(value);},
  });
  await client.initialize(null);
  assert.equal(starts, 1);
  assert.deepEqual(outputs, [1]);
  assert.equal(element.dispatchEvent(new Event("click", {cancelable: true})), false);
  await eventually(() => commands.includes("event"));
  await eventually(() => outputs.length === 2);
  assert.equal(starts, 1);
  assert.deepEqual(outputs, [1, 2]);
  assert.equal(commands.filter(kind => kind === "control").length, 1);
  await client.dispose();
  await provider.dispose();
  assert.equal(cancelled, 1);
});

function fetchFrame(session: string, scope: OpaqueHandle, kind: "fetch" | "fetchOpen"): string {
  const initial = JSON.parse(frame(session, scope, 1, {effect: true}));
  initial.effects[0].operation = {kind, request: {
    url: "https://example.test/", method: "POST", version: "HTTP/1.1", headers: [],
    body: kind === "fetchOpen" ? {kind: "stream", expectedBytes: null} : {kind: "buffered", bytes: ""},
    authentication: {kind: "anonymous"}, credentials: "omit", redirect: "error", originPolicy: {kind: "any"},
    limits: {requestBytes: "8388608", responseBytes: "8388608", headerBytes: "65536"},
  }};
  return JSON.stringify(initial);
}

test("cancelling a completed Fetch open behind dispatch releases its handle immediately", async () => {
  const handles = new OpaqueHandleTable();
  let finishOpen!: () => void, finishDispatch!: () => void;
  const opening = new Promise<void>(resolve => { finishOpen = resolve; });
  const dispatching = new Promise<void>(resolve => { finishDispatch = resolve; });
  let disposed = 0;
  const provider = new BrowserEffectProvider({fetch: {
    async request() { throw new Error("unexpected buffered request"); },
    async open() {
      await opening;
      return {
        async write() {}, async read() { return null; },
        async finish() { throw new Error("unexpected finish"); },
        async dispose() { disposed++; },
      };
    },
  }}, {allowedCapabilities: ["fetch"], handles});
  const commands: string[] = [];
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    commands.push(command.kind);
    if (command.kind === "initialize") return fetchFrame(command.session, command.scope, "fetchOpen");
    if (command.kind === "dispatch") {
      await dispatching;
      return frame(command.session, command.scope, 2, {cancel: true});
    }
    assert.equal(command.kind, "dispose");
    return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: []});
  }, provider);
  await client.initialize(null);
  const dispatch = client.dispatch(null);
  assert.deepEqual(commands, ["initialize", "dispatch"]);
  finishOpen();
  await eventually(() => client.queuedCommands === 1);
  assert.equal(provider.pending, 0);
  assert.equal(handles.size, 1);
  finishDispatch();
  await dispatch;
  assert.equal(client.activeEffects, 0);
  assert.equal(handles.size, 0);
  assert.equal(disposed, 1);
  assert.deepEqual(commands, ["initialize", "dispatch"]);
  await client.dispose();
  await provider.dispose();
  assert.equal(disposed, 1);
});

for (const outcome of ["limited", "cancelled behind dispatch", "rejected", "delivered"]) {
  test(`DOM query and creation handle ownership when completions are ${outcome}`, async () => {
    let removed = 0;
    const dom = createDomCapability({
      querySelector: () => ({}), createElement: () => ({remove() { removed++; }}),
    } as unknown as Document);
    const provider = new BrowserEffectProvider({dom}, {allowedCapabilities: ["dom"]});
    const runtime = LeanWasmRuntime.fromEmscriptenModule(await emscriptenEchoFixture(),
      {maxInputBytes: outcome === "limited" ? 128 : 1024});
    const errors: unknown[] = [], completions: string[] = [];
    let scope: OpaqueHandle, revision = 0;
    const client = new LeanApplicationClient(async source => {
      const command = JSON.parse(runtime.invokeText(source));
      const {kind, session} = command;
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      if (kind === "initialize") scope = command.scope;
      const next = JSON.parse(frame(session, scope, ++revision));
      if (kind === "dispatch" && command.payload === "start") {
        next.effects = [{kind: "domQuery", selector: "#node"}, {kind: "domCreate", tagName: "div"}]
          .map((operation, i) => ({version: 2, scope, operation, requestId: String(i + 1), resourceScope: null}));
      } else if (kind === "dispatch") {
        await eventually(() => client.queuedCommands === 2);
        assert.equal(provider.pending, 0);
        assert.equal(dom.handles.size, 2);
        next.cancellations = ["1", "2"];
      } else if (kind !== "initialize") {
        completions.push(kind);
        if (kind === "complete") assert.ok(dom.handles.has(command.completion.value.value, "dom-node"));
        if (outcome === "rejected") return JSON.stringify({version: 2, kind: "error", code: "application", message: "rejected"});
      }
      return JSON.stringify(next);
    }, provider, {session: "s", onError: error => errors.push(error)});
    try {
      await client.initialize(null);
      const rounds = outcome === "limited" ? 5 : 1;
      for (let i = 0; i < rounds; i++) {
        const started = client.dispatch("start");
        if (outcome === "cancelled behind dispatch") await client.dispatch("cancel");
        await started;
        await eventually(() => client.activeEffects === 0 && (outcome !== "rejected" || errors.length === 2));
        if (outcome === "rejected") {
          for (const error of errors) assert.match(String(error), /application: rejected/);
        } else assert.deepEqual(errors, []);
        assert.equal(dom.handles.size, outcome === "delivered" ? 2 : 0);
        assert.equal(removed, outcome === "delivered" ? 0 : i + 1);
      }
      assert.deepEqual(completions, outcome === "cancelled behind dispatch" ? []
        : Array(rounds * 2).fill(outcome === "limited" ? "completeLimit" : "complete"));
      await client.dispose();
      assert.equal(dom.handles.size, 0);
      assert.equal(removed, rounds);
    } finally {
      await provider.dispose();
      runtime.dispose();
    }
  });
}

test("invalid custom Fetch status completes the continuation with a host failure", async () => {
  const provider = new BrowserEffectProvider({fetch: {async request() {
    return {url: "https://example.test/", status: 42, statusText: "", responseType: "basic",
      headers: [], body: new Uint8Array()};
  }}}, {allowedCapabilities: ["fetch"]});
  const completions: Array<{kind: string; requestId: string; error: {message: string}}> = [];
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    if (command.kind === "initialize") return fetchFrame(command.session, command.scope, "fetch");
    if (command.kind === "complete") {
      completions.push(command.completion);
      return frame(command.session, command.scope, 2);
    }
    return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: []});
  }, provider);
  await client.initialize(null);
  await eventually(() => completions.length > 0);
  assert.equal(completions[0].kind, "failure");
  assert.match(completions[0].error.message, /status/);
  assert.equal(completions[0].requestId, "1");
  assert.equal(client.activeEffects, 0);
  await client.dispose();
  await provider.dispose();
});

for (const oversized of ["body", "header count", "header value", "URL", "escaped JSON", "failure message"]) {
  test(`resident decoder limits apply to the completion's ${oversized} even with a more permissive provider`, async () => {
    const maximum = 1024 * 1024;
    let signal: AbortSignal | undefined;
    const provider = new BrowserEffectProvider({fetch: {async request(_request, context) {
      signal = context?.signal;
      const count = oversized === "header count" ? 257 : oversized === "escaped JSON" ? 3 : 1;
      const value = oversized === "escaped JSON" ? "&".repeat(maximum)
        : oversized === "header value" ? "x".repeat(maximum + 1) : "ok";
      return {
        url: oversized === "URL" ? "x".repeat(maximum + 1) : "https://example.test/",
        status: 200, statusText: "OK", responseType: "basic",
        headers: Array.from({length: count}, (_, i) => [`x-${i}`, value] as const),
        body: new Uint8Array(oversized === "body" ? 8 * maximum + 1 : 0),
      };
    }}}, {allowedCapabilities: ["fetch"], maxBinaryBytes: 16 * maximum, maxTextScalars: 2 * maximum, maxHeaders: 512});
    if (oversized === "failure message") {
      provider.handle = async () => ({version: 2, requestId: "1", kind: "failure",
        error: {code: "network", message: "x".repeat(maximum + 1)}});
    }
    const commands: string[] = [], errors: unknown[] = [];
    const client = new LeanApplicationClient({invokeBytes(bytes) {
      const {kind, session, scope, requestId, completion} = JSON.parse(decodePacket(bytes).metadata);
      if (kind === "initialize") {
        const initial = JSON.parse(fetchFrame(session, scope, "fetch"));
        initial.effects[0].operation.request.body.bytes = new Uint8Array();
        return encodeJsonPacket(initial);
      }
      if (kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session, cancellations: []});
      commands.push(kind);
      if (oversized === "failure message") {
        assert.equal(completion.error.code, "network");
        assert.ok(completion.error.message.length <= maximum);
      } else {
        assert.equal(requestId, "1");
      }
      return encodeJsonPacket(JSON.parse(frame(session, scope, 2)));
    }}, provider, {onError: error => errors.push(error)});
    await client.initialize(null);
    await eventually(() => !client.activeEffects || errors.length > 0);
    assert.deepEqual(commands, [oversized === "failure message" ? "complete" : "completeLimit"]);
    assert.deepEqual(errors, []);
    if (oversized !== "failure message") assert.equal(signal?.aborted, true);
    await client.dispose();
    await provider.dispose();
  });
}

test("client and provider disposal wait for an already closing subscription", async () => {
  const handles = new OpaqueHandleTable();
  const parentScope = new ResourceScope();
  const parentHandle = handles.retain(parentScope, "host-object", {});
  let childHandle!: OpaqueHandle;
  let finish!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const closing = new Promise<void>(resolve => { started = resolve; });
  const provider = new BrowserEffectProvider({}, {handles, parentScope, allowedCapabilities: ["extension:watch"],
    subscriptions: new Map([["watch", (_, context) => {
      childHandle = handles.retain(context.scope, "host-object", {});
      return async () => { started(); await gate; };
    }]])});
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session: command.session, cancellations: []});
    const initial = JSON.parse(frame(command.session, command.scope, 1, {subscription: true}));
    initial.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
    return JSON.stringify(initial);
  }, provider);
  await client.initialize(null);
  assert.equal(handles.size, 2);
  const done: string[] = [];
  const local = client.dispose().then(() => done.push("client"));
  await closing;
  const root = provider.dispose().then(() => done.push("provider"));
  const parent = parentScope.dispose().then(() => done.push("parent"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(handles.size, 1);
  assert.equal(handles.has(childHandle), false);
  assert.equal(handles.has(parentHandle), true);
  assert.deepEqual(done, []);
  finish();
  await Promise.all([local, root, parent]);
  assert.deepEqual(done.sort(), ["client", "parent", "provider"]);
  assert.equal(handles.size, 0);
});

test("client and provider disposal join async cleanup returned after subscription disposal begins", async () => {
  let resolveSetup!: (cleanup: () => Promise<void>) => void, finishCleanup!: () => void;
  const setup = new Promise<() => Promise<void>>(resolve => { resolveSetup = resolve; });
  const gate = new Promise<void>(resolve => { finishCleanup = resolve; });
  let signal!: AbortSignal;
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
    subscriptions: new Map([["watch", (_, context) => { signal = context.signal; return setup; }]])});
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    const initial = JSON.parse(frame(session, scope, 1, {subscription: true}));
    initial.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
    return JSON.stringify(initial);
  }, provider);
  await client.initialize(null);
  const events: string[] = [];
  const local = client.dispose().then(() => events.push("client"));
  assert.equal(signal.aborted, true);
  const root = provider.dispose().then(() => events.push("provider"));
  await new Promise<void>(resolve => setImmediate(resolve));
  resolveSetup(async () => { events.push("cleanup"); await gate; events.push("finished"); });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["cleanup"]);
  finishCleanup();
  await Promise.all([local, root]);
  assert.deepEqual(events.slice(0, 2), ["cleanup", "finished"]);
  assert.deepEqual(events.slice(2).sort(), ["client", "provider"]);
});

test("a failed presentation releases old bindings before a missing target triggers another subscribed frame", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const element = new FakeElement();
  const retained = new Set<string>();
  const maxRetainedBindings = 2;
  const errors: unknown[] = [];
  const commands: string[] = [];
  let revision = 0;
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    const {kind, session} = command;
    commands.push(kind);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") {
      for (const id of command.bindingIds) assert.ok(retained.delete(id));
      return JSON.stringify({version: 2, kind: "released", session});
    }
    if (kind === "subscriptionError") {
      assert.equal(command.bindingId, "2");
      assert.match(command.error.message, /matched no element/);
    }
    assert.ok(retained.size < maxRetainedBindings, "maxRetainedBindings exceeded");
    retained.add(String(++revision));
    const next = JSON.parse(frame(session, command.scope, revision, {subscription: true}));
    if (revision === 2) next.subscriptions[0].source.selector = "#missing";
    return JSON.stringify(next);
  }, provider, {
    root: new FakeRoot(element) as unknown as ParentNode,
    maxQueuedCommands: 1,
    onFrame(value) { if (value.revision === "2") throw new Error("paint failed"); },
    onError: error => errors.push(error),
  });
  await client.initialize(null);
  await assert.rejects(client.dispatch(null), /paint failed/);
  await eventually(() => errors.length > 0 || (revision === 3 && retained.size === 1));
  assert.deepEqual(errors, []);
  assert.deepEqual(commands, ["initialize", "dispatch", "release", "subscriptionError", "release"]);
  assert.deepEqual([...retained], ["3"]);
  assert.equal(getEventListeners(element, "click").length, 1);
  await client.dispose();
  await provider.dispose();
});

test("failed presentations rotate committed bindings and complete committed effects", async () => {
  const provider = new BrowserEffectProvider({timer: {async sleep() {}}}, {allowedCapabilities: ["timer"]});
  const retained = new Set<string>();
  const element = new FakeElement();
  let revision = 0, completions = 0;
  let scope!: OpaqueHandle;
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source);
    const {session} = command;
    if (command.kind === "initialize") scope = command.scope;
    if (command.kind === "release") {
      for (const id of command.bindingIds) assert.equal(retained.delete(id), true);
      return JSON.stringify({version: 2, kind: "released", session});
    }
    if (command.kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (command.kind === "complete") completions++;
    assert.ok(retained.size < 2, "maxRetainedBindings exceeded");
    retained.add(String(++revision));
    return frame(session, scope, revision, {subscription: true, effect: revision === 3});
  }, provider, {
    root: new FakeRoot(element) as unknown as ParentNode,
    onFrame(value) { if (["2", "3"].includes(value.revision)) throw new Error("paint failed"); },
  });
  await client.initialize(null);
  await assert.rejects(client.dispatch(null), /paint failed/);
  await assert.rejects(client.dispatch(null), /paint failed/);
  await eventually(() => completions === 1);
  await client.dispatch(null);
  await client.dispatch(null);
  assert.deepEqual([...retained], [String(revision)]);
  assert.equal(getEventListeners(element, "click").length, 1);
  assert.equal(client.activeEffects, 0);
  await client.dispose();
  await provider.dispose();
});

test("a 128-byte input limit allows all 32 retired bindings to be released before the next transition", () => checkReleaseChunks(false));
test("worker request limits split retired binding releases before the next transition", () => checkReleaseChunks(true));

async function checkReleaseChunks(worker: boolean) {
  const maxInputBytes = 128, maxRetainedBindings = 64;
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const errors: unknown[] = [];
  const retained = new Set<string>();
  const released: string[] = [];
  let revision = 0;
  const client = new LeanApplicationClient(async source => {
    if (Buffer.byteLength(source) > maxInputBytes) {
      if (worker) throw new WorkerProtocolError("request-message-limit", "worker request exceeds 128 bytes");
      return JSON.stringify({version: 2, kind: "error", code: "input-limit", message: "application command exceeds its byte limit"});
    }
    const {kind, session, scope, bindingIds} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") {
      for (const id of bindingIds) {
        assert.ok(retained.delete(id));
        released.push(id);
      }
      return JSON.stringify({version: 2, kind: "released", session});
    }
    assert.ok(retained.size + 32 <= maxRetainedBindings, "maxRetainedBindings exceeded");
    const next = JSON.parse(frame(session, scope, ++revision, {subscription: true}));
    next.subscriptions = Array.from({length: 32}, (_, i) => {
      const bindingId = String(32 * (revision - 1) + i + 1);
      retained.add(bindingId);
      return {...next.subscriptions[0], key: String(i), bindingId};
    });
    return JSON.stringify(next);
  }, provider, {session: "s", root: {querySelector: () => new FakeElement()} as unknown as ParentNode,
    onError: error => errors.push(error)});
  await client.initialize(null);
  await client.dispatch(null);
  const third = await client.dispatch(null);
  assert.equal(third.subscriptions.length, 32);
  await eventually(() => released.length === 64 || errors.length > 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(released, Array.from({length: 64}, (_, i) => String(i + 1)));
  assert.deepEqual([...retained], third.subscriptions.map(source => source.bindingId));
  await client.dispose();
  await provider.dispose();
}

test("a rejected single binding release closes the session before another transition", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  const errors: unknown[] = [];
  const commands: string[] = [];
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, bindingIds} = JSON.parse(source);
    commands.push(kind);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") {
      assert.deepEqual(bindingIds, ["1"]);
      return JSON.stringify({version: 2, kind: "error", code: "input-limit", message: "input too large"});
    }
    return frame(session, scope, commands.length, {subscription: true});
  }, provider, {root: new FakeRoot(new FakeElement()) as unknown as ParentNode, onError: error => errors.push(error)});
  await client.initialize(null);
  await client.dispatch(null);
  await assert.rejects(client.dispatch(null), {code: "disposed"});
  await eventually(() => client.disposed);
  assert.deepEqual(commands, ["initialize", "dispatch", "release", "dispose"]);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /limit/);
  await provider.dispose();
});

for (const maxInputBytes of [192, 128]) {
  test(`an oversized effect settles once and stays tracked until accepted under a ${maxInputBytes}-byte limit`, async () => {
    const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:large"],
      extensions: new Map([["large", () => "λ".repeat(512)]])});
    const errors: unknown[] = [];
    const frames: string[] = [];
    const tracking: number[] = [];
    let pending = true;
    const client = new LeanApplicationClient(async source => {
      const {kind, session, scope, completion, requestId} = JSON.parse(source);
      if (kind === "initialize") {
        assert.ok(Buffer.byteLength(source) <= maxInputBytes);
        const initial = JSON.parse(frame(session, scope, 1, {effect: true}));
        initial.effects[0].operation = {kind: "extension", name: "large", payload: ""};
        return JSON.stringify(initial);
      }
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      tracking.push(client.activeEffects);
      if (Buffer.byteLength(source) > maxInputBytes) {
        assert.equal(kind, "complete");
        assert.equal(completion.kind, "success");
        assert.equal(completion.requestId, "1");
        return JSON.stringify({version: 2, kind: "error", code: "input-limit", message: "application command exceeds its byte limit"});
      }
      assert.ok(pending, "duplicate completion");
      assert.equal(kind, "completeLimit");
      assert.equal(requestId, "1");
      pending = false;
      return frame(session, scope, 2);
    }, provider, {session: "s", onError: error => errors.push(error), onFrame: value => frames.push(value.revision)});
    await client.initialize(null);
    await eventually(() => frames.length === 2 || errors.length > 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(frames, ["1", "2"]);
    assert.equal(pending, false);
    assert.deepEqual(tracking, [1, 1]);
    assert.equal(client.activeEffects, 0);
    assert.equal(provider.pending, 0);
    await client.dispose();
    await provider.dispose();
  });
}

test("a Wasm input rejection closes the Fetch transaction before completeLimit replies", () => checkPendingLimit("fetchOpen"));
test("a Wasm input rejection releases the DOM handle before completeLimit replies", () => checkPendingLimit("domCreate"));

async function checkPendingLimit(operation: "fetchOpen" | "domCreate") {
  const runtime = LeanWasmRuntime.fromEmscriptenModule(await emscriptenEchoFixture(), {maxInputBytes: 128});
  let closed = 0;
  let transactionSignal: AbortSignal | undefined;
  const dom = createDomCapability({createElement: () => ({remove() { closed++; }})} as unknown as Document);
  const handles = dom.handles;
  const provider = new BrowserEffectProvider({dom, fetch: {
    async request() { throw new Error("unexpected buffered request"); },
    async open(_request, context) {
      transactionSignal = context?.signal;
      return {
        async write() {}, async read() { return null; },
        async finish() { throw new Error("unexpected finish"); },
        async dispose() { closed++; },
      };
    },
  }}, {allowedCapabilities: ["dom", "fetch"], handles});
  const errors: unknown[] = [];
  const frames: string[] = [];
  let acknowledge!: () => void;
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, requestId} = JSON.parse(runtime.invokeText(source));
    if (kind === "initialize") {
      if (operation === "fetchOpen") return fetchFrame(session, scope, operation);
      const initial = JSON.parse(frame(session, scope, 1, {effect: true}));
      initial.effects[0].operation = {kind: operation, tagName: "div"};
      return JSON.stringify(initial);
    }
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    assert.equal(kind, "completeLimit");
    assert.equal(requestId, "1");
    assert.equal(handles.size, 0);
    if (operation === "fetchOpen") assert.equal(transactionSignal?.aborted, true);
    await new Promise<void>(resolve => { acknowledge = resolve; });
    return frame(session, scope, 2);
  }, provider, {session: "s", onError: error => errors.push(error), onFrame: value => frames.push(value.revision)});
  await client.initialize(null);
  await eventually(() => !!acknowledge || errors.length > 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(frames, ["1"]);
  assert.equal(client.activeEffects, 1);
  assert.equal(closed, 1);
  acknowledge();
  await eventually(() => frames.length === 2 || errors.length > 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(frames, ["1", "2"]);
  assert.equal(client.activeEffects, 0);
  assert.equal(handles.size, 0);
  assert.equal(closed, 1);
  await client.dispose();
  await provider.dispose();
  await handles.dispose();
  runtime.dispose();
  assert.equal(closed, 1);
}

for (const lateCleanup of [false, true]) {
  test(`subscription setup can ${lateCleanup ? "await scope disposal and return async cleanup" : "return scope disposal"}`, {timeout: 2000}, async () => {
    const events: string[] = [];
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
      subscriptions: new Map([["watch", (_, context) => {
        context.scope.defer(() => { events.push("disposed"); });
        const closing = context.scope.dispose();
        if (!lateCleanup) return closing;
        return (async () => {
          await closing;
          return async () => { events.push("cleanup"); await gate; events.push("finished"); };
        })();
      }]])});
    const client = new LeanApplicationClient(async source => {
      const {kind, session, scope} = JSON.parse(source);
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      const initial = JSON.parse(frame(session, scope, 1, {subscription: true}));
      initial.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
      return JSON.stringify(initial);
    }, provider);
    await client.initialize(null);
    await new Promise<void>(resolve => setImmediate(resolve));
    const local = client.dispose().then(() => events.push("client"));
    const root = provider.dispose().then(() => events.push("provider"));
    await new Promise<void>(resolve => setImmediate(resolve));
    if (lateCleanup) assert.deepEqual(events, ["disposed", "cleanup"]);
    else assert.deepEqual(events.slice(1).sort(), ["client", "provider"]);
    finish();
    await Promise.all([local, root]);
    assert.deepEqual(events.slice(0, -2), lateCleanup ? ["disposed", "cleanup", "finished"] : ["disposed"]);
    assert.deepEqual(events.slice(-2).sort(), ["client", "provider"]);
  });
}

for (const rejectCompletion of [false, true]) {
  test(rejectCompletion ? "a rejected Fetch completion aborts its uncommitted transaction"
    : "a Fetch open queued during dispatch releases retired bindings before completing", async () => {
    const handles = new OpaqueHandleTable();
    let finishOpen!: () => void, finishDispatch!: () => void;
    const opening = new Promise<void>(resolve => { finishOpen = resolve; });
    const dispatching = new Promise<void>(resolve => { finishDispatch = resolve; });
    let closed = 0;
    const provider = new BrowserEffectProvider({fetch: {
      async request() { throw new Error("unexpected buffered request"); },
      async open() {
        await opening;
        return {
          async write() {}, async read() { return null; },
          async finish() { throw new Error("unexpected finish"); },
          async dispose() { closed++; },
        };
      },
    }}, {allowedCapabilities: ["fetch"], handles});
    const commands: string[] = [], errors: unknown[] = [];
    const retained = new Set<string>();
    const maxRetainedBindings = 2;
    let revision = 0;
    const client = new LeanApplicationClient(async source => {
      const {kind, session, scope, bindingIds, completion} = JSON.parse(source);
      commands.push(kind);
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      if (kind === "release") {
        for (const id of bindingIds) assert.ok(retained.delete(id));
        return JSON.stringify({version: 2, kind: "released", session});
      }
      if (kind === "dispatch") await dispatching;
      if (kind === "complete") {
        assert.equal(completion.kind, "success");
        assert.ok(handles.has(completion.value.value, "fetch"));
        if (rejectCompletion || retained.size >= maxRetainedBindings) {
          return JSON.stringify({version: 2, kind: "error", code: "application",
            message: rejectCompletion ? "transition rejected" : "too many retained bindings"});
        }
      }
      assert.ok(retained.size < maxRetainedBindings);
      retained.add(String(++revision));
      const next = JSON.parse(frame(session, scope, revision, {subscription: true}));
      if (kind === "initialize") next.effects = JSON.parse(fetchFrame(session, scope, "fetchOpen")).effects;
      return JSON.stringify(next);
    }, provider, {root: new FakeRoot(new FakeElement()) as unknown as ParentNode,
      maxQueuedCommands: 1, onError: error => errors.push(error)});
    await client.initialize(null);
    const dispatch = client.dispatch(null);
    finishOpen();
    await eventually(() => client.queuedCommands === 1);
    assert.equal(handles.size, 1);
    finishDispatch();
    await dispatch;
    await eventually(() => errors.length > 0 || (revision === 3 && retained.size === 1));
    assert.equal(client.activeEffects, 0);
    assert.equal(handles.size, rejectCompletion ? 0 : 1);
    assert.equal(closed, rejectCompletion ? 1 : 0);
    assert.deepEqual(commands, ["initialize", "dispatch", "release", "complete", ...(rejectCompletion ? [] : ["release"])]);
    assert.deepEqual([...retained], [rejectCompletion ? "2" : "3"]);
    assert.equal(errors.length, rejectCompletion ? 1 : 0);
    if (rejectCompletion) assert.match(String(errors[0]), /transition rejected/);
    assert.equal(client.disposed, false);
    await client.dispose();
    await provider.dispose();
    assert.equal(handles.size, 0);
    assert.equal(closed, 1);
    await handles.dispose();
  });
}

for (const compact of [false, true]) {
  test(`an oversized application error after ${compact ? "completeLimit" : "complete"} never retries or disposes the session`, async () => {
    const provider = new BrowserEffectProvider({timer: {async sleep() {}}}, {allowedCapabilities: ["timer"]});
    const commands: string[] = [], errors: unknown[] = [];
    const client = new LeanApplicationClient(async source => {
      const {kind, session, scope} = JSON.parse(source);
      commands.push(kind);
      if (kind === "initialize") return frame(session, scope, 1, {effect: true});
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      if (kind === "dispatch") return frame(session, scope, 2);
      if (compact && kind === "complete") return JSON.stringify({version: 2, kind: "error", code: "input-limit", message: ""});
      return JSON.stringify({version: 2, kind: "error", code: "frame-limit", message: ""});
    }, provider, {onError: error => errors.push(error)});
    await client.initialize(null);
    await eventually(() => errors.length > 0);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /frame-limit/);
    assert.deepEqual(commands, compact ? ["initialize", "complete", "completeLimit"] : ["initialize", "complete"]);
    assert.equal(client.activeEffects, 0);
    assert.equal((await client.dispatch(null)).revision, "2");
    await client.dispose();
    await provider.dispose();
  });
}

for (const limitAt of ["client", "host"]) {
  test(`a 1024-byte worker ${limitAt} limit settles a 2 KiB result with completeLimit and never retries a large reply`, async () => {
    const {port1, port2} = new MessageChannel();
    const worker = new WorkerClient(workerGlobalTransport(port1), {maxMessageBytes: limitAt === "client" ? 1024 : 4096});
    const commands: string[] = [], errors: unknown[] = [];
    let owner: OpaqueHandle;
    const host = new WorkerHost(workerGlobalTransport(port2), {
      invoke(body) {
        const {kind, session, scope, requestId} = JSON.parse(decodePacket(body).metadata);
        commands.push(kind);
        if (kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session, cancellations: []});
        if (kind === "initialize") {
          owner = scope;
          const initial = JSON.parse(frame(session, scope, 1, {effect: true}));
          initial.effects[0].operation = {kind: "extension", name: "large", payload: ""};
          return encodeJsonPacket(initial);
        }
        if (kind === "completeLimit") {
          assert.equal(requestId, "1");
          return encodeJsonPacket(JSON.parse(frame(session, scope, 2)));
        }
        if (kind === "dispatch") {
          const next = JSON.parse(frame(session, owner, 3, {effect: true}));
          next.effects[0].requestId = "2";
          return encodeJsonPacket(next);
        }
        assert.equal(kind, "complete");
        return new Uint8Array(2048);
      },
    }, {maxMessageBytes: limitAt === "host" ? 1024 : 4096});
    port1.start();
    port2.start();
    const provider = new BrowserEffectProvider({timer: {async sleep() {}}}, {
      allowedCapabilities: ["timer", "extension:large"], extensions: new Map([["large", () => "x".repeat(2048)]]),
    });
    const frames: string[] = [];
    const client = new LeanApplicationClient({invokeBytes: body => worker.call("invoke", body)}, provider,
      {onError: error => errors.push(error), onFrame: frame => frames.push(frame.revision)});
    try {
      await client.initialize(null);
      await eventually(() => errors.length > 0 || frames.length === 2);
      assert.deepEqual(errors, []);
      assert.deepEqual(frames, ["1", "2"]);
      assert.deepEqual(commands, ["initialize", "completeLimit"]);
      assert.equal(worker.closed, false);
      assert.equal(client.activeEffects, 0);
      await client.dispatch(null);
      await eventually(() => errors.length > 0 && client.disposed);
      assert.equal((errors[0] as {code: string}).code, "response-message-limit");
      assert.deepEqual(commands.filter(kind => kind !== "dispose"), ["initialize", "completeLimit", "dispatch", "complete"]);
    } finally {
      await client.dispose().catch(error => { if (error.code !== "closed") throw error; });
      await provider.dispose();
      worker.dispose();
      host.dispose();
      port1.close();
      port2.close();
    }
  });
}

test("a subscription failure queued during dispatch uses the live binding after retirement", async () => {
  let fail!: () => void, finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
    subscriptions: new Map([["watch", (_, context) => {
      fail = () => context.fail({code: "network", message: "disconnected"});
    }]])});
  const commands: string[] = [], errors: unknown[] = [];
  let revision = 0;
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, bindingIds, bindingId, generation} = JSON.parse(source);
    commands.push(kind);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "dispatch") await gate;
    if (kind === "release") {
      assert.deepEqual(bindingIds, [String(revision - 1)]);
      return JSON.stringify({version: 2, kind: "released", session});
    }
    if (kind === "subscriptionError") {
      assert.equal(bindingId, "2");
      assert.equal(generation, "2");
    }
    const next = JSON.parse(frame(session, scope, ++revision, {subscription: true}));
    next.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
    return JSON.stringify(next);
  }, provider, {onError: error => errors.push(error)});
  await client.initialize(null);
  const dispatch = client.dispatch(null);
  fail();
  finish();
  await dispatch;
  await eventually(() => commands.length === 5 || errors.length > 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(commands, ["initialize", "dispatch", "release", "subscriptionError", "release"]);
  await client.dispose();
  await provider.dispose();
});

for (const delayed of [false, true]) {
  test(`extension cleanup can ${delayed ? "asynchronously " : ""}return its own scope disposal`, {timeout: 2000}, async () => {
    const events: string[] = [];
    const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
      subscriptions: new Map([["watch", (_, context) => {
        context.scope.defer(async () => { await Promise.resolve(); events.push("disposed"); });
        const cleanup = () => {
          events.push("cleanup");
          return context.scope.dispose();
        };
        return delayed ? async () => { await Promise.resolve(); return cleanup(); } : cleanup;
      }]])});
    const client = new LeanApplicationClient(async source => {
      const {kind, session, scope} = JSON.parse(source);
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      const initial = JSON.parse(frame(session, scope, 1, {subscription: true}));
      initial.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
      return JSON.stringify(initial);
    }, provider);
    await client.initialize(null);
    await new Promise<void>(resolve => setImmediate(resolve));
    const local = client.dispose().then(() => events.push("client"));
    const root = provider.dispose().then(() => events.push("provider"));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events.slice(0, 2), ["disposed", "cleanup"]);
    assert.deepEqual(events.slice(2).sort(), ["client", "provider"]);
    await Promise.all([local, root]);
  });
}

test("a queued failure cannot cross removal and recreation of an identical subscription", () => checkRecreation(false));
test("a throwing removeEventListener still retires subsequent extension lifetimes and releases all bindings",
  () => checkRecreation(true));

async function checkRecreation(throwOnRemoval: boolean) {
  const contexts: import("./subscriptions.mjs").HostSubscriptionContext[] = [];
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
    subscriptions: new Map([["watch", (_, context) => { contexts.push(context); }]])});
  const element = new FakeElement();
  const cleanupError = new Error("removal failed");
  const removeListener = element.removeEventListener.bind(element);
  element.removeEventListener = () => { element.removeEventListener = removeListener; throw cleanupError; };
  let finish!: () => void, revision = 0;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const failures: string[] = [], errors: unknown[] = [], released: string[] = [];
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, payload, error, bindingIds} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "release") {
      released.push(...bindingIds);
      return JSON.stringify({version: 2, kind: "released", session});
    }
    assert.notEqual(kind, "event", "a detached listener must be inert even when removal failed");
    if (kind === "subscriptionError") failures.push(error.message);
    if (payload === "remove") await gate;
    const next = JSON.parse(frame(session, scope, ++revision, {subscription: payload !== "remove"}));
    if (throwOnRemoval && revision === 1) {
      next.subscriptions.unshift({...next.subscriptions[0], key: "dom", bindingId: "99"});
    }
    if (next.subscriptions.length) next.subscriptions.at(-1).source = {kind: "extension", name: "watch", payload: ""};
    return JSON.stringify(next);
  }, provider, {root: new FakeRoot(element) as unknown as ParentNode, onError: error => errors.push(error)});
  await client.initialize(null);
  const remove = client.dispatch("remove"), recreate = client.dispatch("recreate");
  contexts[0].fail({code: "network", message: "original"});
  finish();
  const results = await Promise.allSettled([remove, recreate]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(failures, []);
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual(released, throwOnRemoval ? ["99", "1"] : ["1"]);
  assert.equal(contexts.length, 2);
  assert.equal(contexts[0].signal.aborted, true);
  element.dispatchEvent(new Event("click"));
  contexts[1].fail({code: "network", message: "replacement"});
  await client.dispatch("flush");
  assert.deepEqual(errors, throwOnRemoval ? [cleanupError] : []);
  assert.deepEqual(failures, ["replacement"]);
  await client.dispose();
  await provider.dispose();
}

test("a worker reply limit after committed removal cancels recreation and the original subscription failure", async () => {
  const {port1, port2} = new MessageChannel();
  const worker = new WorkerClient(workerGlobalTransport(port1));
  const commands: string[] = [], frames: string[] = [], errors: unknown[] = [];
  let revision = 0;
  const host = new WorkerHost(workerGlobalTransport(port2), {
    invoke(body) {
      const {kind, session, scope, payload} = JSON.parse(decodePacket(body).metadata);
      commands.push(kind === "dispatch" ? payload : kind);
      if (kind === "dispose") return encodeJsonPacket({version: 2, kind: "disposed", session, cancellations: []});
      if (kind === "release") return encodeJsonPacket({version: 2, kind: "released", session});
      // The dispatcher commits revision 2 before WorkerHost checks the reply size.
      const next = JSON.parse(frame(session, scope, ++revision, {subscription: payload !== "remove"}));
      if (payload === "remove") next.view = "x".repeat(2048);
      else next.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
      return encodeJsonPacket(next);
    },
  }, {maxMessageBytes: 1024});
  port1.start();
  port2.start();
  const contexts: import("./subscriptions.mjs").HostSubscriptionContext[] = [];
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
    subscriptions: new Map([["watch", (_, context) => { contexts.push(context); }]])});
  const client = new LeanApplicationClient({invokeBytes: body => worker.call("invoke", body)}, provider,
    {onFrame: frame => frames.push(frame.revision), onError: error => errors.push(error)});
  try {
    await client.initialize(null);
    const removal = assert.rejects(client.dispatch("remove"), {name: "WorkerProtocolError", code: "response-message-limit"});
    const recreation = assert.rejects(client.dispatch("recreate"), {code: "disposed"});
    contexts[0].fail({code: "network", message: "original"});
    assert.equal(client.queuedCommands, 2);
    await Promise.all([removal, recreation]);
    await eventually(() => client.disposed);
    assert.equal(revision, 2);
    assert.deepEqual(commands, ["initialize", "remove", "dispose"]);
    assert.deepEqual(frames, ["1"]);
    assert.deepEqual(errors, []);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].signal.aborted, true);
    assert.equal(worker.closed, false);
  } finally {
    await client.dispose();
    await provider.dispose();
    worker.dispose();
    host.dispose();
    port1.close();
    port2.close();
  }
});

for (const revision of [1, 3]) {
  test(`a frame revision jump from 1 to ${revision} closes the session before the next command`, async () => {
    const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
    const commands: string[] = [], frames: string[] = [];
    const client = new LeanApplicationClient(async source => {
      const {kind, session, scope} = JSON.parse(source);
      commands.push(kind);
      if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
      return frame(session, scope, kind === "initialize" ? 1 : revision);
    }, provider, {onFrame: frame => frames.push(frame.revision)});
    await client.initialize(null);
    await Promise.all([
      assert.rejects(client.dispatch(null), {name: "ApplicationProtocolError", code: "malformed", message: /revision 2/}),
      assert.rejects(client.dispatch(null), {code: "disposed"}),
    ]);
    await eventually(() => client.disposed);
    assert.deepEqual(commands, ["initialize", "dispatch", "dispose"]);
    assert.deepEqual(frames, ["1"]);
    await provider.dispose();
  });
}

test("input rejections and Lean error replies leave the next frame deliverable", async () => {
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: []});
  let revision = 0;
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope, payload} = JSON.parse(source);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (payload === "input-limit" || payload === "request-message-limit") throw new WorkerProtocolError(payload, "too large");
    if (payload === "frame-limit") return JSON.stringify({version: 2, kind: "error", code: payload, message: ""});
    return frame(session, scope, ++revision);
  }, provider);
  await client.initialize(null);
  await assert.rejects(client.dispatch("input-limit"), {code: "input-limit"});
  await assert.rejects(client.dispatch("request-message-limit"), {code: "request-message-limit"});
  await assert.rejects(client.dispatch("frame-limit"), {code: "remote", message: /frame-limit/});
  assert.equal((await client.dispatch(null)).revision, "2");
  await client.dispose();
  await provider.dispose();
});

test("a lost subscription failure reply closes the session before another dispatch", async () => {
  let fail!: () => void;
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:watch"],
    subscriptions: new Map([["watch", (_, context) => { fail = () => context.fail({code: "network", message: "failed"}); }]])});
  const commands: string[] = [], errors: unknown[] = [];
  const lost = new WorkerProtocolError("frame-limit", "lost reply");
  const client = new LeanApplicationClient(async source => {
    const {kind, session, scope} = JSON.parse(source);
    commands.push(kind);
    if (kind === "dispose") return JSON.stringify({version: 2, kind: "disposed", session, cancellations: []});
    if (kind === "subscriptionError") throw lost;
    const initial = JSON.parse(frame(session, scope, 1, {subscription: true}));
    initial.subscriptions[0].source = {kind: "extension", name: "watch", payload: ""};
    return JSON.stringify(initial);
  }, provider, {onError: error => errors.push(error)});
  await client.initialize(null);
  fail();
  await assert.rejects(client.dispatch(null), {code: "disposed"});
  await eventually(() => client.disposed);
  assert.deepEqual(commands, ["initialize", "subscriptionError", "dispose"]);
  assert.deepEqual(errors, [lost]);
  await provider.dispose();
});
