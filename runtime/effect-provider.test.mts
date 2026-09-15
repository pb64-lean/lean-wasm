import assert from "node:assert/strict";
import test from "node:test";
import { createFetchCapability } from "./capabilities.mjs";
import type { BrowserCapabilities, TimerCapability } from "./capabilities.mjs";
import { createDomCapability } from "./dom.mjs";
import { BrowserEffectProvider, combineBrowserHostModules } from "./effect-provider.mjs";
import type { HostExtension } from "./effect-provider.mjs";
import { CapabilityError } from "./errors.mjs";
import { decodeBase64Url, decodeHostCompletion, encodeBase64Url } from "./host-protocol.mjs";
import type { HostFetchPolicyWire, HostOperationWire, HostRequestWire } from "./host-protocol.mjs";

function request(scope: HostRequestWire["scope"], requestId: string, operation: HostOperationWire): HostRequestWire {
  return { version: 1, requestId, scope, operation };
}

function fetchPolicy(changes: Partial<HostFetchPolicyWire> = {}): HostFetchPolicyWire {
  return { timeoutMs: "1000", cancellation: "abort", retry: "never", attempts: 1, ...changes };
}

test("named host extensions preserve codecs, enforce declarations, and own scoped resources", async () => {
  let cleaned = false;
  const echo: HostExtension = (payload, context) => {
    context.handles.retain(context.scope, "host-object", {}, () => { cleaned = true; });
    return payload;
  };
  const services = combineBrowserHostModules([{ extensions: new Map([["example.echo", echo]]) }]);
  const provider = new BrowserEffectProvider(services.capabilities, {
    allowedCapabilities: ["extension:example.echo"], extensions: services.extensions,
  });
  const scope = provider.openScope();
  const payload = '{"integer":1208925819614629174718521,"text":"λ🙂"}';
  const completion = await provider.handle(request(scope, "1", { kind: "extension", name: "example.echo", payload }));
  assert.deepEqual(completion, { version: 1, requestId: "1", kind: "success", value: { kind: "text", value: payload } });
  await provider.closeScope(scope);
  assert.equal(cleaned, true);
  await provider.dispose();
  const denied = new BrowserEffectProvider({}, { allowedCapabilities: [], extensions: services.extensions });
  const result = await denied.handle(request(denied.openScope(), "2", { kind: "extension", name: "example.echo", payload }));
  assert.equal(result.kind, "failure");
  if (result.kind === "failure") assert.equal(result.error.code, "unavailable");
  await denied.dispose();
  assert.throws(() => combineBrowserHostModules([
    { extensions: services.extensions }, { extensions: services.extensions },
  ]), /duplicate host extension/);
});

test("host extension cancellation reaches its abort signal", async () => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let aborted = false;
  const wait: HostExtension = (_payload, { signal }) => new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    started();
  });
  const provider = new BrowserEffectProvider({}, {
    allowedCapabilities: ["extension:example.wait"], extensions: new Map([["example.wait", wait]]),
  });
  const pending = provider.handle(request(provider.openScope(), "1", { kind: "extension", name: "example.wait", payload: "" }));
  await ready;
  provider.cancel("1");
  const result = await pending;
  assert.equal(aborted, true);
  assert.equal(result.kind, "failure");
  if (result.kind === "failure") assert.equal(result.error.code, "cancelled");
  await provider.dispose();
});

test("Lean can release a queried DOM handle without deleting the element", async () => {
  let removed = false;
  const element = { remove() { removed = true; } };
  const dom = createDomCapability({ querySelector: () => element } as unknown as Document);
  const provider = new BrowserEffectProvider({ dom }, { allowedCapabilities: ["dom"] });
  const scope = provider.openScope();
  for (let index = 0; index < 1000; index++) {
    const result = await provider.handle(request(scope, String(index * 2 + 1), { kind: "domQuery", selector: "#item" }));
    assert.equal(result.kind, "success");
    if (result.kind !== "success" || result.value.kind !== "handle") throw new Error("missing DOM handle");
    const released = await provider.handle(request(scope, String(index * 2 + 2), {
      kind: "domCall", target: result.value.value, operation: "release", payload: null,
    }));
    assert.equal(released.kind, "success");
    assert.equal(dom.handles.size, 0);
  }
  assert.equal(removed, false);
  await provider.dispose();
});

test("the effect provider executes a binary fetch and returns a typed completion", async () => {
  let receivedBody: Uint8Array | undefined;
  const capabilities: BrowserCapabilities = {
    fetch: {
      async request(input) {
        assert.equal(input.method, "POST");
        assert.deepEqual(input.headers, [["content-type", "application/octet-stream"]]);
        receivedBody = input.body;
        return {
          url: "https://cdn.example.test/final",
          status: 201,
          statusText: "Created",
          headers: [["x-result", "yes"]],
          body: Uint8Array.of(0, 1, 254, 255),
        };
      },
    },
  };
  const provider = new BrowserEffectProvider(capabilities, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "9007199254740993", {
    kind: "fetch",
    request: {
      url: "https://example.test/start",
      method: "POST",
      version: "HTTP/1.1",
      headers: [{ name: "content-type", value: "application/octet-stream" }],
      body: encodeBase64Url(Uint8Array.of(72, 105)),
    },
  }));
  assert.deepEqual(receivedBody, Uint8Array.of(72, 105));
  assert.equal(completion.kind, "success");
  if (completion.kind === "success") {
    assert.equal(completion.value.kind, "fetchResponse");
    if (completion.value.kind === "fetchResponse") {
      assert.equal(completion.value.value.status, 201);
      assert.deepEqual(decodeBase64Url(completion.value.value.body), Uint8Array.of(0, 1, 254, 255));
    }
  }
  const json = await provider.handleJson(JSON.stringify(request(scope, "2", { kind: "fetch", request: {
    url: "https://example.test/again", method: "POST", version: "HTTP/1.1", headers: [], body: "",
  } })));
  assert.equal(decodeHostCompletion(json).requestId, "2");
  await provider.dispose();
});

test("the effect provider sends GET without a body and rejects a nonempty GET body", async () => {
  let receivedBody: Uint8Array | undefined = Uint8Array.of(9);
  const provider = new BrowserEffectProvider({
    fetch: { async request(input) {
      receivedBody = input.body;
      return { url: input.url, status: 200, statusText: "OK", headers: [], body: new Uint8Array() };
    } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const get = await provider.handle(request(scope, "3", { kind: "fetch", request: {
    url: "https://example.test/get", method: "GET", version: "HTTP/1.1", headers: [], body: "",
  } }));
  assert.equal(get.kind, "success");
  assert.equal(receivedBody, undefined);
  const invalid = await provider.handle(request(scope, "4", { kind: "fetch", request: {
    url: "https://example.test/get", method: "GET", version: "HTTP/1.1", headers: [], body: "AQ",
  } }));
  assert.equal(invalid.kind, "failure");
  if (invalid.kind === "failure") assert.equal(invalid.error.code, "malformed");
  await provider.dispose();
});

test("Fetch policy retries transport failures, preserves keys, and never retries responses", async () => {
  let attempts = 0;
  const keys: string[] = [];
  const provider = new BrowserEffectProvider({
    fetch: { async request(input) {
      attempts += 1;
      keys.push(input.headers?.find(([name]) => name.toLowerCase() === "idempotency-key")?.[1] ?? "");
      if (attempts === 1) throw new CapabilityError("fetch", "network", "connection lost");
      return { url: input.url, status: 503, statusText: "Unavailable", headers: [], body: new Uint8Array() };
    } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "30", { kind: "fetch", request: {
    url: "https://example.test/update", method: "POST", version: "HTTP/1.1",
    headers: [{ name: "Idempotency-Key", value: "order-42" }], body: "",
    policy: fetchPolicy({ retry: "keyed", attempts: 3 }),
  } }));
  assert.equal(completion.kind, "success");
  assert.equal(attempts, 2);
  assert.deepEqual(keys, ["order-42", "order-42"]);
  if (completion.kind === "success" && completion.value.kind === "fetchResponse") {
    assert.equal(completion.value.value.status, 503);
  }
  await provider.dispose();
});

test("Fetch policy reports bounded network exhaustion", async () => {
  let attempts = 0;
  const provider = new BrowserEffectProvider({
    fetch: { async request() { attempts += 1; throw new CapabilityError("fetch", "network", "offline"); } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "31", { kind: "fetch", request: {
    url: "https://example.test/read", method: "GET", version: "HTTP/1.1", headers: [], body: "",
    policy: fetchPolicy({ retry: "read", attempts: 3 }),
  } }));
  assert.equal(attempts, 3);
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "network");
  await provider.dispose();
});

test("Fetch policy retries a response body transport failure", async () => {
  let attempts = 0;
  const fetchImpl = async (): Promise<Response> => {
    attempts += 1;
    if (attempts === 1) {
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) { controller.error(new Error("connection reset while reading")); },
      }));
    }
    return new Response(new Uint8Array([7, 8, 9]), { status: 200 });
  };
  const provider = new BrowserEffectProvider({
    fetch: createFetchCapability(fetchImpl as typeof globalThis.fetch),
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "34", { kind: "fetch", request: {
    url: "https://example.test/stream", method: "GET", version: "HTTP/1.1", headers: [], body: "",
    policy: fetchPolicy({ retry: "read", attempts: 2 }),
  } }));
  assert.equal(attempts, 2);
  assert.equal(completion.kind, "success");
  if (completion.kind === "success" && completion.value.kind === "fetchResponse") {
    assert.deepEqual(decodeBase64Url(completion.value.value.body), new Uint8Array([7, 8, 9]));
  }
  await provider.dispose();
});

test("Fetch policy does not retry an untyped or non-transport capability failure", async () => {
  for (const failure of [
    new Error("provider bug"),
    new CapabilityError("fetch", "failed", "invalid response representation"),
  ]) {
    let attempts = 0;
    const provider = new BrowserEffectProvider({
      fetch: { async request() { attempts += 1; throw failure; } },
    }, { allowedCapabilities: ["fetch"] });
    const scope = provider.openScope();
    const completion = await provider.handle(request(scope, "36", { kind: "fetch", request: {
      url: "https://example.test/failure", method: "GET", version: "HTTP/1.1", headers: [], body: "",
      policy: fetchPolicy({ retry: "read", attempts: 3 }),
    } }));
    assert.equal(attempts, 1);
    assert.equal(completion.kind, "failure");
    if (completion.kind === "failure") assert.equal(completion.error.code, "hostException");
    await provider.dispose();
  }
});

test("Fetch without a policy retains one attempt, no provider timer, and legacy failure mapping", async () => {
  let attempts = 0;
  let timers = 0;
  const provider = new BrowserEffectProvider({
    fetch: { async request() {
      attempts += 1;
      throw new CapabilityError("fetch", "network", "offline");
    } },
  }, {
    allowedCapabilities: ["fetch"],
    setTimeout() { timers += 1; return 1 as unknown as ReturnType<typeof setTimeout>; },
    clearTimeout() {},
  });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "37", { kind: "fetch", request: {
    url: "https://example.test/legacy", method: "GET", version: "HTTP/1.1", headers: [], body: "",
  } }));
  assert.equal(attempts, 1);
  assert.equal(timers, 0);
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "hostException");
  await provider.dispose();
});

test("Fetch policy enforces one total deadline even for a non-cooperative capability", async () => {
  const provider = new BrowserEffectProvider({
    fetch: { async request() { return new Promise(() => undefined); } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "32", { kind: "fetch", request: {
    url: "https://example.test/stalled", method: "GET", version: "HTTP/1.1", headers: [], body: "",
    policy: fetchPolicy({ timeoutMs: "10", retry: "read", attempts: 3 }),
  } }));
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "timeout");
  await provider.dispose();
});

test("Fetch retries share one total deadline", async () => {
  let expire!: () => void;
  let timerCount = 0;
  let attempts = 0;
  let secondStarted!: () => void;
  const activeSecond = new Promise<void>(resolve => { secondStarted = resolve; });
  const provider = new BrowserEffectProvider({
    fetch: { async request() {
      attempts += 1;
      if (attempts === 1) throw new CapabilityError("fetch", "network", "offline once");
      secondStarted();
      return new Promise(() => undefined);
    } },
  }, {
    allowedCapabilities: ["fetch"],
    setTimeout(callback) { timerCount += 1; expire = callback; return 1 as unknown as ReturnType<typeof setTimeout>; },
    clearTimeout() {},
  });
  const scope = provider.openScope();
  const pending = provider.handle(request(scope, "35", { kind: "fetch", request: {
    url: "https://example.test/deadline", method: "GET", version: "HTTP/1.1", headers: [], body: "",
    policy: fetchPolicy({ retry: "read", attempts: 3 }),
  } }));
  await activeSecond;
  assert.equal(timerCount, 1);
  expire();
  const completion = await pending;
  assert.equal(attempts, 2);
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "timeout");
  await provider.dispose();
});

test("Fetch cancellation stops the active attempt without retrying", async () => {
  let started!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  let attempts = 0;
  const provider = new BrowserEffectProvider({
    fetch: { request(_input, context = {}) {
      attempts += 1;
      started();
      return new Promise((_resolve, reject) => {
        context.signal?.addEventListener("abort", () => reject(context.signal?.reason), { once: true });
      });
    } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const pending = provider.handle(request(scope, "33", { kind: "fetch", request: {
    url: "https://example.test/cancel", method: "GET", version: "HTTP/1.1", headers: [], body: "",
    policy: fetchPolicy({ retry: "read", attempts: 3 }),
  } }));
  await active;
  assert.equal(provider.cancel("33"), true);
  const completion = await pending;
  assert.equal(attempts, 1);
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "cancelled");
  await provider.dispose();
});

test("sleep supports request-id cancellation and scope disposal", async () => {
  const starts: Array<() => void> = [];
  const started = (): Promise<void> => new Promise(resolve => starts.push(resolve));
  let nextStarted = started();
  const timer: TimerCapability = {
    sleep(_milliseconds, context = {}) {
      starts.shift()?.();
      return new Promise<void>((resolve, reject) => {
        const signal = context.signal;
        if (signal?.aborted) { reject(signal.reason); return; }
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        void resolve;
      });
    },
  };
  const provider = new BrowserEffectProvider({ timer }, { allowedCapabilities: ["timer"] });
  const scope = provider.openScope();
  const pending = provider.handle(request(scope, "41", { kind: "sleep", milliseconds: "5000" }));
  await nextStarted;
  assert.equal(provider.pending, 1);
  assert.equal(provider.cancel("41"), true);
  const cancelled = await pending;
  assert.equal(cancelled.kind, "failure");
  if (cancelled.kind === "failure") assert.equal(cancelled.error.code, "cancelled");
  assert.equal(provider.cancel("41"), false);

  nextStarted = started();
  const disposedPending = provider.handle(request(scope, "42", { kind: "sleep", milliseconds: "5000" }));
  await nextStarted;
  await provider.closeScope(scope);
  const disposed = await disposedPending;
  assert.equal(disposed.kind, "failure");
  if (disposed.kind === "failure") assert.equal(disposed.error.code, "disposed");
  await provider.dispose();
});

test("scope handles are invalidated even when a retained resource cleanup fails", async () => {
  const provider = new BrowserEffectProvider({}, { allowedCapabilities: ["worker"] });
  const scope = provider.openScope();
  provider.retainWorker(scope, { async call() { return new Uint8Array(); } }, async () => {
    throw new Error("worker cleanup failed");
  });
  await assert.rejects(() => provider.closeScope(scope), /cleanup failed/);
  await assert.rejects(() => provider.closeScope(scope), /stale or was never allocated/);
  await provider.dispose();
});

test("storage removal and virtual-file mutations return unit and preserve bytes", async () => {
  const actions: string[] = [];
  let written: Uint8Array | undefined;
  const provider = new BrowserEffectProvider({
    storage: {
      async get() { return null; },
      async set() {},
      async remove(area, key) { actions.push(`storage:${area}:${key}`); },
    },
    virtualFileSystem: {
      async readFile() { return new Uint8Array(); },
      async writeFile(path, contents) {
        actions.push(`write:${path}`);
        written = Uint8Array.from(contents);
      },
      async removeFile(path) { actions.push(`remove:${path}`); },
    },
  }, { allowedCapabilities: ["storage", "virtual-filesystem"] });
  const scope = provider.openScope();

  const removedStorage = await provider.handle(request(scope, "11", {
    kind: "storageRemove", area: "session", key: "draft",
  }));
  const wroteFile = await provider.handle(request(scope, "12", {
    kind: "writeFile", path: "/draft.bin", contents: encodeBase64Url(Uint8Array.of(0, 1, 254, 255)),
  }));
  const removedFile = await provider.handle(request(scope, "13", {
    kind: "removeFile", path: "/draft.bin",
  }));

  for (const completion of [removedStorage, wroteFile, removedFile]) {
    assert.equal(completion.kind, "success");
    if (completion.kind === "success") assert.equal(completion.value.kind, "unit");
  }
  assert.deepEqual(actions, ["storage:session:draft", "write:/draft.bin", "remove:/draft.bin"]);
  assert.deepEqual(written, Uint8Array.of(0, 1, 254, 255));
  await provider.dispose();
});

test("DOM calls resolve retained handles and invalidate removed nodes", async () => {
  class FakeElement {
    textContent: string | null = null;
    readonly attributes = new Map<string, string>();
    readonly children: FakeElement[] = [];
    removed = false;
    setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
    appendChild(child: FakeElement): FakeElement { this.children.push(child); return child; }
    remove(): void { this.removed = true; }
    addEventListener(): void {}
    removeEventListener(): void {}
  }
  const queriedElement = new FakeElement();
  const createdElements: FakeElement[] = [];
  const dom = createDomCapability({
    querySelector(selector: string): FakeElement | null {
      return selector === "#application" ? queriedElement : null;
    },
    createElement(): FakeElement {
      const element = new FakeElement();
      createdElements.push(element);
      return element;
    },
  } as unknown as Document);
  const provider = new BrowserEffectProvider({ dom }, { allowedCapabilities: ["dom"] });
  const scope = provider.openScope();

  const queried = await provider.handle(request(scope, "20", {
    kind: "domQuery", selector: "#application",
  }));
  assert.equal(queried.kind, "success");
  if (queried.kind !== "success" || queried.value.kind !== "handle") {
    throw new Error("DOM query did not return a handle");
  }
  await provider.handle(request(scope, "21", {
    kind: "domCall", target: queried.value.value, operation: "setText", payload: { value: "Ready" },
  }));
  assert.equal(queriedElement.textContent, "Ready");

  const missing = await provider.handle(request(scope, "22", {
    kind: "domQuery", selector: "#missing",
  }));
  assert.equal(missing.kind, "success");
  if (missing.kind === "success") assert.equal(missing.value.kind, "unit");

  const created = await provider.handle(request(scope, "23", {
    kind: "domCreate", tagName: "output",
  }));
  assert.equal(created.kind, "success");
  if (created.kind !== "success" || created.value.kind !== "handle") {
    throw new Error("DOM creation did not return a handle");
  }
  await provider.handle(request(scope, "24", {
    kind: "domCall", target: created.value.value, operation: "setAttribute", payload: { name: "role", value: "status" },
  }));
  assert.equal(createdElements[0]?.attributes.get("role"), "status");

  const parentElement = new FakeElement();
  const childElement = new FakeElement();
  const parent = provider.retainDomNode(scope, parentElement as unknown as Element);
  const child = provider.retainDomNode(scope, childElement as unknown as Element);

  const setText = await provider.handle(request(scope, "1", {
    kind: "domCall", target: child, operation: "setText", payload: { value: "Run" },
  }));
  assert.equal(setText.kind, "success");
  assert.equal(childElement.textContent, "Run");
  await provider.handle(request(scope, "2", {
    kind: "domCall", target: child, operation: "setAttribute", payload: { name: "role", value: "button" },
  }));
  await provider.handle(request(scope, "3", {
    kind: "domCall", target: parent, operation: "appendChild", payload: { child },
  }));
  assert.equal(childElement.attributes.get("role"), "button");
  assert.equal(parentElement.children[0], childElement);

  await provider.handle(request(scope, "4", { kind: "domCall", target: child, operation: "remove", payload: null }));
  const stale = await provider.handle(request(scope, "5", {
    kind: "domCall", target: child, operation: "setText", payload: { value: "again" },
  }));
  assert.equal(stale.kind, "failure");
  if (stale.kind === "failure") assert.equal(stale.error.code, "invalidHandle");
  await provider.dispose();
  assert.equal(createdElements[0]?.removed, true);
  assert.equal(queriedElement.removed, false);
});

test("providers borrow a shared capability handle table without disposing it", async () => {
  class FakeElement {
    textContent: string | null = null;
    setAttribute(): void {}
    appendChild(): FakeElement { return this; }
    remove(): void {}
    addEventListener(): void {}
    removeEventListener(): void {}
  }
  const element = new FakeElement();
  const dom = createDomCapability({
    querySelector(): FakeElement { return element; },
    createElement(): FakeElement { return new FakeElement(); },
  } as unknown as Document);
  const capabilities = { dom };
  const first = new BrowserEffectProvider(capabilities, { allowedCapabilities: ["dom"] });
  const second = new BrowserEffectProvider(capabilities, { allowedCapabilities: ["dom"] });
  const firstScope = first.openScope();
  const secondScope = second.openScope();
  const firstNode = first.retainDomNode(firstScope, element as unknown as Element);
  const secondNode = second.retainDomNode(secondScope, element as unknown as Element);

  await first.dispose();
  assert.equal(dom.handles.disposed, false);
  assert.equal(dom.handles.has(firstNode), false);
  assert.equal(dom.handles.has(secondNode, "dom-node"), true);

  const completion = await second.handle(request(secondScope, "31", {
    kind: "domCall", target: secondNode, operation: "setText", payload: { value: "still live" },
  }));
  assert.equal(completion.kind, "success");
  assert.equal(element.textContent, "still live");
  await second.dispose();
  assert.equal(dom.handles.disposed, false);
  assert.equal(dom.handles.size, 0);
  await dom.handles.dispose();
});

test("the effect-protocol allowlist rejects unavailable operations and malformed input is typed", async () => {
  let called = false;
  const provider = new BrowserEffectProvider({
    fetch: { async request() { called = true; throw new Error("must not run"); } },
  }, { allowedCapabilities: [] });
  const scope = provider.openScope();
  const denied = await provider.handle(request(scope, "7", { kind: "fetch", request: {
    url: "https://example.test", method: "GET", version: "HTTP/1.1", headers: [], body: "",
  } }));
  assert.equal(denied.kind, "failure");
  if (denied.kind === "failure") assert.equal(denied.error.code, "unavailable");
  assert.equal(called, false);

  const malformed = await provider.handle({ version: 1, requestId: "8", scope, operation: { kind: "sleep", milliseconds: 5 } });
  assert.equal(malformed.kind, "failure");
  assert.equal(malformed.requestId, "8");
  if (malformed.kind === "failure") assert.equal(malformed.error.code, "malformed");
  await provider.dispose();
});
