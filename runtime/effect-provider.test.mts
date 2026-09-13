import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserCapabilities, TimerCapability } from "./capabilities.mjs";
import { createDomCapability } from "./dom.mjs";
import { BrowserEffectProvider } from "./effect-provider.mjs";
import { decodeBase64Url, decodeHostCompletion, encodeBase64Url } from "./host-protocol.mjs";
import type { HostOperationWire, HostRequestWire } from "./host-protocol.mjs";

function request(scope: HostRequestWire["scope"], requestId: string, operation: HostOperationWire): HostRequestWire {
  return { version: 1, requestId, scope, operation };
}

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
  const dom = createDomCapability({} as Document);
  const provider = new BrowserEffectProvider({ dom }, { allowedCapabilities: ["dom"] });
  const scope = provider.openScope();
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
});

test("allowed capabilities are a least-authority boundary and malformed input is typed", async () => {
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
