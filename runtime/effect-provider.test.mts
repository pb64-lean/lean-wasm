import assert from "node:assert/strict";
import test from "node:test";
import { createFetchCapability } from "./capabilities.mjs";
import type { BrowserCapabilities, TimerCapability } from "./capabilities.mjs";
import { createDomCapability } from "./dom.mjs";
import { BrowserEffectProvider, combineBrowserHostModules } from "./effect-provider.mjs";
import type { HostExtension } from "./effect-provider.mjs";
import { CapabilityError } from "./errors.mjs";
import { decodeHostCompletion } from "./host-protocol.mjs";
import type { HostFetchPolicyWire, HostFetchRequestWire, HostOperationWire, HostRequestWire } from "./host-protocol.mjs";
import {decodeJsonPacket, encodeJsonPacket} from "./packet.mjs";

function request(scope: HostRequestWire["scope"], requestId: string, operation: HostOperationWire): HostRequestWire {
  return { version: 2, requestId, scope, operation };
}

function fetchPolicy(changes: Partial<HostFetchPolicyWire> = {}): HostFetchPolicyWire {
  return { timeoutMs: "1000", cancellation: "abort", retry: "never", attempts: 1, ...changes };
}

function fetchRequest(changes: Partial<HostFetchRequestWire> = {}): HostFetchRequestWire {
  return {
    url: "https://example.test/",
    method: "GET",
    version: "HTTP/1.1",
    headers: [],
    body: { kind: "buffered", bytes: new Uint8Array() },
    authentication: { kind: "anonymous" },
    credentials: "omit",
    redirect: "error",
    originPolicy: { kind: "any" },
    limits: { requestBytes: "8388608", responseBytes: "8388608", headerBytes: "65536" },
    ...changes,
  };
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
  assert.deepEqual(completion, { version: 2, requestId: "1", kind: "success", value: { kind: "text", value: payload } });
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
  const scope = provider.openScope();
  const pending = provider.handle(request(scope, "1", { kind: "extension", name: "example.wait", payload: "" }));
  await ready;
  provider.cancel(scope, "1");
  const result = await pending;
  assert.equal(aborted, true);
  assert.equal(result.kind, "failure");
  if (result.kind === "failure") assert.equal(result.error.code, "cancelled");
  await provider.dispose();
});

test("binary host extensions retain codecs, overload text, and enforce byte limits", async () => {
  let cleaned = false;
  const binary: HostExtension = {
    text: value => value,
    bytes: (payload, context) => {
      context.scope.defer(() => {cleaned = true;});
      const value = decodeJsonPacket(payload) as {bytes: Uint8Array; ordinary: unknown};
      return encodeJsonPacket({bytes: value.bytes.slice().reverse(), ordinary: value.ordinary});
    },
  };
  const combined = combineBrowserHostModules([{extensions: new Map([["example.binary", binary]])}]);
  const provider = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:example.binary"], extensions: combined.extensions});
  const scope = provider.openScope();
  const input = {bytes: new Uint8Array([0, 255, 128, 192]), ordinary: {$object: {$binary: 3}}};
  const payload = encodeJsonPacket(input);
  const completion = await provider.handle(request(scope, "1", {kind: "extension", name: "example.binary", payloadType: "bytes", payload}));
  assert.equal(completion.kind, "success");
  assert.equal(completion.value.kind, "bytes");
  assert.deepEqual(decodeJsonPacket(completion.value.value), {bytes: input.bytes.slice().reverse(), ordinary: input.ordinary});
  assert.deepEqual(decodeJsonPacket(payload), input);
  const text = await provider.handle(request(scope, "2", {kind: "extension", name: "example.binary", payload: "legacy λ"}));
  assert.deepEqual(text, {version: 2, requestId: "2", kind: "success", value: {kind: "text", value: "legacy λ"}});
  await provider.closeScope(scope);
  assert.equal(cleaned, true);
  await provider.dispose();

  const limited = new BrowserEffectProvider({}, {allowedCapabilities: ["extension:example.binary"], maxBinaryBytes: 4,
    extensions: new Map([["example.binary", {bytes: () => new Uint8Array(5)}]])});
  const tooLarge = await limited.handle(request(limited.openScope(), "1", {kind: "extension", name: "example.binary", payloadType: "bytes", payload: new Uint8Array()}));
  assert.equal(tooLarge.kind, "failure");
  if (tooLarge.kind === "failure") assert.equal(tooLarge.error.code, "limit");
  await limited.dispose();
});

test("binary host extensions reject undeclared capabilities and unsupported payload kinds", async () => {
  for (const [allowed, extension] of [[false, {bytes: (value: Uint8Array) => value}], [true, (value: string) => value]] as const) {
    const provider = new BrowserEffectProvider({}, {allowedCapabilities: allowed ? ["extension:example.echo"] : [],
      extensions: new Map([["example.echo", extension]])});
    const result = await provider.handle(request(provider.openScope(), "1", {kind: "extension", name: "example.echo", payloadType: "bytes", payload: new Uint8Array([255])}));
    assert.equal(result.kind, "failure");
    if (result.kind === "failure") assert.equal(result.error.code, "unavailable");
    await provider.dispose();
  }
});

test("uncooperative extensions settle when their request or owner is cancelled", { timeout: 1000 }, async () => {
  for (const action of ["cancel", "scope", "provider"] as const) {
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let finish!: (value: string) => void;
    let observedSignal: AbortSignal | undefined;
    const wait: HostExtension = (_payload, { signal }) => {
      observedSignal = signal;
      started();
      return new Promise<string>(resolve => { finish = resolve; });
    };
    const provider = new BrowserEffectProvider({}, {
      allowedCapabilities: ["extension:example.wait"], extensions: new Map([["example.wait", wait]]),
    });
    const scope = provider.openScope();
    const pending = provider.handle(request(scope, "1", { kind: "extension", name: "example.wait", payload: "" }));
    await ready;
    assert.equal(provider.pending, 1);
    if (action === "cancel") assert.equal(provider.cancel(scope, "1"), true);
    else if (action === "scope") await provider.closeScope(scope);
    else await provider.dispose();
    const completion = await pending;
    assert.equal(observedSignal?.aborted, true);
    assert.equal(completion.kind, "failure");
    if (completion.kind === "failure") assert.equal(completion.error.code, action === "cancel" ? "cancelled" : "disposed");
    assert.equal(provider.pending, 0);
    finish("late value");
    assert.equal(await pending, completion);
    await provider.dispose();
  }
});

test("request IDs, cancellation, and recycled handles remain isolated across host scopes", async () => {
  const calls = new Map<string, {signal: AbortSignal; finish: (value: string) => void}>();
  const provider = new BrowserEffectProvider({}, {
    allowedCapabilities: ["extension:example.wait"],
    extensions: new Map([["example.wait", (payload, {signal}) => new Promise<string>(resolve => {
      calls.set(payload, {signal: signal!, finish: resolve});
    })]]),
  });
  const firstScope = provider.openScope();
  const secondScope = provider.openScope();
  const childScope = provider.openScope(firstScope);
  const start = (scope: HostRequestWire["scope"], payload: string) => provider.handle(request(scope, "1", {
    kind: "extension", name: "example.wait", payload,
  }));
  const first = start(firstScope, "first");
  const second = start(secondScope, "second");
  const child = start(childScope, "child");
  assert.equal(provider.pending, 3);
  const duplicate = await start(firstScope, "duplicate");
  assert.equal(duplicate.kind, "failure");
  if (duplicate.kind === "failure") assert.equal(duplicate.error.code, "malformed");
  assert.equal(calls.has("duplicate"), false);

  assert.equal(provider.cancel(childScope, "1"), true);
  const cancelled = await child;
  assert.equal(cancelled.kind, "failure");
  if (cancelled.kind === "failure") assert.equal(cancelled.error.code, "cancelled");
  assert.equal(calls.get("first")!.signal.aborted, false);
  assert.equal(calls.get("second")!.signal.aborted, false);
  assert.equal(provider.pending, 2);

  await provider.closeScope(firstScope);
  const disposed = await first;
  assert.equal(disposed.kind, "failure");
  if (disposed.kind === "failure") assert.equal(disposed.error.code, "disposed");
  assert.equal(calls.get("second")!.signal.aborted, false);
  const replacementScope = provider.openScope();
  assert.equal(replacementScope.slot, firstScope.slot);
  assert.notEqual(replacementScope.generation, firstScope.generation);
  const replacement = start(replacementScope, "replacement");
  assert.equal(provider.cancel(firstScope, "1"), false);
  assert.equal(calls.get("replacement")!.signal.aborted, false);

  calls.get("second")!.finish("second result");
  calls.get("replacement")!.finish("replacement result");
  assert.deepEqual(await second, {version: 2, requestId: "1", kind: "success", value: {kind: "text", value: "second result"}});
  assert.deepEqual(await replacement, {version: 2, requestId: "1", kind: "success", value: {kind: "text", value: "replacement result"}});
  assert.equal(provider.pending, 0);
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
        receivedBody = input.body instanceof Uint8Array ? input.body : undefined;
        return {
          url: "https://cdn.example.test/final",
          status: 201,
          statusText: "Created",
          responseType: "basic",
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
    request: fetchRequest({
      url: "https://example.test/start",
      method: "POST",
      headers: [{ name: "content-type", value: "application/octet-stream" }],
      body: { kind: "buffered", bytes: Uint8Array.of(72, 105) },
    }),
  }));
  assert.deepEqual(receivedBody, Uint8Array.of(72, 105));
  assert.equal(completion.kind, "success");
  assert.equal(completion.value.kind, "fetchResponse");
  assert.equal(completion.value.value.status, 201);
  assert.deepEqual(completion.value.value.body, Uint8Array.of(0, 1, 254, 255));
  const json = await provider.handleJson(JSON.stringify(request(scope, "2", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/again", method: "POST",
  }) })));
  assert.equal(decodeHostCompletion(json).requestId, "2");
  await provider.dispose();
});

test("Fetch transactions expose backpressured chunks and release scope-owned handles", async () => {
  const writes: Uint8Array[] = [];
  let disposed = 0;
  let responseOffset = 0;
  const response = Uint8Array.of(5, 6, 7);
  const provider = new BrowserEffectProvider({
    fetch: {
      async request() { throw new Error("buffered path must not run"); },
      async open(input) {
        assert.equal(input.credentials, "include");
        assert.equal(input.redirect, "manual");
        assert.deepEqual(input.authentication, { kind: "required", permission: "orders.write" });
        return {
          async write(chunk) { writes.push(Uint8Array.from(chunk)); },
          async finish() {
            return { url: "", status: 0, statusText: "", responseType: "opaqueredirect", headers: [] };
          },
          async read(maximumBytes) {
            if (responseOffset === response.length) return null;
            const result = response.slice(responseOffset, responseOffset + maximumBytes);
            responseOffset += result.length;
            return result;
          },
          async dispose() { disposed += 1; },
        };
      },
    },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const opened = await provider.handle(request(scope, "50", { kind: "fetchOpen", request: fetchRequest({
    method: "POST",
    body: { kind: "stream", expectedBytes: "3" },
    authentication: { kind: "required", permission: "orders.write" },
    credentials: "include",
    redirect: "manual",
    originPolicy: { kind: "allowed", origins: ["https://example.test"] },
  }) }));
  assert.equal(opened.kind, "success");
  assert.equal(opened.value.kind, "handle");
  const transaction = opened.value.value;

  assert.equal((await provider.handle(request(scope, "51", {
    kind: "fetchWrite", transaction, chunk: Uint8Array.of(1, 2, 3),
  }))).kind, "success");
  assert.deepEqual(writes, [Uint8Array.of(1, 2, 3)]);
  const finished = await provider.handle(request(scope, "52", { kind: "fetchFinish", transaction }));
  assert.deepEqual(finished, {
    version: 2,
    requestId: "52",
    kind: "success",
    value: { kind: "fetchResponseHead", value: {
      url: "", status: 0, statusText: "", responseType: "opaqueredirect", headers: [],
    } },
  });
  const first = await provider.handle(request(scope, "53", { kind: "fetchRead", transaction, maximumBytes: "2" }));
  assert.equal(first.kind, "success");
  assert.equal(first.value.kind, "bytes");
  assert.deepEqual(first.value.value, Uint8Array.of(5, 6));
  const second = await provider.handle(request(scope, "54", { kind: "fetchRead", transaction, maximumBytes: "2" }));
  assert.equal(second.kind, "success");
  assert.equal(second.value.kind, "bytes");
  assert.deepEqual(second.value.value, Uint8Array.of(7));
  assert.deepEqual(await provider.handle(request(scope, "55", { kind: "fetchRead", transaction, maximumBytes: "2" })), {
    version: 2, requestId: "55", kind: "success", value: { kind: "unit" },
  });
  await provider.closeScope(scope);
  assert.equal(disposed, 1);
  const stale = await provider.handle(request(provider.openScope(), "56", { kind: "fetchRead", transaction, maximumBytes: "2" }));
  assert.equal(stale.kind, "failure");
  if (stale.kind === "failure") assert.equal(stale.error.code, "invalidHandle");
  await provider.dispose();
});

test("only the owning scope and its descendants can use a live Fetch transaction", async () => {
  const calls: string[] = [];
  const provider = new BrowserEffectProvider({ fetch: {
    async request() { throw new Error("unexpected buffered request"); },
    async open() {
      return {
        async write() { calls.push("write"); },
        async finish() {
          calls.push("finish");
          return { url: "https://example.test/", status: 200, statusText: "OK", responseType: "basic", headers: [] };
        },
        async read() { calls.push("read"); return Uint8Array.of(42); },
        async dispose() { calls.push("close"); },
      };
    },
  } }, { allowedCapabilities: ["fetch"] });
  const owner = provider.openScope();
  const sibling = provider.openScope();
  const child = provider.openScope(owner);
  const opened = await provider.handle(request(owner, "1", { kind: "fetchOpen", request: fetchRequest({
    method: "POST", body: { kind: "stream", expectedBytes: "1" },
  }) }));
  assert.equal(opened.kind, "success");
  assert.equal(opened.value.kind, "handle");
  const transaction = opened.value.value;
  const operations: HostOperationWire[] = [
    { kind: "fetchWrite", transaction, chunk: Uint8Array.of(1) },
    { kind: "fetchFinish", transaction },
    { kind: "fetchRead", transaction, maximumBytes: "1" },
    { kind: "fetchClose", transaction },
  ];
  for (const operation of operations) {
    const denied = await provider.handle(request(sibling, "2", operation));
    assert.equal(denied.kind, "failure", operation.kind);
    assert.equal(denied.error.code, "invalidHandle", operation.kind);
    const accepted = await provider.handle(request(child, "2", operation));
    assert.equal(accepted.kind, "success", operation.kind);
  }
  assert.deepEqual(calls, ["write", "finish", "read", "close"]);
  await provider.dispose();
});

test("Fetch transaction deadlines remain active after open and abort stalled reads", async () => {
  let disposeReason: unknown;
  const provider = new BrowserEffectProvider({
    fetch: {
      async request() { throw new Error("buffered path must not run"); },
      async open() {
        return {
          async write() {},
          async finish() { return { url: "https://example.test", status: 200, statusText: "OK", responseType: "basic", headers: [] }; },
          async read(_maximum, context = {}) {
            return new Promise<Uint8Array | null>((_resolve, reject) =>
              context.signal?.addEventListener("abort", () => reject(context.signal?.reason), { once: true }));
          },
          async dispose(reason) { disposeReason = reason; },
        };
      },
    },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const opened = await provider.handle(request(scope, "60", { kind: "fetchOpen", request: fetchRequest({
    policy: fetchPolicy({ timeoutMs: "10" }),
  }) }));
  assert.equal(opened.kind, "success");
  assert.equal(opened.value.kind, "handle");
  const transaction = opened.value.value;
  const completion = await provider.handle(request(scope, "61", { kind: "fetchRead", transaction, maximumBytes: "1" }));
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "timeout");
  assert.ok(disposeReason instanceof CapabilityError && disposeReason.code === "timeout");
  await provider.dispose();
});

test("the effect provider sends GET without a body and rejects a nonempty GET body", async () => {
  let receivedBody: Uint8Array | undefined = Uint8Array.of(9);
  const provider = new BrowserEffectProvider({
    fetch: { async request(input) {
      receivedBody = input.body instanceof Uint8Array ? input.body : undefined;
      return { url: input.url, status: 200, statusText: "OK", responseType: "basic", headers: [], body: new Uint8Array() };
    } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const get = await provider.handle(request(scope, "3", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/get", method: "GET",
  }) }));
  assert.equal(get.kind, "success");
  assert.equal(receivedBody, undefined);
  const invalid = await provider.handle(request(scope, "4", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/get", method: "GET", body: { kind: "buffered", bytes: Uint8Array.of(1) },
  }) }));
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
      return { url: input.url, status: 503, statusText: "Unavailable", responseType: "basic", headers: [], body: new Uint8Array() };
    } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "30", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/update", method: "POST",
    headers: [{ name: "Idempotency-Key", value: "order-42" }],
    policy: fetchPolicy({ retry: "keyed", attempts: 3 }),
  }) }));
  assert.equal(completion.kind, "success");
  assert.equal(attempts, 2);
  assert.deepEqual(keys, ["order-42", "order-42"]);
  assert.equal(completion.value.kind, "fetchResponse");
  assert.equal(completion.value.value.status, 503);
  await provider.dispose();
});

test("Fetch policy reports bounded network exhaustion", async () => {
  let attempts = 0;
  const provider = new BrowserEffectProvider({
    fetch: { async request() { attempts += 1; throw new CapabilityError("fetch", "network", "offline"); } },
  }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const completion = await provider.handle(request(scope, "31", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/read", method: "GET",
    policy: fetchPolicy({ retry: "read", attempts: 3 }),
  }) }));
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
  const completion = await provider.handle(request(scope, "34", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/stream", method: "GET",
    policy: fetchPolicy({ retry: "read", attempts: 2 }),
  }) }));
  assert.equal(attempts, 2);
  assert.equal(completion.kind, "success");
  assert.equal(completion.value.kind, "fetchResponse");
  assert.deepEqual(completion.value.value.body, new Uint8Array([7, 8, 9]));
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
    const completion = await provider.handle(request(scope, "36", { kind: "fetch", request: fetchRequest({
      url: "https://example.test/failure", method: "GET",
      policy: fetchPolicy({ retry: "read", attempts: 3 }),
    }) }));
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
  const completion = await provider.handle(request(scope, "37", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/legacy", method: "GET",
  }) }));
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
  const completion = await provider.handle(request(scope, "32", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/stalled", method: "GET",
    policy: fetchPolicy({ timeoutMs: "10", retry: "read", attempts: 3 }),
  }) }));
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
  const pending = provider.handle(request(scope, "35", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/deadline", method: "GET",
    policy: fetchPolicy({ retry: "read", attempts: 3 }),
  }) }));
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
  const pending = provider.handle(request(scope, "33", { kind: "fetch", request: fetchRequest({
    url: "https://example.test/cancel", method: "GET",
    policy: fetchPolicy({ retry: "read", attempts: 3 }),
  }) }));
  await active;
  assert.equal(provider.cancel(scope, "33"), true);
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
  assert.equal(provider.cancel(scope, "41"), true);
  const cancelled = await pending;
  assert.equal(cancelled.kind, "failure");
  if (cancelled.kind === "failure") assert.equal(cancelled.error.code, "cancelled");
  assert.equal(provider.cancel(scope, "41"), false);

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
    kind: "writeFile", path: "/draft.bin", contents: Uint8Array.of(0, 1, 254, 255),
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
  const denied = await provider.handle(request(scope, "7", { kind: "fetch", request: fetchRequest({
    url: "https://example.test", method: "GET",
  }) }));
  assert.equal(denied.kind, "failure");
  if (denied.kind === "failure") assert.equal(denied.error.code, "unavailable");
  assert.equal(called, false);

  const malformed = await provider.handle({ version: 2, requestId: "8", scope, operation: { kind: "sleep", milliseconds: 5 } });
  assert.equal(malformed.kind, "failure");
  assert.equal(malformed.requestId, "8");
  if (malformed.kind === "failure") assert.equal(malformed.error.code, "malformed");
  await provider.dispose();
});

test("opening a fetch transaction enforces deadlines around a stalled authenticator", async () => {
  const capability = createFetchCapability((async () => new Response()) as typeof fetch, {
    authenticate: () => new Promise(() => {}),
  });
  const provider = new BrowserEffectProvider({ fetch: capability }, { allowedCapabilities: ["fetch"] });
  const completion = await provider.handle(request(provider.openScope(), "1", { kind: "fetchOpen", request: fetchRequest({
    authentication: { kind: "required", permission: "read" }, policy: fetchPolicy({ timeoutMs: "10" }),
  }) }));
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "timeout");
  assert.equal(provider.pending, 0);
  await provider.dispose();
});

test("cancelled fetch open disposes a late transaction without retaining it", async () => {
  let resolveOpen!: (value: import("./capabilities.mjs").FetchTransaction) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let disposed = 0;
  const provider = new BrowserEffectProvider({ fetch: {
    request: async () => { throw new Error("unexpected buffered request"); },
    open: () => { started(); return new Promise(resolve => { resolveOpen = resolve; }); },
  } }, { allowedCapabilities: ["fetch"] });
  const scope = provider.openScope();
  const pending = provider.handle(request(scope, "1", { kind: "fetchOpen", request: fetchRequest() }));
  await ready;
  provider.cancel(scope, "1");
  const completion = await pending;
  assert.equal(completion.kind, "failure");
  if (completion.kind === "failure") assert.equal(completion.error.code, "cancelled");
  assert.equal(provider.pending, 0);
  resolveOpen({
    write: async () => {}, finish: async () => { throw new Error("closed"); }, read: async () => null,
    dispose: async () => { disposed++; },
  });
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  assert.equal(disposed, 1);
  await provider.dispose();
});

test("host modules configure browser authentication without replacing Fetch", async () => {
  const services = combineBrowserHostModules([{ browserOptions: {
    fetch: (async (_url, init) => new Response(new Headers(init?.headers).get("Authorization"))) as typeof fetch,
    fetchAuthenticator: ({ permission }) => [["Authorization", `Bearer ${permission}`]],
  } }]);
  const provider = new BrowserEffectProvider(services.capabilities, { allowedCapabilities: ["fetch"] });
  const completion = await provider.handle(request(provider.openScope(), "1", { kind: "fetch", request: fetchRequest({
    authentication: { kind: "required", permission: "read" },
  }) }));
  assert.equal(completion.kind, "success");
  assert.equal(completion.value.kind, "fetchResponse");
  assert.equal(new TextDecoder().decode(completion.value.value.body), "Bearer read");
  await provider.dispose();
  assert.throws(() => combineBrowserHostModules([
    { browserOptions: { maxFetchBytes: 1 } }, { browserOptions: { maxFetchBytes: 2 } },
  ]), /duplicate browser option/);
});


test("host byte results and asynchronous inputs have independent ownership", async () => {
  const shared = new Uint8Array(1);
  let sequence = 0;
  let continueWrite!: () => void;
  let observed: Uint8Array | undefined;
  const waiting = new Promise<void>(resolve => { continueWrite = resolve; });
  const provider = new BrowserEffectProvider({
    random: {bytes: () => { shared[0] = ++sequence; return shared; }},
    virtualFileSystem: {
      readFile: async () => shared,
      writeFile: async (_path, bytes) => { await waiting; observed = bytes.slice(); },
      removeFile: async () => {},
    },
  }, {allowedCapabilities: ["random", "virtual-filesystem"]});
  const scope = provider.openScope();
  const completions = await Promise.all(["1", "2"].map(id =>
    provider.handle(request(scope, id, {kind: "randomBytes", count: "1"}))));
  shared[0] = 99;
  assert.deepEqual(completions.map(completion => {
    assert.equal(completion.kind, "success");
    assert.equal(completion.value.kind, "bytes");
    return [...completion.value.value];
  }), [[1], [2]]);
  const input = new Uint8Array([7]);
  const written = provider.handle(request(scope, "3", {kind: "writeFile", path: "/bytes", contents: input}));
  input[0] = 42;
  continueWrite();
  assert.equal((await written).kind, "success");
  assert.deepEqual(observed, new Uint8Array([7]));
  await provider.dispose();
});

test("cancelling a pending Fetch read keeps a rejecting cleanup observable on disposal", async () => {
  const failure = new Error("transaction cleanup failed");
  let cleanups = 0;
  const provider = new BrowserEffectProvider({fetch: {
    async request() { throw new Error("unexpected buffered request"); },
    async open() {
      return {
        async write() {},
        async finish() { throw new Error("unexpected finish"); },
        read() { return new Promise<never>(() => {}); },
        async dispose() { cleanups++; throw failure; },
      };
    },
  }}, {allowedCapabilities: ["fetch"]});
  const scope = provider.openScope();
  const opened = await provider.handle(request(scope, "1", {kind: "fetchOpen", request: fetchRequest()}));
  assert.equal(opened.kind, "success");
  assert.equal(opened.value.kind, "handle");
  const pending = provider.handle(request(scope, "2", {
    kind: "fetchRead", transaction: opened.value.value, maximumBytes: "1",
  }));
  assert.equal(provider.cancel(scope, "2"), true);
  const completion = await pending;
  assert.equal(completion.kind, "failure");
  assert.equal(completion.error.code, "cancelled");
  await new Promise<void>(resolve => setImmediate(resolve));
  const containsFailure = (error: unknown): boolean =>
    error === failure || (error instanceof AggregateError && error.errors.some(containsFailure));
  await assert.rejects(provider.dispose(), containsFailure);
  assert.equal(cleanups, 1);
});

test("worker and DOM handles are restricted to the retaining scope and its descendants", async () => {
  const dom = createDomCapability({} as Document);
  const provider = new BrowserEffectProvider({dom}, {allowedCapabilities: ["worker", "dom"]});
  const owner = provider.openScope();
  const sibling = provider.openScope();
  const child = provider.openScope(owner);
  let calls = 0;
  const worker = provider.retainWorker(owner, {async call(_method, bytes) { calls++; return bytes; }});
  const element = {textContent: "original"} as Element;
  const target = provider.retainDomNode(owner, element);
  let appends = 0;
  const parent = provider.retainDomNode(sibling, {appendChild() { appends++; }} as unknown as Element);
  const operations: HostOperationWire[] = [
    {kind: "workerCall", worker, payload: Uint8Array.of(3)},
    {kind: "domCall", target, operation: "setText", payload: {value: "changed"}},
    {kind: "domCall", target: parent, operation: "appendChild", payload: {child: target}},
    {kind: "domCall", target, operation: "release", payload: null},
  ];
  const results = [];
  for (const operation of operations) {
    const result = await provider.handle(request(sibling, "1", operation));
    results.push(result.kind === "failure" ? result.error.code : result.kind);
  }
  assert.deepEqual(results, operations.map(() => "invalidHandle"));
  assert.equal(element.textContent, "original");
  assert.equal(calls, 0);
  assert.equal(appends, 0);
  for (const operation of [operations[0], operations[1], operations[3]]) {
    assert.equal((await provider.handle(request(child, "2", operation))).kind, "success");
  }
  assert.equal(calls, 1);
  assert.equal(element.textContent, "changed");
  assert.equal(dom.handles.has(target), false);
  await provider.dispose();
});
