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

test("application frames retain typed views, effects, subscriptions, and exact integer IDs", () => {
  const response = decodeApplicationResponse<{ count: string }, string>(JSON.stringify({
    version: 1, kind: "frame", session: "session-a",
    revision: "9007199254740993", generation: "9", view: { count: "4" },
    effects: [{ version: 1, requestId: "18446744073709551615", scope, operation: { kind: "monotonicNanos" } }],
    cancellations: ["8"],
    subscriptions: [{
      bindingId: "11", generation: "9", key: "increment", selector: "#increment", eventType: "click",
      options: { capture: false, passive: false, once: false, preventDefault: true, stopPropagation: false },
    }],
    outputs: ["ready"],
  }));
  assert.equal(response.kind, "frame");
  if (response.kind !== "frame") return;
  assert.deepEqual(response.view, { count: "4" });
  assert.equal(response.revision, "9007199254740993");
  assert.equal(response.effects[0]?.requestId, "18446744073709551615");
  assert.equal(response.subscriptions[0]?.options.preventDefault, true);
  assert.deepEqual(response.outputs, ["ready"]);
});

test("application protocol rejects duplicate members, unknown fields, and unsafe option combinations", () => {
  assert.throws(() => decodeApplicationResponse(
    '{"version":1,"version":1,"kind":"error","code":"x","message":"y"}',
  ), ApplicationProtocolError);
  assert.throws(() => decodeApplicationResponse(JSON.stringify({
    version: 1, kind: "disposed", session: "s", cancellations: [], extra: true,
  })), /unknown field extra/);
  assert.throws(() => decodeApplicationResponse(JSON.stringify({
    version: 1, kind: "frame", session: "s", revision: "1", generation: "1", view: null,
    effects: [], cancellations: [], outputs: [],
    subscriptions: [{
      bindingId: "1", generation: "1", key: "x", selector: "#x", eventType: "wheel",
      options: { capture: false, passive: true, once: false, preventDefault: true, stopPropagation: false },
    }],
  })), /cannot be passive/);
});

test("command encoders preserve opaque payloads and validate generation IDs", () => {
  assert.deepEqual(JSON.parse(encodeInitializeCommand("s", scope, { seed: 4 })), {
    version: 1, kind: "initialize", session: "s", scope, payload: { seed: 4 },
  });
  assert.deepEqual(JSON.parse(encodeEventCommand("s", "2", "3", { type: "click" })), {
    version: 1, kind: "event", session: "s", bindingId: "2", generation: "3", payload: { type: "click" },
  });
  assert.deepEqual(JSON.parse(encodeReleaseCommand("s", ["2", "3"])), {
    version: 1, kind: "release", session: "s", bindingIds: ["2", "3"],
  });
  assert.deepEqual(decodeApplicationResponse('{"version":1,"kind":"released","session":"s"}'), {
    version: 1, kind: "released", session: "s",
  });
  assert.throws(() => encodeEventCommand("s", "-1", "3", null), /canonical/);
  assert.throws(() => encodeReleaseCommand("s", ["2", "2"]), /duplicate/);
});
