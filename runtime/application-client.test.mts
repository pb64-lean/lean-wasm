import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserCapabilities, TimerCapability } from "./capabilities.mjs";
import {
  APPLICATION_DOCUMENT_SELECTOR,
  APPLICATION_WINDOW_SELECTOR,
  ApplicationQueueError,
  LeanApplicationClient,
} from "./application-client.mjs";
import { BrowserEffectProvider } from "./effect-provider.mjs";

class FakeElement extends EventTarget { value = "5"; }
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
    version: 1, kind: "frame", session, revision: String(revision), generation: String(revision),
    view: { revision },
    effects: options.effect
      ? [{ version: 1, requestId: "1", scope, operation: { kind: "sleep", milliseconds: "1000" } }]
      : [],
    cancellations: options.cancel ? ["1"] : [],
    subscriptions: options.subscription ? [{
      bindingId: String(revision), generation: String(revision), key: "increment",
      selector: "#increment", eventType: "click",
      options: { capture: false, passive: false, once: false, preventDefault: true, stopPropagation: false },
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
    if (command.kind === "dispose") {
      return JSON.stringify({ version: 1, kind: "disposed", session: "scheduler-test", cancellations: [] });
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
  await eventually(() => commands.filter(kind => kind === "event").length === 1 && client.activeEffects === 0);
  assert.equal(client.activeEffects, 0);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(commands, ["initialize", "event"]);
  assert.deepEqual(errors, []);
  await client.dispose();
  await provider.dispose();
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
    version: 1,
    kind: "frame",
    session,
    revision: String(++revision),
    generation: String(revision),
    view: null,
    effects: [],
    cancellations: [],
    subscriptions: [APPLICATION_DOCUMENT_SELECTOR, APPLICATION_WINDOW_SELECTOR].map((selector, index) => ({
      bindingId: String(revision * 2 + index),
      generation: String(revision),
      key: selector,
      selector,
      eventType: selector === APPLICATION_DOCUMENT_SELECTOR ? "visibilitychange" : "resize",
      options: { capture: false, passive: true, once: false, preventDefault: false, stopPropagation: false },
    })),
    outputs: [],
  });
  let scope: unknown;
  const client = new LeanApplicationClient(async source => {
    const command = JSON.parse(source) as Record<string, unknown>;
    if (command.kind === "initialize") scope = command.scope;
    if (command.kind === "event") events.push(command.payload as Record<string, unknown>);
    if (command.kind === "dispose") {
      return JSON.stringify({ version: 1, kind: "disposed", session: "global-events", cancellations: [] });
    }
    return applicationFrame("global-events", scope);
  }, provider, { root, session: "global-events" });

  await client.initialize(null);
  document.dispatchEvent(new Event("visibilitychange"));
  await eventually(() => events.length === 1);
  window.dispatchEvent(new Event("resize"));
  await eventually(() => events.length === 2);
  assert.deepEqual(events.map(event => event.type), ["visibilitychange", "resize"]);
  assert.ok(events.every(event => !("target" in event)));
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
        return JSON.stringify({ version: 1, kind: "disposed", session: "queue-test", cancellations: [] });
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
      return JSON.stringify({ version: 1, kind: "disposed", session: "completion-test", cancellations: [] });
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
