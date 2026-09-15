import assert from "node:assert/strict";
import test from "node:test";
import {
  ApplicationProtocolError,
  decodeApplicationResponse,
  encodeEventCommand,
  encodeInitializeCommand,
  encodeReleaseCommand,
} from "./application-protocol.mjs";

const scope = { slot: 3, generation: 7 };

test("application subscriptions preserve named event reads and reject invalid paths", () => {
  const reads = [{name: "top", path: ["target", "scrollTop"]}, {name: "id", path: ["detail", "selected", "id"]}];
  const response = (reads: unknown) => JSON.stringify({
    version: 2, kind: "frame", session: "events", revision: "1", generation: "1", view: null,
    resourceScopes: [], effects: [], cancellations: [], outputs: [],
    subscriptions: [{bindingId: "1", generation: "1", key: "scroll", resourceScope: null,
      source: {kind: "dom", selector: "#list", eventType: "scroll",
        options: {capture: false, passive: true, once: false, preventDefault: false, stopPropagation: false, reads}}}],
  });
  const decoded = decodeApplicationResponse(response(reads));
  assert.equal(decoded.kind, "frame");
  if (decoded.kind !== "frame" || decoded.subscriptions[0]?.source.kind !== "dom") throw new Error("Missing DOM subscription");
  assert.deepEqual(decoded.subscriptions[0].source.options.reads, reads);
  for (const invalid of [[{name: "x", path: []}], [{name: "x", path: ["__proto__"]}],
    [{name: "x", path: ["target"], extra: true}], [reads[0], reads[0]]]) {
    assert.throws(() => decodeApplicationResponse(response(invalid)), /Invalid event property reads/);
  }
});

test("application frames retain typed views, effects, subscriptions, and exact integer IDs", () => {
  const response = decodeApplicationResponse<{ count: string }, string>(JSON.stringify({
    version: 2, kind: "frame", session: "session-a",
    revision: "9007199254740993", generation: "9", view: { count: "4" },
    resourceScopes: [],
    effects: [{ version: 2, requestId: "18446744073709551615", scope, resourceScope: null, operation: { kind: "monotonicNanos" } }],
    cancellations: ["8"],
    subscriptions: [{
      bindingId: "11", generation: "9", key: "increment", source: { kind: "dom", selector: "#increment", eventType: "click", options: { capture: false, passive: false, once: false, preventDefault: true, stopPropagation: false } }, resourceScope: null,
    }],
    outputs: ["ready"],
  }));
  assert.equal(response.kind, "frame");
  if (response.kind !== "frame") return;
  assert.deepEqual(response.view, { count: "4" });
  assert.equal(response.revision, "9007199254740993");
  assert.equal(response.effects[0]?.requestId, "18446744073709551615");
  assert.equal(response.subscriptions[0]?.source.kind === "dom" && response.subscriptions[0].source.options.preventDefault, true);
  assert.deepEqual(response.outputs, ["ready"]);
});

test("application protocol rejects duplicate members, unknown fields, and unsafe option combinations", () => {
  assert.throws(() => decodeApplicationResponse(
    '{"version":2,"version":2,"kind":"error","code":"x","message":"y"}',
  ), ApplicationProtocolError);
  assert.throws(() => decodeApplicationResponse(JSON.stringify({
    version: 2, kind: "disposed", session: "s", cancellations: [], extra: true,
  })), /unknown field extra/);
  assert.throws(() => decodeApplicationResponse(JSON.stringify({
    version: 2, kind: "frame", session: "s", revision: "1", generation: "1", view: null,
    resourceScopes: [],
    effects: [], cancellations: [], outputs: [],
    subscriptions: [{
      bindingId: "1", generation: "1", key: "x", source: { kind: "dom", selector: "#x", eventType: "wheel", options: { capture: false, passive: true, once: false, preventDefault: true, stopPropagation: false } }, resourceScope: null,
    }],
  })), /cannot be passive/);
});

test("command encoders preserve opaque payloads and validate generation IDs", () => {
  assert.deepEqual(JSON.parse(encodeInitializeCommand("s", scope, { seed: 4 })), {
    version: 2, kind: "initialize", session: "s", scope, payload: { seed: 4 },
  });
  assert.deepEqual(JSON.parse(encodeEventCommand("s", "2", "3", { type: "click" })), {
    version: 2, kind: "event", session: "s", bindingId: "2", generation: "3", payload: { type: "click" },
  });
  assert.deepEqual(JSON.parse(encodeReleaseCommand("s", ["2", "3"])), {
    version: 2, kind: "release", session: "s", bindingIds: ["2", "3"],
  });
  assert.deepEqual(decodeApplicationResponse('{"version":2,"kind":"released","session":"s"}'), {
    version: 2, kind: "released", session: "s",
  });
  assert.throws(() => encodeEventCommand("s", "-1", "3", null), /canonical/);
  assert.throws(() => encodeReleaseCommand("s", ["2", "2"]), /duplicate/);
});

test("resource scopes accept arbitrary order and reject malformed ownership", () => {
  const base = {
    version: 2, kind: "frame", session: "scope-test", revision: "1", generation: "1", view: null,
    resourceScopes: [{ key: "task", parent: "component" }, { key: "component", parent: null }],
    effects: [{ version: 2, requestId: "1", scope, resourceScope: "task", operation: { kind: "monotonicNanos" } }],
    cancellations: [], subscriptions: [], outputs: [],
  };
  const decoded = decodeApplicationResponse(JSON.stringify(base));
  assert.equal(decoded.kind, "frame");
  if (decoded.kind === "frame") {
    assert.equal(decoded.effects[0]?.resourceScope, "task");
    assert.deepEqual(decoded.resourceScopes, base.resourceScopes);
  }
  for (const [resourceScopes, expected] of [
    [[{ key: "task", parent: null }, { key: "task", parent: null }], /duplicate resource scope/],
    [[{ key: "task", parent: "missing" }], /unknown resource scope parent/],
    [[{ key: "task", parent: "component" }, { key: "component", parent: "task" }], /parent cycle/],
    [[{ key: "task", parent: "task" }], /parent cycle/],
    [[], /unknown resource scope task/],
  ] as const) {
    assert.throws(() => decodeApplicationResponse(JSON.stringify({ ...base, resourceScopes })), expected);
  }
  assert.throws(() => decodeApplicationResponse(JSON.stringify(base), { maxResourceScopes: 1 }), /exceeds 1/);
});
