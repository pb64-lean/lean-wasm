import assert from "node:assert/strict";
import test from "node:test";
import { HostProtocolError } from "./errors.mjs";
import {
  HOST_PROTOCOL_VERSION,
  decodeBase64Url,
  decodeHostCompletion,
  decodeHostRequest,
  encodeBase64Url,
  encodeHostCompletion,
  encodeHostRequest,
} from "./host-protocol.mjs";
import type { HostFetchRequestWire, HostRequestWire } from "./host-protocol.mjs";
import {decodePacket, encodeJsonPacket} from "./packet.mjs";

test("extension requests preserve binary discriminators in packet and text transports", () => {
  const bytes = new Uint8Array([0, 255, 128, 192]);
  const request: HostRequestWire = {version: 2, requestId: "1", scope: {slot: 0, generation: 1},
    operation: {kind: "extension", name: "example.binary", payloadType: "bytes", payload: bytes}};
  assert.deepEqual(decodeHostRequest(encodeHostRequest(request)), request);
  const packet = decodePacket(encodeJsonPacket(request));
  assert.deepEqual(decodeHostRequest(packet.metadata, {attachments: packet.attachments}), request);
  assert.throws(() => decodeHostRequest({...request, operation: {...request.operation, payloadType: "unknown"}}), /payloadType/);
  assert.throws(() => decodeHostRequest(request, {maxBinaryBytes: 3}), /byte limit/);
  assert.throws(() => decodeHostRequest({...request, operation: {kind: "extension", name: "example.binary", payload: bytes}}), /must be text/);
  const text = {...request, operation: {kind: "extension", name: "example.text", payload: "λ"}} as const;
  assert.deepEqual(decodeHostRequest(encodeHostRequest(text)), text);
});

const fetchRequest = (changes: Partial<HostFetchRequestWire> = {}): HostFetchRequestWire => ({
  url: "https://example.test/λ",
  method: "POST",
  version: "HTTP/1.1",
  headers: [{ name: "content-type", value: "application/octet-stream" }],
  body: { kind: "buffered", bytes: Uint8Array.of(0, 255, 129, 128) },
  authentication: { kind: "anonymous" },
  credentials: "omit",
  redirect: "error",
  originPolicy: { kind: "any" },
  limits: { requestBytes: "8388608", responseBytes: "8388608", headerBytes: "65536" },
  ...changes,
});

const request = () => ({
  version: HOST_PROTOCOL_VERSION,
  requestId: "18446744073709551615",
  scope: { slot: 3, generation: 7 },
  operation: {
    kind: "fetch" as const,
    request: fetchRequest(),
  },
} as const satisfies HostRequestWire);

test("host wire codecs preserve UInt64 identifiers and canonical base64url bytes", () => {
  const bytes = Uint8Array.of(0, 255, 129, 128);
  assert.equal(encodeBase64Url(bytes), "AP-BgA");
  assert.deepEqual(decodeBase64Url("AP-BgA"), bytes);
  const encoded = encodeHostRequest(request());
  const decoded = decodeHostRequest(encoded);
  assert.equal(decoded.requestId, "18446744073709551615");
  assert.equal(decoded.operation.kind, "fetch");
  if (decoded.operation.kind === "fetch" && decoded.operation.request.body.kind === "buffered") {
    assert.deepEqual(decoded.operation.request.body.bytes, bytes);
  }
});

test("Fetch validation rejects missing header and origin entries", () => {
  const input = request();
  for (const changes of [{headers: new Array(1)}, {originPolicy: {kind: "allowed", origins: new Array(1)}}]) {
    assert.throws(() => decodeHostRequest({...input, operation: {
      ...input.operation, request: {...input.operation.request, ...changes},
    }}), HostProtocolError);
  }
  for (const kind of ["fetchResponse", "fetchResponseHead"]) {
    assert.throws(() => decodeHostCompletion({version: 2, requestId: "1", kind: "success", value: {kind, value: {
      url: "", status: 200, statusText: "OK", responseType: "basic", headers: new Array(1),
      ...(kind === "fetchResponse" ? {body: new Uint8Array()} : {}),
    }}}), /headers\[0\]/);
  }
});

test("Fetch policies round-trip and reject unsafe retry configurations", () => {
  const withPolicy = {
    ...request(),
    operation: {
      ...request().operation,
      request: {
        ...request().operation.request,
        method: "GET",
        policy: { timeoutMs: "30000", cancellation: "abort", retry: "read", attempts: 3 },
      },
    },
  } as const;
  const decoded = decodeHostRequest(encodeHostRequest(withPolicy));
  assert.equal(decoded.operation.kind, "fetch");
  if (decoded.operation.kind === "fetch") {
    assert.deepEqual(decoded.operation.request.policy, withPolicy.operation.request.policy);
  }

  const invalid = [
    { method: "POST", policy: { timeoutMs: "30000", cancellation: "abort", retry: "read", attempts: 2 } },
    { method: "GET", policy: { timeoutMs: "30000", cancellation: "abort", retry: "keyed", attempts: 2 } },
    { method: "POST", headers: [], policy: { timeoutMs: "30000", cancellation: "abort", retry: "keyed", attempts: 2 } },
    { method: "POST", headers: [{ name: "Idempotency-Key", value: "contains space" }], policy: { timeoutMs: "30000", cancellation: "abort", retry: "keyed", attempts: 2 } },
    { method: "GET", policy: { timeoutMs: "30000", cancellation: "abort", retry: "never", attempts: 2 } },
    { method: "GET", policy: { timeoutMs: "0", cancellation: "abort", retry: "never", attempts: 1 } },
    { method: "GET", policy: { timeoutMs: "2147483648", cancellation: "abort", retry: "never", attempts: 1 } },
    { method: "GET", policy: { timeoutMs: "30000", cancellation: "abort", retry: "read", attempts: 0 } },
    { method: "GET", policy: { timeoutMs: "30000", cancellation: "abort", retry: "read", attempts: 6 } },
  ] as const;
  for (const changes of invalid) {
    assert.throws(() => decodeHostRequest({
      ...request(),
      operation: {
        ...request().operation,
        request: { ...request().operation.request, ...changes },
      },
    }), HostProtocolError);
  }

  assert.doesNotThrow(() => decodeHostRequest({
    ...request(),
    operation: {
      ...request().operation,
      request: {
        ...request().operation.request,
        method: "POST",
        headers: [{ name: "Idempotency-Key", value: "order-42" }],
        policy: { timeoutMs: "30000", cancellation: "abort", retry: "keyed", attempts: 2 },
      },
    },
  }));
});

test("wire encoders enforce the aggregate JSON scalar limit", () => {
  const encodedRequest = encodeHostRequest(request());
  assert.equal(encodeHostRequest(request(), { maxJsonChars: [...encodedRequest].length }), encodedRequest);
  assert.throws(
    () => encodeHostRequest(request(), { maxJsonChars: [...encodedRequest].length - 1 }),
    /host request exceeds .* Unicode scalar values/,
  );

  const completion = {
    version: HOST_PROTOCOL_VERSION,
    requestId: "1",
    kind: "success" as const,
    value: { kind: "text" as const, value: "🚀" },
  };
  const encodedCompletion = encodeHostCompletion(completion);
  assert.equal(
    encodeHostCompletion(completion, { maxJsonChars: [...encodedCompletion].length }),
    encodedCompletion,
  );
  assert.throws(
    () => encodeHostCompletion(completion, { maxJsonChars: [...encodedCompletion].length - 1 }),
    /host completion exceeds .* Unicode scalar values/,
  );
});

test("storage, file, and DOM allocation requests decode to strict typed operations", () => {
  assert.deepEqual(decodeHostRequest({
    ...request(),
    operation: { kind: "storageRemove", area: "local", key: "counter" },
  }).operation, { kind: "storageRemove", area: "local", key: "counter" });
  assert.deepEqual(decodeHostRequest({
    ...request(),
    operation: { kind: "writeFile", path: "/state.bin", contents: Uint8Array.of(0, 255, 129, 128) },
  }).operation, { kind: "writeFile", path: "/state.bin", contents: Uint8Array.of(0, 255, 129, 128) });
  assert.deepEqual(decodeHostRequest({
    ...request(),
    operation: { kind: "removeFile", path: "/state.bin" },
  }).operation, { kind: "removeFile", path: "/state.bin" });
  assert.deepEqual(decodeHostRequest({
    ...request(),
    operation: { kind: "domQuery", selector: "#application" },
  }).operation, { kind: "domQuery", selector: "#application" });
  assert.deepEqual(decodeHostRequest({
    ...request(),
    operation: { kind: "domCreate", tagName: "output" },
  }).operation, { kind: "domCreate", tagName: "output" });

  assert.throws(() => decodeHostRequest({
    ...request(),
    operation: { kind: "writeFile", path: "/state.bin", contents: "AB" },
  }), /not canonical/);
  assert.throws(() => decodeHostRequest({
    ...request(),
    operation: { kind: "domQuery", selector: "#application", extra: true },
  }), /unknown field extra/);
  assert.throws(() => decodeHostRequest({
    ...request(),
    operation: { kind: "domCreate", tagName: "" },
  }), /between 1 and 256/);
});

test("host request decoding rejects noncanonical values and unknown fields", () => {
  assert.throws(() => decodeHostRequest({
    ...request(),
    operation: { ...request().operation, request: { ...request().operation.request, version: "HTTP/2.0" } },
  }), /unsupported value/);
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
  assert.throws(() => decodeHostRequest({
    ...request(),
    operation: { ...request().operation, request: { ...request().operation.request, version: "HTTP/2" } },
  }), /unsupported value/);
  assert.doesNotThrow(() => decodeHostRequest({
    ...request(),
    operation: { kind: "consoleWrite", level: "info", message: "🚀" },
  }, { maxTextScalars: 1 }));
  assert.throws(() => decodeHostRequest({
    ...request(),
    operation: { kind: "consoleWrite", level: "info", message: "🚀x" },
  }, { maxTextScalars: 1 }), /Unicode scalar values/);
  assert.throws(() => decodeHostRequest({
    ...request(),
    operation: { kind: "consoleWrite", level: "info", message: "\ud800" },
  }), /unpaired UTF-16 surrogate/);
  assert.throws(
    () => decodeHostRequest(JSON.stringify({
      ...request(),
      operation: { kind: "consoleWrite", level: "info", message: "valid" },
    }).replace('"message":"valid"', '"message":"\\ud800"')),
    error => error instanceof HostProtocolError && /unpaired UTF-16 surrogate/.test(error.message),
  );
  const unicodeJson = JSON.stringify({
    ...request(),
    operation: { kind: "consoleWrite", level: "info", message: "🚀" },
  });
  const unicodeJsonScalars = [...unicodeJson].length;
  assert.doesNotThrow(() => decodeHostRequest(unicodeJson, { maxJsonChars: unicodeJsonScalars }));
  assert.throws(() => decodeHostRequest(unicodeJson, { maxJsonChars: unicodeJsonScalars - 1 }), /Unicode scalar values/);
  const encoded = encodeHostRequest(request());
  assert.throws(() => decodeHostRequest(
    encoded.replace('"requestId":', '"requestId":"1","request\\u0049d":'),
  ), /duplicate object key/);
  assert.doesNotThrow(() => decodeHostRequest(encoded.replace('"version":', '"vers\\u0069on":')));
  const escapedJson = JSON.stringify({
    ...request(),
    operation: { kind: "consoleWrite", level: "info", message: "quote=\" slash=\\ newline=\n rocket=🚀" },
  });
  const escapedRequest = decodeHostRequest(escapedJson);
  assert.equal(escapedRequest.operation.kind, "consoleWrite");
  if (escapedRequest.operation.kind === "consoleWrite") {
    assert.equal(escapedRequest.operation.message, "quote=\" slash=\\ newline=\n rocket=🚀");
  }
  assert.throws(() => decodeHostRequest(
    escapedJson.replace('"message":', '"message":"first","mess\\u0061ge":'),
  ), /duplicate object key/);
});

test("success and typed failure completions round-trip strictly", () => {
  const success = {
    version: HOST_PROTOCOL_VERSION,
    requestId: "9007199254740993",
    kind: "success" as const,
    value: {
      kind: "fetchResponse" as const,
      value: {
        url: "https://cdn.example.test/result",
        status: 200,
        statusText: "OK",
        responseType: "basic" as const,
        headers: [{ name: "content-type", value: "application/wasm" }],
        body: Uint8Array.of(0, 1),
      },
    },
  };
  assert.deepEqual(decodeHostCompletion(encodeHostCompletion(success)), success);
  const failure = {
    version: HOST_PROTOCOL_VERSION,
    requestId: "4",
    kind: "failure" as const,
    error: { code: "cancelled" as const, message: "scope ended" },
  };
  assert.deepEqual(decodeHostCompletion(encodeHostCompletion(failure)), failure);
  assert.throws(() => decodeHostCompletion({ ...failure, error: { code: "other", message: "bad" } }), /unsupported value/);
  assert.throws(() => decodeHostCompletion({
    version: HOST_PROTOCOL_VERSION,
    requestId: "5",
    kind: "success",
    value: {
      kind: "fetchResponse",
      value: { url: "", status: 0, statusText: "", responseType: "basic", headers: [], body: "" },
    },
  }), /status and responseType/);
  assert.throws(() => decodeHostCompletion({
    ...success,
    value: { ...success.value, value: { ...success.value.value, statusText: "bad\nphrase" } },
  }), /valid HTTP reason phrase/);
  assert.throws(() => decodeHostCompletion({
    ...success,
    value: {
      ...success.value,
      value: { ...success.value.value, headers: [{ name: "x-test", value: " leading" }] },
    },
  }), /canonical HTTP field value/);
});

test("visible Fetch heads and bodies require HTTP status 100 through 599", () => {
  for (const kind of ["fetchResponseHead", "fetchResponse"]) {
    const decode = (status: number, responseType = "basic") => decodeHostCompletion({
      version: 2, kind: "success", requestId: "1",
      value: {kind, value: {url: "", status, statusText: "", responseType, headers: [],
        ...(kind === "fetchResponse" ? {body: ""} : {})}},
    });
    for (const status of [42, 99, 600, 999]) assert.throws(() => decode(status), /status/);
    for (const status of [100, 599]) assert.equal(decode(status).kind, "success");
    assert.equal(decode(0, "opaque").kind, "success");
  }
});
