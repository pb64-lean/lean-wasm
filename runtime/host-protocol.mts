import { packetBytes } from "./packet.mjs";
import { HostProtocolError } from "./errors.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import { parseStrictJson, StrictJsonError } from "./strict-json.mjs";
import { isHostExtensionName } from "./manifest.mjs";
import {browserMember, eventValue as browserValue} from "./event-snapshot.mjs";
import {domSelection} from "./dom-access.mjs";
import type {DomAccess} from "./dom-access.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

export const HOST_PROTOCOL_VERSION = 2 as const;
export const DEFAULT_HOST_JSON_LIMIT = 16 * 1024 * 1024;
export const DEFAULT_HOST_BINARY_LIMIT = 8 * 1024 * 1024;

export type HostErrorCode = "malformed" | "unavailable" | "invalidHandle" | "disposed" | "cancelled" | "timeout" | "network" | "limit" | "hostException";
/** Fetch has no protocol-version selector; HTTP/1.1 is the wire-format sentinel for Std.Http. */
export type HttpVersionWire = "HTTP/1.1";
export type ConsoleLevelWire = "debug" | "info" | "warning" | "error";
export type StorageAreaWire = "session" | "local";
export type FetchCancellationWire = "abort";
export type FetchRetryModeWire = "never" | "read" | "keyed";
export type FetchCredentialsWire = "omit" | "same-origin" | "include";
export type FetchRedirectWire = "follow" | "error" | "manual";
export type FetchResponseTypeWire = "basic" | "cors" | "default" | "error" | "opaque" | "opaqueredirect";

export type HostFetchAuthenticationWire =
  | { readonly kind: "anonymous" }
  | { readonly kind: "required"; readonly permission: string };
export type HostFetchOriginPolicyWire =
  | { readonly kind: "same-origin" }
  | { readonly kind: "allowed"; readonly origins: readonly string[] }
  | { readonly kind: "any" };
export type HostFetchBodyWire =
  | { readonly kind: "buffered"; readonly bytes: Uint8Array }
  | { readonly kind: "stream"; readonly expectedBytes: string | null };
export interface HostFetchLimitsWire {
  readonly requestBytes: string;
  readonly responseBytes: string;
  readonly headerBytes: string;
}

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
  readonly body: HostFetchBodyWire;
  readonly authentication: HostFetchAuthenticationWire;
  readonly credentials: FetchCredentialsWire;
  readonly redirect: FetchRedirectWire;
  readonly originPolicy: HostFetchOriginPolicyWire;
  readonly limits: HostFetchLimitsWire;
  readonly policy?: HostFetchPolicyWire;
}

export type HostDomCallWire =
  | ({readonly kind: "domCall"; readonly target: OpaqueHandle} & DomAccess)
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "setText"; readonly payload: { readonly value: string } }
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "setAttribute"; readonly payload: { readonly name: string; readonly value: string } }
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "appendChild"; readonly payload: { readonly child: OpaqueHandle } }
  | { readonly kind: "domCall"; readonly target: OpaqueHandle; readonly operation: "remove" | "release"; readonly payload: null };

export type HostOperationWire =
  | { readonly kind: "compute"; readonly name: string; readonly payload: Uint8Array }
  | { readonly kind: "consoleWrite"; readonly level: ConsoleLevelWire; readonly message: string }
  | { readonly kind: "monotonicNanos" }
  | { readonly kind: "sleep"; readonly milliseconds: string }
  | { readonly kind: "fetch"; readonly request: HostFetchRequestWire }
  | { readonly kind: "fetchOpen"; readonly request: HostFetchRequestWire }
  | { readonly kind: "fetchWrite"; readonly transaction: OpaqueHandle; readonly chunk: Uint8Array }
  | { readonly kind: "fetchFinish"; readonly transaction: OpaqueHandle }
  | { readonly kind: "fetchRead"; readonly transaction: OpaqueHandle; readonly maximumBytes: string }
  | { readonly kind: "fetchClose"; readonly transaction: OpaqueHandle }
  | { readonly kind: "webSocketSend"; readonly socket: OpaqueHandle; readonly data: { readonly kind: "text"; readonly value: string } | { readonly kind: "bytes"; readonly value: Uint8Array } }
  | { readonly kind: "webSocketClose"; readonly socket: OpaqueHandle; readonly code: number; readonly reason: string }
  | { readonly kind: "storageGet"; readonly area: StorageAreaWire; readonly key: string }
  | { readonly kind: "storageSet"; readonly area: StorageAreaWire; readonly key: string; readonly value: string }
  | { readonly kind: "storageRemove"; readonly area: StorageAreaWire; readonly key: string }
  | { readonly kind: "randomBytes"; readonly count: string }
  | { readonly kind: "workerCall"; readonly worker: OpaqueHandle; readonly payload: Uint8Array }
  | { readonly kind: "readFile"; readonly path: string }
  | { readonly kind: "writeFile"; readonly path: string; readonly contents: Uint8Array }
  | { readonly kind: "removeFile"; readonly path: string }
  | { readonly kind: "fileRead"; readonly file: OpaqueHandle; readonly offset: string; readonly maximumBytes: string }
  | { readonly kind: "fileRelease"; readonly file: OpaqueHandle }
  | { readonly kind: "domQuery"; readonly selector: string }
  | { readonly kind: "domCreate"; readonly tagName: string }
  | { readonly kind: "extension"; readonly name: string; readonly payload: string }
  | { readonly kind: "extension"; readonly name: string; readonly payloadType: "bytes"; readonly payload: Uint8Array }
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
  readonly responseType: FetchResponseTypeWire;
  readonly headers: readonly HostHeaderWire[];
  readonly body: Uint8Array;
}

export type HostFetchResponseHeadWire = Omit<HostFetchResponseWire, "body">;

export type HostValueWire =
  | { readonly kind: "unit" }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "bytes"; readonly value: Uint8Array }
  | { readonly kind: "timestamp"; readonly nanoseconds: string }
  | { readonly kind: "fetchResponse"; readonly value: HostFetchResponseWire }
  | { readonly kind: "fetchResponseHead"; readonly value: HostFetchResponseHeadWire }
  | { readonly kind: "handle"; readonly value: OpaqueHandle };

export interface HostFailureWire { readonly code: HostErrorCode; readonly message: string; }
export type HostCompletionWire =
  | { readonly version: typeof HOST_PROTOCOL_VERSION; readonly requestId: string; readonly kind: "success"; readonly value: HostValueWire }
  | { readonly version: typeof HOST_PROTOCOL_VERSION; readonly requestId: string; readonly kind: "failure"; readonly error: HostFailureWire };

export interface HostProtocolLimits {
  readonly attachments?: readonly Uint8Array[];
  /** Maximum JSON document length in Unicode scalar values. */
  readonly maxJsonChars?: number;
  readonly maxBinaryBytes?: number;
  readonly maxTextScalars?: number;
  readonly maxHeaders?: number;
}

interface RequiredLimits {
  readonly attachments?: readonly Uint8Array[];
  readonly maxJsonChars: number;
  readonly maxBinaryBytes: number;
  readonly maxTextScalars: number;
  readonly maxHeaders: number;
}

const u64Maximum = (1n << 64n) - 1n;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const base64Values = new Map([...base64Alphabet].map((character, index) => [character, index]));
const hostErrorCodes = new Set<HostErrorCode>(["malformed", "unavailable", "invalidHandle", "disposed", "cancelled", "timeout", "network", "limit", "hostException"]);
const httpVersions = new Set<HttpVersionWire>(["HTTP/1.1"]);
const consoleLevels = new Set<ConsoleLevelWire>(["debug", "info", "warning", "error"]);
const storageAreas = new Set<StorageAreaWire>(["session", "local"]);
const fetchCancellations = new Set<FetchCancellationWire>(["abort"]);
const fetchRetryModes = new Set<FetchRetryModeWire>(["never", "read", "keyed"]);
const fetchCredentials = new Set<FetchCredentialsWire>(["omit", "same-origin", "include"]);
const fetchRedirects = new Set<FetchRedirectWire>(["follow", "error", "manual"]);
const fetchResponseTypes = new Set<FetchResponseTypeWire>(["basic", "cors", "default", "error", "opaque", "opaqueredirect"]);

export function isHostErrorCode(value: unknown): value is HostErrorCode {
  return typeof value === "string" && hostErrorCodes.has(value as HostErrorCode);
}

function positive(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) throw new RangeError(`${label} must be a positive safe integer`);
  return result;
}

function resolveLimits(options: HostProtocolLimits): RequiredLimits {
  return {
    ...(options.attachments === undefined ? {} : {attachments: options.attachments}),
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
  if (!isUint8Array(bytes)) throw new TypeError("bytes must be a Uint8Array");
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
  const headers: HostHeaderWire[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new HostProtocolError(`${label}[${i}] is required`);
    headers.push(header(value[i], `${label}[${i}]`, options.maxTextScalars));
  }
  return Object.freeze(headers);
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
  const keys = headers.filter(header => header.name.toLowerCase() === "idempotency-key");
  if (retry === "never" && attempts !== 1) {
    throw new HostProtocolError(`${label} without retry requires exactly one attempt`);
  }
  if (retry === "read" && !readMethod) {
    throw new HostProtocolError(`${label}.retry read requires GET, HEAD, or OPTIONS`);
  }
  if (retry === "keyed" && (readMethod || keys.length !== 1 || !/^[A-Za-z0-9_.-]{1,128}$/.test(keys[0]!.value))) {
    throw new HostProtocolError(`${label}.retry keyed requires a non-read method and exactly one valid Idempotency-Key`);
  }
  return Object.freeze({ timeoutMs: timeoutMs.toString(), cancellation, retry, attempts });
}

function positiveSafeDecimal(value: unknown, label: string): string {
  const parsed = parseDecimal(value, label, BigInt(Number.MAX_SAFE_INTEGER));
  if (parsed === 0n) throw new HostProtocolError(`${label} must be positive`);
  return parsed.toString();
}

function fetchAuthentication(value: unknown): HostFetchAuthenticationWire {
  const label = "host request operation.request.authentication";
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HostProtocolError(`${label} must be an object`);
  }
  const kind = (value as Record<string, unknown>).kind;
  if (kind === "anonymous") {
    record(value, label, ["kind"]);
    return Object.freeze({ kind });
  }
  if (kind === "required") {
    const input = record(value, label, ["kind", "permission"]);
    return Object.freeze({ kind, permission: text(input.permission, `${label}.permission`, 1024, false) });
  }
  throw new HostProtocolError(`${label}.kind has unsupported value ${String(kind)}`);
}

function fetchOriginPolicy(value: unknown, options: RequiredLimits): HostFetchOriginPolicyWire {
  const label = "host request operation.request.originPolicy";
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HostProtocolError(`${label} must be an object`);
  }
  const kind = (value as Record<string, unknown>).kind;
  if (kind === "same-origin" || kind === "any") {
    record(value, label, ["kind"]);
    return Object.freeze({ kind });
  }
  if (kind === "allowed") {
    const input = record(value, label, ["kind", "origins"]);
    if (!Array.isArray(input.origins) || input.origins.length === 0 || input.origins.length > 64) {
      throw new HostProtocolError(`${label}.origins must contain between 1 and 64 origins`);
    }
    const origins: string[] = [];
    for (let i = 0; i < input.origins.length; i++) {
      if (!Object.hasOwn(input.origins, i)) throw new HostProtocolError(`${label}.origins[${i}] is required`);
      origins.push(text(input.origins[i], `${label}.origins[${i}]`, options.maxTextScalars, false));
    }
    if (new Set(origins).size !== origins.length) throw new HostProtocolError(`${label}.origins contains a duplicate`);
    return Object.freeze({ kind, origins: Object.freeze(origins) });
  }
  throw new HostProtocolError(`${label}.kind has unsupported value ${String(kind)}`);
}

function fetchBody(value: unknown, options: RequiredLimits): HostFetchBodyWire {
  const label = "host request operation.request.body";
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HostProtocolError(`${label} must be an object`);
  }
  const kind = (value as Record<string, unknown>).kind;
  if (kind === "buffered") {
    const input = record(value, label, ["kind", "bytes"]);
    const bytes = binaryValue(input.bytes, `${label}.bytes`, options);
    return Object.freeze({ kind, bytes });
  }
  if (kind === "stream") {
    const input = record(value, label, ["kind", "expectedBytes"]);
    const expectedBytes = input.expectedBytes === null
      ? null
      : parseDecimal(input.expectedBytes, `${label}.expectedBytes`, BigInt(Number.MAX_SAFE_INTEGER)).toString();
    return Object.freeze({ kind, expectedBytes });
  }
  throw new HostProtocolError(`${label}.kind has unsupported value ${String(kind)}`);
}

function fetchRequest(value: unknown, options: RequiredLimits): HostFetchRequestWire {
  const label = "host request operation.request";
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HostProtocolError(`${label} must be an object`);
  const hasPolicy = Object.hasOwn(value, "policy");
  const fields = ["url", "method", "version", "headers", "body", "authentication", "credentials", "redirect", "originPolicy", "limits"];
  const input = record(value, label, hasPolicy ? [...fields, "policy"] : fields);
  const inputMethod = text(input.method, "host request operation.request.method", 32, false);
  const method = ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"].includes(inputMethod.toUpperCase())
    ? inputMethod.toUpperCase() : inputMethod;
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)) throw new HostProtocolError("host request operation.request.method is not an HTTP token");
  const headers = decodeHeaderArray(input.headers, "host request operation.request.headers", options);
  const limitsInput = record(input.limits, `${label}.limits`, ["requestBytes", "responseBytes", "headerBytes"]);
  const limits = Object.freeze({
    requestBytes: positiveSafeDecimal(limitsInput.requestBytes, `${label}.limits.requestBytes`),
    responseBytes: positiveSafeDecimal(limitsInput.responseBytes, `${label}.limits.responseBytes`),
    headerBytes: positiveSafeDecimal(limitsInput.headerBytes, `${label}.limits.headerBytes`),
  });
  const body = fetchBody(input.body, options);
  if (body.kind === "buffered" && BigInt(body.bytes.byteLength) > BigInt(limits.requestBytes)) {
    throw new HostProtocolError(`${label}.body exceeds the request byte limit`);
  }
  if (body.kind === "stream" && body.expectedBytes !== null && BigInt(body.expectedBytes) > BigInt(limits.requestBytes)) {
    throw new HostProtocolError(`${label}.body expected length exceeds the request byte limit`);
  }
  const credentials = choice(input.credentials, `${label}.credentials`, fetchCredentials);
  const redirect = choice(input.redirect, `${label}.redirect`, fetchRedirects);
  const originPolicy = fetchOriginPolicy(input.originPolicy, options);
  if (originPolicy.kind !== "any" && redirect === "follow") {
    throw new HostProtocolError(`${label}.redirect follow requires an unrestricted origin policy`);
  }
  return Object.freeze({
    url: text(input.url, "host request operation.request.url", options.maxTextScalars, false),
    method,
    version: choice(input.version, "host request operation.request.version", httpVersions),
    headers,
    body,
    authentication: fetchAuthentication(input.authentication),
    credentials,
    redirect,
    originPolicy,
    limits,
    ...(hasPolicy ? { policy: fetchPolicy(input.policy, method, headers) } : {}),
  });
}

function decodeOperation(value: unknown, options: RequiredLimits): HostOperationWire {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HostProtocolError("host request operation must be an object");
  const kind = (value as Record<string, unknown>).kind;
  switch (kind) {
    case "compute": {
      const input = record(value, "host computation", ["kind", "name", "payload"]);
      const name = text(input.name, "host computation name", 128, false);
      if (!isHostExtensionName(name)) throw new HostProtocolError("invalid host computation name");
      return Object.freeze({kind, name, payload: binaryValue(input.payload, "computation input", options)});
    }
    case "extension": {
      const binary = "payloadType" in value;
      const input = record(value, "host request operation", binary ? ["kind", "name", "payloadType", "payload"] : ["kind", "name", "payload"]);
      const name = text(input.name, "host extension name", 128, false);
      if (!isHostExtensionName(name)) throw new HostProtocolError("invalid host extension name");
      if (binary) {
        if (input.payloadType !== "bytes") throw new HostProtocolError("host extension payloadType must be bytes");
        return Object.freeze({kind, name, payloadType: "bytes", payload: binaryValue(input.payload, "host extension payload", options)});
      }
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
    case "fetch":
    case "fetchOpen": {
      const input = record(value, "host request operation", ["kind", "request"]);
      const request = fetchRequest(input.request, options);
      if (kind === "fetch" && request.body.kind !== "buffered") {
        throw new HostProtocolError("buffered Fetch requires a buffered request body");
      }
      if (kind === "fetchOpen" && request.policy !== undefined &&
          (request.policy.retry !== "never" || request.policy.attempts !== 1)) {
        throw new HostProtocolError("Fetch transactions do not support replay retries");
      }
      return Object.freeze({ kind, request });
    }
    case "fetchWrite": {
      const input = record(value, "host request operation", ["kind", "transaction", "chunk"]);
      const chunk = binaryValue(input.chunk, "host request operation.chunk", options);
      return Object.freeze({ kind, transaction: handle(input.transaction, "host request operation.transaction"), chunk });
    }
    case "fetchFinish":
    case "fetchClose": {
      const input = record(value, "host request operation", ["kind", "transaction"]);
      return Object.freeze({ kind, transaction: handle(input.transaction, "host request operation.transaction") });
    }
    case "fetchRead": {
      const input = record(value, "host request operation", ["kind", "transaction", "maximumBytes"]);
      const maximumBytes = positiveSafeDecimal(input.maximumBytes, "host request operation.maximumBytes");
      if (BigInt(maximumBytes) > BigInt(options.maxBinaryBytes)) {
        throw new HostProtocolError(`host request operation.maximumBytes exceeds ${options.maxBinaryBytes}`);
      }
      return Object.freeze({ kind, transaction: handle(input.transaction, "host request operation.transaction"), maximumBytes });
    }
    case "webSocketSend": {
      const input = record(value, "host request operation", ["kind", "socket", "data"]);
      const data = record(input.data, "WebSocket data", ["kind", "value"]);
      if (data.kind !== "text" && data.kind !== "bytes") throw new HostProtocolError("WebSocket data kind is invalid");
      const payload = data.kind === "bytes"
        ? {kind: "bytes" as const, value: binaryValue(data.value, "WebSocket bytes", options)}
        : {kind: "text" as const, value: text(data.value, "WebSocket data", options.maxTextScalars)};
      return Object.freeze({kind, socket: handle(input.socket, "WebSocket handle"), data: Object.freeze(payload)});
    }
    case "webSocketClose": {
      const input = record(value, "host request operation", ["kind", "socket", "code", "reason"]);
      const code = uint32(input.code, "WebSocket close code");
      if (code !== 1000 && (code < 3000 || code > 4999)) throw new HostProtocolError("WebSocket close code is invalid");
      const reason = text(input.reason, "WebSocket close reason", 123);
      if (new TextEncoder().encode(reason).byteLength > 123) throw new HostProtocolError("WebSocket close reason exceeds 123 UTF-8 bytes");
      return Object.freeze({kind, socket: handle(input.socket, "WebSocket handle"), code, reason});
    }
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
      const payload = binaryValue(input.payload, "host request operation.payload", options);
      return Object.freeze({ kind, worker: handle(input.worker, "host request operation.worker"), payload });
    }
    case "readFile": { const input = record(value, "host request operation", ["kind", "path"]); return Object.freeze({ kind, path: text(input.path, "host request operation.path", 4096, false) }); }
    case "fileRead": {
      const input = record(value, "host request operation", ["kind", "file", "offset", "maximumBytes"]);
      const offset = parseUInt64(input.offset, "host request operation.offset").toString();
      const maximumBytes = parseUInt64(input.maximumBytes, "host request operation.maximumBytes").toString();
      if (BigInt(maximumBytes) > BigInt(options.maxBinaryBytes)) throw new HostProtocolError("File read exceeds its byte limit");
      return Object.freeze({ kind, file: handle(input.file, "host request operation.file"), offset, maximumBytes });
    }
    case "fileRelease": {
      const input = record(value, "host request operation", ["kind", "file"]);
      return Object.freeze({ kind, file: handle(input.file, "host request operation.file") });
    }
    case "writeFile": {
      const input = record(value, "host request operation", ["kind", "path", "contents"]);
      const contents = binaryValue(input.contents, "host request operation.contents", options);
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
        case "read": {
          const payload = record(input.payload, "DOM property read", ["name"]);
          return Object.freeze({kind, target, operation: input.operation, payload: Object.freeze({name: browserMember(text(payload.name, "DOM property", 256, false))})});
        }
        case "write":
        case "invoke": {
          const key = input.operation === "write" ? "value" : "arguments";
          const payload = record(input.payload, "DOM access", ["name", key]);
          const name = browserMember(text(payload.name, "DOM member", 256, false));
          const source = text(payload[key], "DOM arguments", options.maxTextScalars);
          const parsed = browserValue(parseStrictJson(source));
          if (input.operation === "invoke" && !Array.isArray(parsed)) throw new HostProtocolError("DOM method arguments must be an array");
          return input.operation === "write"
            ? Object.freeze({kind, target, operation: "write", payload: Object.freeze({name, value: source})})
            : Object.freeze({kind, target, operation: "invoke", payload: Object.freeze({name, arguments: source})});
        }
        case "getSelection":
          if (input.payload !== null) throw new HostProtocolError("DOM selection read payload must be null");
          return Object.freeze({kind, target, operation: input.operation, payload: null});
        case "setSelection":
          return Object.freeze({kind, target, operation: input.operation, payload: domSelection(input.payload)});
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

function fetchResponseHead(value: unknown, options: RequiredLimits, body: boolean): HostFetchResponseHeadWire {
  const label = body ? "host completion fetch response" : "host completion fetch response head";
  const input = record(value, label, body
    ? ["url", "status", "statusText", "responseType", "headers", "body"]
    : ["url", "status", "statusText", "responseType", "headers"]);
  const status = input.status;
  if (typeof status !== "number" || !Number.isInteger(status) || (status !== 0 && (status < 100 || status > 599))) {
    throw new HostProtocolError(`${label}.status must be zero or an HTTP status between 100 and 599`);
  }
  const responseType = choice(input.responseType, `${label}.responseType`, fetchResponseTypes);
  const filtered = responseType === "error" || responseType === "opaque" || responseType === "opaqueredirect";
  if ((status === 0) !== filtered) {
    throw new HostProtocolError(`${label}.status and responseType do not describe the same Fetch response visibility`);
  }
  const statusText = text(input.statusText, `${label}.statusText`, 1024);
  if (!/^[\t\x20-\x7e]*$/.test(statusText)) {
    throw new HostProtocolError(`${label}.statusText is not a valid HTTP reason phrase`);
  }
  const headers = decodeHeaderArray(input.headers, `${label}.headers`, options);
  if (filtered && (statusText !== "" || headers.length !== 0)) {
    throw new HostProtocolError(`${label} exposes metadata from a filtered Fetch response`);
  }
  return Object.freeze({
    url: text(input.url, `${label}.url`, options.maxTextScalars),
    status,
    statusText,
    responseType,
    headers,
  });
}

function fetchResponse(value: unknown, options: RequiredLimits): HostFetchResponseWire {
  const head = fetchResponseHead(value, options, true);
  const input = value as Record<string, unknown>;
  const body = binaryValue(input.body, "host completion fetch response.body", options);
  if ((head.responseType === "error" || head.responseType === "opaque" || head.responseType === "opaqueredirect") && body.byteLength !== 0) {
    throw new HostProtocolError("host completion filtered fetch response exposes a body");
  }
  return Object.freeze({ ...head, body });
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
      const body = binaryValue(input.value, "host completion value.value", options);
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
    case "fetchResponseHead": {
      const input = record(value, "host completion value", ["kind", "value"]);
      return Object.freeze({ kind, value: fetchResponseHead(input.value, options, false) });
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
  const encoded = stringifyText(decodeHostRequest(value, options));
  const maximum = resolveLimits(options).maxJsonChars;
  if (scalarLength(encoded, "host request") > maximum) {
    throw new HostProtocolError(`host request exceeds ${maximum} Unicode scalar values`);
  }
  return encoded;
}

export function encodeHostCompletion(value: HostCompletionWire, options: HostProtocolLimits = {}): string {
  const encoded = stringifyText(decodeHostCompletion(value, options));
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

function binaryValue(value: unknown, label: string, options: RequiredLimits): Uint8Array {
  if (options.attachments !== undefined) {
    try { return packetBytes(value, options.attachments, options.maxBinaryBytes); }
    catch (error) { throw new HostProtocolError(`${label} is not a valid packet byte field`, error); }
  }
  if (isUint8Array(value)) {
    if (value.byteLength > options.maxBinaryBytes) throw new HostProtocolError(`${label} exceeds its byte limit`);
    return value;
  }
  return decodeBase64Url(value, label, options.maxBinaryBytes);
}

/** Text-dispatcher compatibility encoding. New applications use binary packets. */
export function stringifyText(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, item: unknown) => isUint8Array(item) ? encodeBase64Url(item) : item);
  if (encoded === undefined) throw new TypeError("value is not JSON serializable");
  return encoded;
}
