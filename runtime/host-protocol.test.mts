import assert from "node:assert/strict";
import test from "node:test";
import { HostProtocolError } from "./errors.mjs";
import {
  decodeBase64Url,
  decodeHostCompletion,
  decodeHostRequest,
  encodeBase64Url,
  encodeHostCompletion,
  encodeHostRequest,
} from "./host-protocol.mjs";

const request = () => ({
  version: 1 as const,
  requestId: "18446744073709551615",
  scope: { slot: 3, generation: 7 },
  operation: {
    kind: "fetch" as const,
    request: {
      url: "https://example.test/λ",
      method: "POST",
      version: "HTTP/1.1" as const,
      headers: [{ name: "content-type", value: "application/octet-stream" }],
      body: "AP-BgA",
    },
  },
});

test("host wire codecs preserve UInt64 identifiers and canonical base64url bytes", () => {
  const bytes = Uint8Array.of(0, 255, 129, 128);
  assert.equal(encodeBase64Url(bytes), "AP-BgA");
  assert.deepEqual(decodeBase64Url("AP-BgA"), bytes);
  const encoded = encodeHostRequest(request());
  const decoded = decodeHostRequest(encoded);
  assert.equal(decoded.requestId, "18446744073709551615");
  assert.equal(decoded.operation.kind, "fetch");
  if (decoded.operation.kind === "fetch") assert.deepEqual(decodeBase64Url(decoded.operation.request.body), bytes);
});

test("host request decoding rejects noncanonical values and unknown fields", () => {
  assert.throws(() => decodeBase64Url("AA=="), HostProtocolError);
  assert.throws(() => decodeBase64Url("AB"), /not canonical/);
  assert.throws(() => decodeHostRequest({ ...request(), requestId: "01" }), /canonical/);
  assert.throws(() => decodeHostRequest({ ...request(), requestId: "18446744073709551616" }), /out of range/);
  assert.throws(() => decodeHostRequest({ ...request(), extra: true }), /unknown field extra/);
  assert.throws(() => decodeHostRequest({ ...request(), operation: { kind: "sleep", milliseconds: 5 } }), /decimal string/);
  assert.throws(() => decodeHostRequest({ ...request(), operation: {
    kind: "domCall", target: { slot: 1, generation: 1 }, operation: "setText", payload: { value: "ok", extra: true },
  } }), /unknown field extra/);
  assert.throws(() => decodeHostRequest({ ...request(), operation: {
    kind: "domCall", target: { slot: 1, generation: 1 }, operation: "remove", payload: {},
  } }), /must be null/);
});

test("success and typed failure completions round-trip strictly", () => {
  const success = {
    version: 1 as const,
    requestId: "9007199254740993",
    kind: "success" as const,
    value: {
      kind: "fetchResponse" as const,
      value: {
        url: "https://cdn.example.test/result",
        status: 200,
        statusText: "OK",
        headers: [{ name: "content-type", value: "application/wasm" }],
        body: "AAE",
      },
    },
  };
  assert.deepEqual(decodeHostCompletion(encodeHostCompletion(success)), success);
  const failure = {
    version: 1 as const,
    requestId: "4",
    kind: "failure" as const,
    error: { code: "cancelled" as const, message: "scope ended" },
  };
  assert.deepEqual(decodeHostCompletion(encodeHostCompletion(failure)), failure);
  assert.throws(() => decodeHostCompletion({ ...failure, error: { code: "other", message: "bad" } }), /unsupported value/);
});
