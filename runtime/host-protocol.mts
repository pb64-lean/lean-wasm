import { HostProtocolError } from "./errors.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import { parseStrictJson, StrictJsonError } from "./strict-json.mjs";
import { isHostExtensionName } from "./manifest.mjs";

export const HOST_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_HOST_JSON_LIMIT = 16 * 1024 * 1024;
export const DEFAULT_HOST_BINARY_LIMIT = 8 * 1024 * 1024;

export type HostErrorCode = "malformed" | "unavailable" | "invalidHandle" | "disposed" | "cancelled" | "timeout" | "network" | "hostException";
/** Fetch has no protocol-version selector; HTTP/1.1 is the wire-format sentinel for Std.Http. */
export type HttpVersionWire = "HTTP/1.1";
export type ConsoleLevelWire = "debug" | "info" | "warning" | "error";
export type StorageAreaWire = "session" | "local";
export type FetchCancellationWire = "abort";
export type FetchRetryModeWire = "never" | "read" | "keyed";

export interface HostHeaderWire { readonly name: string; readonly value: string; }
export interface HostFetchPolicyWire {
  /** One deadline for all attempts, encoded as a canonical UInt64 decimal string. */
  readonly timeoutMs: string;
  readonly cancellation: FetchCancellationWire;
  readonly retry: FetchRetryModeWire;
  readonly attempts: number;
}
export interface HostFetchRequestWire {
  readonly url: string;
  readonly method: string;
  readonly version: HttpVersionWire;
  readonly headers: readonly HostHeaderWire[];
  readonly body: string;
  readonly policy?: HostFetchPolicyWire;
}

export type HostDomCallWire =
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "setText"; readonly payload: { readonly value: string } }
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "setAttribute"; readonly payload: { readonly name: string; readonly value: string } }
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "appendChild"; readonly payload: { readonly child: OpaqueHandle } }
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "remove" | "release"; readonly payload: null };

export type HostOperationWire =
  | { readonly kind: "consoleWrite"; readonly level: ConsoleLevelWire; readonly message: string }
  | { readonly kind: "monotonicNanos" }
  | { readonly kind: "sleep"; readonly milliseconds: string }
  | { readonly kind: "fetch"; readonly request: HostFetchRequestWire }
  | { readonly kind: "storageGet"; readonly area: StorageAreaWire; readonly key: string }
  | { readonly kind: "storageSet"; readonly area: StorageAreaWire; readonly key: string; readonly value: string }
  | { readonly kind: "storageRemove"; readonly area: StorageAreaWire; readonly key: string }
  | { readonly kind: "randomBytes"; readonly count: string }
  | { readonly kind: "workerCall"; readonly worker: OpaqueHandle; readonly payload: string }
  | { readonly kind: "readFile"; readonly path: string }
  | { readonly kind: "writeFile"; readonly path: string; readonly contents: string }
  | { readonly kind: "removeFile"; readonly path: string }
  | { readonly kind: "domQuery"; readonly selector: string }
  | { readonly kind: "domCreate"; readonly tagName: string }
  | { readonly kind: "extension"; readonly name: string; readonly payload: string }
  | HostDomCallWire;

export interface HostRequestWire {
  readonly version: typeof HOST_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly scope: OpaqueHandle;
  readonly operation: HostOperationWire;
}

export interface HostFetchResponseWire {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly HostHeaderWire[];
  readonly body: string;
}

export type HostValueWire =
  | { readonly kind: "unit" }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "bytes"; readonly value: string }
  | { readonly kind: "timestamp"; readonly nanoseconds: string }
  | { readonly kind: "fetchResponse"; readonly value: HostFetchResponseWire }
  | { readonly kind: "handle"; readonly value: OpaqueHandle };

export interface HostFailureWire { readonly code: HostErrorCode; readonly message: string; }
export type HostCompletionWire =
  | { readonly version: typeof HOST_PROTOCOL_VERSION; readonly requestId: string; readonly kind: "success"; readonly value: HostValueWire }
  | { readonly version: typeof HOST_PROTOCOL_VERSION; readonly requestId: string; readonly kind: "failure"; readonly error: HostFailureWire };

export interface HostProtocolLimits {
  /** Maximum JSON document length in Unicode scalar values. */
  readonly maxJsonChars?: number;
  readonly maxBinaryBytes?: number;
  readonly maxTextScalars?: number;
  readonly maxHeaders?: number;
}

interface RequiredLimits {
  readonly maxJsonChars: number;
  readonly maxBinaryBytes: number;
  readonly maxTextScalars: number;
  readonly maxHeaders: number;
}

const u64Maximum = (1n << 64n) - 1n;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const base64Values = new Map([...base64Alphabet].map((character, index) => [character, index]));
const hostErrorCodes = new Set<HostErrorCode>(["malformed", "unavailable", "invalidHandle", "disposed", "cancelled", "timeout", "network", "hostException"]);
const httpVersions = new Set<HttpVersionWire>(["HTTP/1.1"]);
const consoleLevels = new Set<ConsoleLevelWire>(["debug", "info", "warning", "error"]);
const storageAreas = new Set<StorageAreaWire>(["session", "local"]);
const fetchCancellations = new Set<FetchCancellationWire>(["abort"]);
const fetchRetryModes = new Set<FetchRetryModeWire>(["never", "read", "keyed"]);

function positive(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) throw new RangeError(`${label} must be a positive safe integer`);
  return result;
}

function resolveLimits(options: HostProtocolLimits): RequiredLimits {
  return {
    maxJsonChars: positive(options.maxJsonChars, DEFAULT_HOST_JSON_LIMIT, "maxJsonChars"),
    maxBinaryBytes: positive(options.maxBinaryBytes, DEFAULT_HOST_BINARY_LIMIT, "maxBinaryBytes"),
    maxTextScalars: positive(options.maxTextScalars, 1024 * 1024, "maxTextScalars"),
    maxHeaders: positive(options.maxHeaders, 256, "maxHeaders"),
  };
}

function record(value: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HostProtocolError(`${label} must be an object`);
  const result = value as Record<string, unknown>;
  const allowed = new Set(fields);
  for (const key of Object.keys(result)) if (!allowed.has(key)) throw new HostProtocolError(`${label} contains unknown field ${key}`);
  for (const field of fields) if (!Object.hasOwn(result, field)) throw new HostProtocolError(`${label}.${field} is required`);
  return result;
}

function scalarLength(value: string, label: string): number {
  let count = 0;
  for (let index = 0; index < value.length; count += 1) {
    const first = value.charCodeAt(index++);
    if (first >= 0xd800 && first <= 0xdbff) {
      const second = value.charCodeAt(index++);
      if (!(second >= 0xdc00 && second <= 0xdfff)) throw new HostProtocolError(`${label} contains an unpaired UTF-16 surrogate`);
    } else if (first >= 0xdc00 && first <= 0xdfff) {
      throw new HostProtocolError(`${label} contains an unpaired UTF-16 surrogate`);
    }
  }
  return count;
}

function text(value: unknown, label: string, maximum: number, allowEmpty = true): string {
  if (typeof value !== "string") throw new HostProtocolError(`${label} must be text`);
  const length = scalarLength(value, label);
  if (length > maximum || (!allowEmpty && length === 0)) {
    throw new HostProtocolError(`${label} must contain ${allowEmpty ? "at most" : "between 1 and"} ${maximum} Unicode scalar values`);
  }
  return value;
}

function choice<Value extends string>(value: unknown, label: string, values: ReadonlySet<Value>): Value {
  if (typeof value !== "string" || !values.has(value as Value)) throw new HostProtocolError(`${label} has unsupported value ${String(value)}`);
  return value as Value;
}

function uint32(value: unknown, label: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 0xffffffff) throw new HostProtocolError(`${label} must be an unsigned 32-bit integer`);
  return value as number;
}

export function parseDecimal(value: unknown, label: string, maximum?: bigint): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 100) {
    throw new HostProtocolError(`${label} must be a canonical non-negative decimal string`);
  }
  const result = BigInt(value);
  if (maximum !== undefined && result > maximum) throw new HostProtocolError(`${label} is out of range`);
  return result;
}

export function parseUInt64(value: unknown, label: string): bigint { return parseDecimal(value, label, u64Maximum); }

function handle(value: unknown, label: string): OpaqueHandle {
  const input = record(value, label, ["slot", "generation"]);
  return Object.freeze({ slot: uint32(input.slot, `${label}.slot`), generation: uint32(input.generation, `${label}.generation`) });
}

function header(value: unknown, label: string, maximum: number): HostHeaderWire {
  const input = record(value, label, ["name", "value"]);
  const name = text(input.name, `${label}.name`, 256, false);
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new HostProtocolError(`${label}.name is not an HTTP token`);
  const valueText = text(input.value, `${label}.value`, maximum);
  if (!/^(?:|[\x21-\x7e]|[\x21-\x7e][\t\x20-\x7e]*[\x21-\x7e])$/.test(valueText)) {
    throw new HostProtocolError(`${label}.value is not a canonical HTTP field value`);
  }
  return Object.freeze({ name, value: valueText });
}

export function encodeBase64Url(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("bytes must be a Uint8Array");
  let output = "";
  for (let index = 0; index < bytes.byteLength; index += 3) {
    const first = bytes[index]!;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    output += base64Alphabet[first >>> 2];
    output += base64Alphabet[((first & 3) << 4) | ((second ?? 0) >>> 4)];
    if (second !== undefined) output += base64Alphabet[((second & 15) << 2) | ((third ?? 0) >>> 6)];
    if (third !== undefined) output += base64Alphabet[third & 63];
  }
  return output;
}

export function decodeBase64Url(value: unknown, label = "base64url value", maximum = DEFAULT_HOST_BINARY_LIMIT): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || value.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(value)) throw new HostProtocolError(`${label} must be unpadded base64url`);
  const byteLength = Math.floor(value.length * 6 / 8);
  if (byteLength > maximum) throw new HostProtocolError(`${label} exceeds ${maximum} decoded bytes`);
  const output = new Uint8Array(byteLength);
  let accumulator = 0;
  let bits = 0;
  let offset = 0;
  for (const character of value) {
    accumulator = (accumulator << 6) | base64Values.get(character)!;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output[offset++] = (accumulator >>> bits) & 0xff;
      accumulator &= (1 << bits) - 1;
    }
  }
  if (accumulator !== 0 || encodeBase64Url(output) !== value) throw new HostProtocolError(`${label} is not canonical base64url`);
  return output;
}

function decodeHeaderArray(value: unknown, label: string, options: RequiredLimits): readonly HostHeaderWire[] {
  if (!Array.isArray(value) || value.length > options.maxHeaders) throw new HostProtocolError(`${label} must contain at most ${options.maxHeaders} entries`);
  return Object.freeze(value.map((item, index) => header(item, `${label}[${index}]`, options.maxTextScalars)));
}

function fetchPolicy(value: unknown, method: string, headers: readonly HostHeaderWire[]): HostFetchPolicyWire {
  const label = "host request operation.request.policy";
  const input = record(value, label, ["timeoutMs", "cancellation", "retry", "attempts"]);
  const timeoutMs = parseUInt64(input.timeoutMs, `${label}.timeoutMs`);
  if (timeoutMs === 0n || timeoutMs > 0x7fffffffn) {
    throw new HostProtocolError(`${label}.timeoutMs must be between 1 and 2147483647 milliseconds`);
  }
  const attempts = uint32(input.attempts, `${label}.attempts`);
  if (attempts < 1 || attempts > 5) throw new HostProtocolError(`${label}.attempts must be between one and five`);
  const cancellation = choice(input.cancellation, `${label}.cancellation`, fetchCancellations);
  const retry = choice(input.retry, `${label}.retry`, fetchRetryModes);
  const readMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  const keys = headers.filter(header => header.name.toLowerCase() === "idempotency-key").map(header => header.value);
  if (retry === "never" && attempts !== 1) {
    throw new HostProtocolError(`${label} without retry requires exactly one attempt`);
  }
  if (retry === "read" && !readMethod) {
    throw new HostProtocolError(`${label}.retry read requires GET, HEAD, or OPTIONS`);
  }
  if (retry === "keyed" && (readMethod || keys.length !== 1 || !/^[A-Za-z0-9_.-]{1,128}$/.test(keys[0]!))) {
    throw new HostProtocolError(`${label}.retry keyed requires a non-read method and exactly one valid Idempotency-Key`);
  }
  return Object.freeze({ timeoutMs: timeoutMs.toString(), cancellation, retry, attempts });
}

function fetchRequest(value: unknown, options: RequiredLimits): HostFetchRequestWire {
  const label = "host request operation.request";
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HostProtocolError(`${label} must be an object`);
  const hasPolicy = Object.hasOwn(value, "policy");
  const input = record(value, label, hasPolicy
    ? ["url", "method", "version", "headers", "body", "policy"]
    : ["url", "method", "version", "headers", "body"]);
  const method = text(input.method, "host request operation.request.method", 32, false).toUpperCase();
  if (!/^[!#$%&'*+.^_`|~0-9A-Z-]+$/.test(method)) throw new HostProtocolError("host request operation.request.method is not an HTTP token");
  const body = text(input.body, "host request operation.request.body", Math.ceil(options.maxBinaryBytes * 4 / 3));
  decodeBase64Url(body, "host request operation.request.body", options.maxBinaryBytes);
  const headers = decodeHeaderArray(input.headers, "host request operation.request.headers", options);
  return Object.freeze({
    url: text(input.url, "host request operation.request.url", options.maxTextScalars, false),
    method,
    version: choice(input.version, "host request operation.request.version", httpVersions),
    headers,
    body,
    ...(hasPolicy ? { policy: fetchPolicy(input.policy, method, headers) } : {}),
  });
}

function decodeOperation(value: unknown, options: RequiredLimits): HostOperationWire {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HostProtocolError("host request operation must be an object");
  const kind = (value as Record<string, unknown>).kind;
  switch (kind) {
    case "extension": {
      const input = record(value, "host request operation", ["kind", "name", "payload"]);
      const name = text(input.name, "host extension name", 128, false);
      if (!isHostExtensionName(name)) throw new HostProtocolError("invalid host extension name");
      return Object.freeze({ kind, name, payload: text(input.payload, "host extension payload", options.maxTextScalars) });
    }
    case "consoleWrite": {
      const input = record(value, "host request operation", ["kind", "level", "message"]);
      return Object.freeze({ kind, level: choice(input.level, "host request operation.level", consoleLevels), message: text(input.message, "host request operation.message", options.maxTextScalars) });
    }
    case "monotonicNanos": record(value, "host request operation", ["kind"]); return Object.freeze({ kind });
    case "sleep": {
      const input = record(value, "host request operation", ["kind", "milliseconds"]);
      parseUInt64(input.milliseconds, "host request operation.milliseconds");
      return Object.freeze({ kind, milliseconds: input.milliseconds as string });
    }
    case "fetch": { const input = record(value, "host request operation", ["kind", "request"]); return Object.freeze({ kind, request: fetchRequest(input.request, options) }); }
    case "storageGet": {
      const input = record(value, "host request operation", ["kind", "area", "key"]);
      return Object.freeze({ kind, area: choice(input.area, "host request operation.area", storageAreas), key: text(input.key, "host request operation.key", options.maxTextScalars) });
    }
    case "storageSet": {
      const input = record(value, "host request operation", ["kind", "area", "key", "value"]);
      return Object.freeze({ kind, area: choice(input.area, "host request operation.area", storageAreas), key: text(input.key, "host request operation.key", options.maxTextScalars), value: text(input.value, "host request operation.value", options.maxTextScalars) });
    }
    case "storageRemove": {
      const input = record(value, "host request operation", ["kind", "area", "key"]);
      return Object.freeze({ kind, area: choice(input.area, "host request operation.area", storageAreas), key: text(input.key, "host request operation.key", options.maxTextScalars) });
    }
    case "randomBytes": {
      const input = record(value, "host request operation", ["kind", "count"]);
      parseDecimal(input.count, "host request operation.count");
      return Object.freeze({ kind, count: input.count as string });
    }
    case "workerCall": {
      const input = record(value, "host request operation", ["kind", "worker", "payload"]);
      const payload = text(input.payload, "host request operation.payload", Math.ceil(options.maxBinaryBytes * 4 / 3));
      decodeBase64Url(payload, "host request operation.payload", options.maxBinaryBytes);
      return Object.freeze({ kind, worker: handle(input.worker, "host request operation.worker"), payload });
    }
    case "readFile": { const input = record(value, "host request operation", ["kind", "path"]); return Object.freeze({ kind, path: text(input.path, "host request operation.path", 4096, false) }); }
    case "writeFile": {
      const input = record(value, "host request operation", ["kind", "path", "contents"]);
      const contents = text(input.contents, "host request operation.contents", Math.ceil(options.maxBinaryBytes * 4 / 3));
      decodeBase64Url(contents, "host request operation.contents", options.maxBinaryBytes);
      return Object.freeze({ kind, path: text(input.path, "host request operation.path", 4096, false), contents });
    }
    case "removeFile": { const input = record(value, "host request operation", ["kind", "path"]); return Object.freeze({ kind, path: text(input.path, "host request operation.path", 4096, false) }); }
    case "domQuery": {
      const input = record(value, "host request operation", ["kind", "selector"]);
      return Object.freeze({ kind, selector: text(input.selector, "host request operation.selector", 4096, false) });
    }
    case "domCreate": {
      const input = record(value, "host request operation", ["kind", "tagName"]);
      return Object.freeze({ kind, tagName: text(input.tagName, "host request operation.tagName", 256, false) });
    }
    case "domCall": {
      const input = record(value, "host request operation", ["kind", "target", "operation", "payload"]);
      const target = handle(input.target, "host request operation.target");
      switch (input.operation) {
        case "setText": {
          const payload = record(input.payload, "host request operation.payload", ["value"]);
          return Object.freeze({ kind, target, operation: input.operation, payload: Object.freeze({ value: text(payload.value, "host request operation.payload.value", options.maxTextScalars) }) });
        }
        case "setAttribute": {
          const payload = record(input.payload, "host request operation.payload", ["name", "value"]);
          return Object.freeze({ kind, target, operation: input.operation, payload: Object.freeze({
            name: text(payload.name, "host request operation.payload.name", 256, false),
            value: text(payload.value, "host request operation.payload.value", options.maxTextScalars),
          }) });
        }
        case "appendChild": {
          const payload = record(input.payload, "host request operation.payload", ["child"]);
          return Object.freeze({ kind, target, operation: input.operation, payload: Object.freeze({ child: handle(payload.child, "host request operation.payload.child") }) });
        }
        case "remove":
        case "release":
          if (input.payload !== null) throw new HostProtocolError("host request operation.payload must be null for remove or release");
          return Object.freeze({ kind, target, operation: input.operation, payload: null });
        default: throw new HostProtocolError(`unsupported DOM operation ${String(input.operation)}`);
      }
    }
    default: throw new HostProtocolError(`host request operation.kind is unsupported: ${String(kind)}`);
  }
}

function parseJson(value: string, options: RequiredLimits, label: string): unknown {
  if (scalarLength(value, label) > options.maxJsonChars) {
    throw new HostProtocolError(`${label} exceeds ${options.maxJsonChars} Unicode scalar values`);
  }
  try {
    return parseStrictJson(value);
  } catch (error) {
    if (error instanceof StrictJsonError) throw new HostProtocolError(`${label} ${error.message}`, error);
    throw new HostProtocolError(`${label} is not valid JSON`, error);
  }
}

export function decodeHostRequest(value: unknown, optionsInput: HostProtocolLimits = {}): HostRequestWire {
  const options = resolveLimits(optionsInput);
  const decoded = typeof value === "string" ? parseJson(value, options, "host request") : value;
  const input = record(decoded, "host request", ["version", "requestId", "scope", "operation"]);
  if (input.version !== HOST_PROTOCOL_VERSION) throw new HostProtocolError(`unsupported host protocol version ${String(input.version)}`);
  parseUInt64(input.requestId, "host request.requestId");
  return Object.freeze({ version: HOST_PROTOCOL_VERSION, requestId: input.requestId as string, scope: handle(input.scope, "host request.scope"), operation: decodeOperation(input.operation, options) });
}

function fetchResponse(value: unknown, options: RequiredLimits): HostFetchResponseWire {
  const input = record(value, "host completion fetch response", ["url", "status", "statusText", "headers", "body"]);
  if (!Number.isInteger(input.status) || (input.status as number) < 100 || (input.status as number) > 999) {
    throw new HostProtocolError("host completion fetch response.status must be a three-digit HTTP status");
  }
  const body = text(input.body, "host completion fetch response.body", Math.ceil(options.maxBinaryBytes * 4 / 3));
  decodeBase64Url(body, "host completion fetch response.body", options.maxBinaryBytes);
  return Object.freeze({
    url: text(input.url, "host completion fetch response.url", options.maxTextScalars),
    status: input.status as number,
    statusText: (() => {
      const value = text(input.statusText, "host completion fetch response.statusText", 1024);
      if (!/^[\t\x20-\x7e]*$/.test(value)) {
        throw new HostProtocolError("host completion fetch response.statusText is not a valid HTTP reason phrase");
      }
      return value;
    })(),
    headers: decodeHeaderArray(input.headers, "host completion fetch response.headers", options),
    body,
  });
}

function decodeHostValue(value: unknown, options: RequiredLimits): HostValueWire {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HostProtocolError("host completion value must be an object");
  const kind = (value as Record<string, unknown>).kind;
  switch (kind) {
    case "unit": record(value, "host completion value", ["kind"]); return Object.freeze({ kind });
    case "text": {
      const input = record(value, "host completion value", ["kind", "value"]);
      return Object.freeze({ kind, value: text(input.value, "host completion value.value", options.maxTextScalars) });
    }
    case "bytes": {
      const input = record(value, "host completion value", ["kind", "value"]);
      const body = text(input.value, "host completion value.value", Math.ceil(options.maxBinaryBytes * 4 / 3));
      decodeBase64Url(body, "host completion value.value", options.maxBinaryBytes);
      return Object.freeze({ kind, value: body });
    }
    case "timestamp": {
      const input = record(value, "host completion value", ["kind", "nanoseconds"]);
      parseUInt64(input.nanoseconds, "host completion value.nanoseconds");
      return Object.freeze({ kind, nanoseconds: input.nanoseconds as string });
    }
    case "fetchResponse": {
      const input = record(value, "host completion value", ["kind", "value"]);
      return Object.freeze({ kind, value: fetchResponse(input.value, options) });
    }
    case "handle": {
      const input = record(value, "host completion value", ["kind", "value"]);
      return Object.freeze({ kind, value: handle(input.value, "host completion value.value") });
    }
    default: throw new HostProtocolError(`host completion value.kind is unsupported: ${String(kind)}`);
  }
}

export function decodeHostCompletion(value: unknown, optionsInput: HostProtocolLimits = {}): HostCompletionWire {
  const options = resolveLimits(optionsInput);
  const decoded = typeof value === "string" ? parseJson(value, options, "host completion") : value;
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) throw new HostProtocolError("host completion must be an object");
  const kind = (decoded as Record<string, unknown>).kind;
  if (kind === "success") {
    const input = record(decoded, "host completion", ["version", "requestId", "kind", "value"]);
    if (input.version !== HOST_PROTOCOL_VERSION) throw new HostProtocolError(`unsupported host protocol version ${String(input.version)}`);
    parseUInt64(input.requestId, "host completion.requestId");
    return Object.freeze({ version: HOST_PROTOCOL_VERSION, requestId: input.requestId as string, kind, value: decodeHostValue(input.value, options) });
  }
  if (kind === "failure") {
    const input = record(decoded, "host completion", ["version", "requestId", "kind", "error"]);
    if (input.version !== HOST_PROTOCOL_VERSION) throw new HostProtocolError(`unsupported host protocol version ${String(input.version)}`);
    parseUInt64(input.requestId, "host completion.requestId");
    const error = record(input.error, "host completion.error", ["code", "message"]);
    return Object.freeze({
      version: HOST_PROTOCOL_VERSION,
      requestId: input.requestId as string,
      kind,
      error: Object.freeze({
        code: choice(error.code, "host completion.error.code", hostErrorCodes),
        message: text(error.message, "host completion.error.message", options.maxTextScalars),
      }),
    });
  }
  throw new HostProtocolError(`host completion.kind is unsupported: ${String(kind)}`);
}

export function encodeHostRequest(value: HostRequestWire, options: HostProtocolLimits = {}): string {
  const encoded = JSON.stringify(decodeHostRequest(value, options));
  const maximum = resolveLimits(options).maxJsonChars;
  if (scalarLength(encoded, "host request") > maximum) {
    throw new HostProtocolError(`host request exceeds ${maximum} Unicode scalar values`);
  }
  return encoded;
}

export function encodeHostCompletion(value: HostCompletionWire, options: HostProtocolLimits = {}): string {
  const encoded = JSON.stringify(decodeHostCompletion(value, options));
  const maximum = resolveLimits(options).maxJsonChars;
  if (scalarLength(encoded, "host completion") > maximum) {
    throw new HostProtocolError(`host completion exceeds ${maximum} Unicode scalar values`);
  }
  return encoded;
}

export function tryReadRequestId(value: unknown, maxJsonChars = DEFAULT_HOST_JSON_LIMIT): string | undefined {
  let candidate = value;
  if (typeof value === "string") {
    try {
      if (scalarLength(value, "host request") > maxJsonChars) return undefined;
      candidate = parseStrictJson(value);
    } catch { return undefined; }
  }
  if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
  const requestId = (candidate as Record<string, unknown>).requestId;
  try {
    parseUInt64(requestId, "host request.requestId");
    return requestId as string;
  } catch {
    return undefined;
  }
}
