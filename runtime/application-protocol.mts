import {restorePacketValue} from "./packet.mjs";
import {eventReads} from "./event-snapshot.mjs";
import type {EventRead} from "./event-snapshot.mjs";
import type { SubscriptionSource } from "./subscriptions.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import { decodeHostCompletion, decodeHostRequest, parseUInt64, stringifyText } from "./host-protocol.mjs";
import type { HostCompletionWire, HostFailureWire, HostRequestWire } from "./host-protocol.mjs";
import { parseStrictJson } from "./strict-json.mjs";

export const APPLICATION_PROTOCOL_VERSION = 2 as const;
export const DEFAULT_APPLICATION_JSON_LIMIT = 16 * 1024 * 1024;
/** The dispatcher rejected the input before processing the command. */
export const APPLICATION_INPUT_LIMIT = "input-limit";
/** The error frame exceeded the output budget. The command may have consumed state. */
export const APPLICATION_FRAME_LIMIT = "frame-limit";

export class ApplicationProtocolError extends Error {
  readonly code: "malformed" | "remote";

  constructor(code: ApplicationProtocolError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ApplicationProtocolError";
    this.code = code;
  }
}

export interface ApplicationEventOptionsWire {
  readonly capture: boolean;
  readonly passive: boolean;
  readonly once: boolean;
  readonly preventDefault: boolean;
  readonly stopPropagation: boolean;
  readonly reads?: readonly EventRead[];
}

export interface ApplicationSubscriptionWire {
  readonly bindingId: string;
  readonly generation: string;
  readonly key: string;
  readonly source: SubscriptionSource;
  readonly resourceScope: string | null;
}

export interface ApplicationResourceScopeWire {
  readonly key: string;
  readonly parent: string | null;
}

export interface ApplicationEffectWire extends HostRequestWire {
  readonly resourceScope: string | null;
}

export interface ApplicationFrame<View = unknown, Output = unknown> {
  readonly version: typeof APPLICATION_PROTOCOL_VERSION;
  readonly kind: "frame";
  readonly session: string;
  readonly revision: string;
  readonly generation: string;
  readonly view: View;
  readonly resourceScopes: readonly ApplicationResourceScopeWire[];
  readonly effects: readonly ApplicationEffectWire[];
  readonly cancellations: readonly string[];
  readonly subscriptions: readonly ApplicationSubscriptionWire[];
  readonly outputs: readonly Output[];
}

export interface ApplicationDisposed {
  readonly version: typeof APPLICATION_PROTOCOL_VERSION;
  readonly kind: "disposed";
  readonly session: string;
  readonly cancellations: readonly string[];
}

export interface ApplicationReleased {
  readonly version: typeof APPLICATION_PROTOCOL_VERSION;
  readonly kind: "released";
  readonly session: string;
}

export interface ApplicationRemoteError {
  readonly version: typeof APPLICATION_PROTOCOL_VERSION;
  readonly kind: "error";
  readonly code: string;
  readonly message: string;
}

export interface ApplicationQueryResult {
  readonly version: typeof APPLICATION_PROTOCOL_VERSION;
  readonly kind: "query";
  readonly session: string;
  readonly payload: unknown;
}

export interface ApplicationControlResult {
  readonly version: typeof APPLICATION_PROTOCOL_VERSION;
  readonly kind: "control";
  readonly session: string;
  readonly payload: unknown;
}

export type ApplicationResponse<View = unknown, Output = unknown> =
  | ApplicationFrame<View, Output>
  | ApplicationReleased
  | ApplicationDisposed
  | ApplicationQueryResult
  | ApplicationControlResult
  | ApplicationRemoteError;

export interface ApplicationProtocolLimits {
  readonly attachments?: readonly Uint8Array[];
  readonly maxJsonChars?: number;
  readonly maxSubscriptions?: number;
  readonly maxResourceScopes?: number;
  readonly maxEffects?: number;
  readonly maxOutputs?: number;
}

interface RequiredLimits {
  readonly maxJsonChars: number;
  readonly maxSubscriptions: number;
  readonly maxResourceScopes: number;
  readonly maxEffects: number;
  readonly maxOutputs: number;
}

function positive(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return result;
}

function limits(options: ApplicationProtocolLimits): RequiredLimits {
  return {
    maxJsonChars: positive(options.maxJsonChars, DEFAULT_APPLICATION_JSON_LIMIT, "maxJsonChars"),
    maxSubscriptions: positive(options.maxSubscriptions, 4096, "maxSubscriptions"),
    maxResourceScopes: positive(options.maxResourceScopes, 4096, "maxResourceScopes"),
    maxEffects: positive(options.maxEffects, 1024, "maxEffects"),
    maxOutputs: positive(options.maxOutputs, 1024, "maxOutputs"),
  };
}

function record(value: unknown, label: string, fields: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApplicationProtocolError("malformed", `${label} must be an object`);
  }
  const result = value as Record<string, unknown>;
  const allowed = new Set(fields);
  for (const name of Object.keys(result)) {
    if (!allowed.has(name)) throw new ApplicationProtocolError("malformed", `${label} contains unknown field ${name}`);
  }
  for (const name of fields) {
    if (!Object.hasOwn(result, name)) throw new ApplicationProtocolError("malformed", `${label}.${name} is required`);
  }
  return result;
}

function text(value: unknown, label: string, maximum: number, allowEmpty = true): string {
  if (typeof value !== "string" || value.length > maximum || (!allowEmpty && value.length === 0)) {
    throw new ApplicationProtocolError("malformed", `${label} has an invalid string value`);
  }
  return value;
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ApplicationProtocolError("malformed", `${label} must be boolean`);
  return value;
}

function uint64(value: unknown, label: string): string {
  try { return parseUInt64(value, label).toString(); }
  catch (cause) { throw new ApplicationProtocolError("malformed", `${label} must be a UInt64 decimal string`, { cause }); }
}

function stringArray(value: unknown, label: string, maximum: number): readonly string[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new ApplicationProtocolError("malformed", `${label} exceeds ${maximum} entries`);
  }
  const seen = new Set<string>();
  return Object.freeze(value.map((item, index) => {
    const id = uint64(item, `${label}[${index}]`);
    if (seen.has(id)) throw new ApplicationProtocolError("malformed", `${label} contains duplicate ID ${id}`);
    seen.add(id);
    return id;
  }));
}

function eventOptions(value: unknown, label: string): ApplicationEventOptionsWire {
  const hasReads = value !== null && typeof value === "object" && "reads" in value;
  const input = record(value, label, ["capture", "passive", "once", "preventDefault", "stopPropagation", ...(hasReads ? ["reads"] : [])]);
  let reads: readonly EventRead[] | undefined;
  if (hasReads) {
    try { reads = eventReads(input.reads); }
    catch (cause) { throw new ApplicationProtocolError("malformed", "Invalid event property reads", {cause}); }
  }
  const result = Object.freeze({
    capture: bool(input.capture, `${label}.capture`),
    passive: bool(input.passive, `${label}.passive`),
    once: bool(input.once, `${label}.once`),
    preventDefault: bool(input.preventDefault, `${label}.preventDefault`),
    stopPropagation: bool(input.stopPropagation, `${label}.stopPropagation`),
    ...(reads === undefined ? {} : {reads}),
  });
  if (result.passive && result.preventDefault) {
    throw new ApplicationProtocolError("malformed", `${label} cannot be passive and preventDefault`);
  }
  return result;
}

function subscriptionSource(value: unknown, label: string): SubscriptionSource {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ApplicationProtocolError("malformed", `${label} must be an object`);
  const kind = (value as {kind?: unknown}).kind;
  switch (kind) {
    case "dom": {
      const source = record(value, label, ["kind", "selector", "eventType", "options"]);
      return Object.freeze({kind, selector: text(source.selector, label, 4096, false), eventType: text(source.eventType, label, 128, false), options: eventOptions(source.options, label)});
    }
    case "mediaQuery": {
      const source = record(value, label, ["kind", "query"]);
      return Object.freeze({kind, query: text(source.query, label, 4096, false)});
    }
    case "resize": {
      const source = record(value, label, ["kind", "selector", "box"]);
      if (source.box !== "content-box" && source.box !== "border-box" && source.box !== "device-pixel-content-box") throw new ApplicationProtocolError("malformed", `${label}.box is unsupported`);
      return Object.freeze({kind, selector: text(source.selector, label, 4096, false), box: source.box});
    }
    case "intersection": {
      const source = record(value, label, ["kind", "selector", "rootSelector", "rootMargin", "thresholds"]);
      if (!Array.isArray(source.thresholds) || source.thresholds.length > 1024 || source.thresholds.some(value => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) throw new ApplicationProtocolError("malformed", `${label}.thresholds must be numbers between zero and one`);
      return Object.freeze({kind, selector: text(source.selector, label, 4096, false), rootSelector: source.rootSelector === null ? null : text(source.rootSelector, label, 4096, false), rootMargin: text(source.rootMargin, label, 4096), thresholds: Object.freeze([...source.thresholds])});
    }
    case "webSocket": {
      const source = record(value, label, ["kind", "url", "protocols"]);
      if (!Array.isArray(source.protocols) || source.protocols.length > 128) throw new ApplicationProtocolError("malformed", `${label}.protocols is invalid`);
      const protocols = source.protocols.map(value => text(value, label, 256, false));
      if (new Set(protocols).size !== protocols.length) throw new ApplicationProtocolError("malformed", `${label}.protocols contains duplicates`);
      return Object.freeze({kind, url: text(source.url, label, 8192, false), protocols: Object.freeze(protocols)});
    }
    case "extension": {
      const source = record(value, label, ["kind", "name", "payload"]);
      const name = text(source.name, label, 128, false);
      if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(name)) throw new ApplicationProtocolError("malformed", `${label}.name is invalid`);
      return Object.freeze({kind, name, payload: text(source.payload, label, 1024 * 1024)});
    }
    default: throw new ApplicationProtocolError("malformed", `${label}.kind is unsupported`);
  }
}

function subscription(value: unknown, label: string): ApplicationSubscriptionWire {
  const input = record(value, label, ["bindingId", "generation", "key", "source", "resourceScope"]);
  return Object.freeze({
    bindingId: uint64(input.bindingId, `${label}.bindingId`),
    generation: uint64(input.generation, `${label}.generation`),
    key: text(input.key, `${label}.key`, 256, false),
    source: subscriptionSource(input.source, `${label}.source`),
    resourceScope: input.resourceScope === null ? null : text(input.resourceScope, `${label}.resourceScope`, 256, false),
  });
}

function resourceScopes(value: unknown, maximum: number): readonly ApplicationResourceScopeWire[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new ApplicationProtocolError("malformed", `application frame.resourceScopes exceeds ${maximum} entries`);
  }
  const byKey = new Map<string, ApplicationResourceScopeWire>();
  for (const [index, entry] of value.entries()) {
    const label = `application frame.resourceScopes[${index}]`;
    const input = record(entry, label, ["key", "parent"]);
    const scope = Object.freeze({
      key: text(input.key, `${label}.key`, 256, false),
      parent: input.parent === null ? null : text(input.parent, `${label}.parent`, 256, false),
    });
    if (byKey.has(scope.key)) throw new ApplicationProtocolError("malformed", `duplicate resource scope ${scope.key}`);
    byKey.set(scope.key, scope);
  }
  const checked = new Set<string>();
  for (const scope of byKey.values()) {
    let current: string | null = scope.key;
    const path = new Set<string>();
    while (current !== null && !checked.has(current)) {
      if (path.has(current)) throw new ApplicationProtocolError("malformed", `resource scope ${current} has a parent cycle`);
      path.add(current);
      const owner = byKey.get(current);
      if (owner === undefined) throw new ApplicationProtocolError("malformed", `unknown resource scope parent ${current}`);
      current = owner.parent;
    }
    for (const key of path) checked.add(key);
  }
  return Object.freeze([...byKey.values()]);
}

export function decodeApplicationResponse<View = unknown, Output = unknown>(
  source: string,
  options: ApplicationProtocolLimits = {},
): ApplicationResponse<View, Output> {
  const resolved = limits(options);
  if (source.length > resolved.maxJsonChars) {
    throw new ApplicationProtocolError("malformed", `application response exceeds ${resolved.maxJsonChars} characters`);
  }
  let parsed: unknown;
  try { parsed = parseStrictJson(source); }
  catch (cause) { throw new ApplicationProtocolError("malformed", "application response is not strict JSON", { cause }); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApplicationProtocolError("malformed", "application response must be an object");
  }
  const preliminary = parsed as Record<string, unknown>;
  if (preliminary.version !== APPLICATION_PROTOCOL_VERSION || typeof preliminary.kind !== "string") {
    throw new ApplicationProtocolError("malformed", "application response has an unsupported version or kind");
  }
  if (preliminary.kind === "error") {
    const input = record(parsed, "application error", ["version", "kind", "code", "message"]);
    return Object.freeze({
      version: APPLICATION_PROTOCOL_VERSION,
      kind: "error",
      code: text(input.code, "application error.code", 128, false),
      message: text(input.message, "application error.message", 1024 * 1024),
    });
  }
  if (preliminary.kind === "disposed") {
    const input = record(parsed, "application disposed response", ["version", "kind", "session", "cancellations"]);
    return Object.freeze({
      version: APPLICATION_PROTOCOL_VERSION,
      kind: "disposed",
      session: text(input.session, "application disposed response.session", 256, false),
      cancellations: stringArray(input.cancellations, "application disposed response.cancellations", resolved.maxEffects),
    });
  }
  if (preliminary.kind === "released") {
    const input = record(parsed, "application released response", ["version", "kind", "session"]);
    return Object.freeze({
      version: APPLICATION_PROTOCOL_VERSION,
      kind: "released",
      session: text(input.session, "application released response.session", 256, false),
    });
  }
  if (preliminary.kind === "query" || preliminary.kind === "control") {
    const input = record(parsed, "application query response", ["version", "kind", "session", "payload"]);
    if (options.attachments?.length) throw new ApplicationProtocolError("malformed", "application queries and controls do not return binary attachments");
    return Object.freeze({version: APPLICATION_PROTOCOL_VERSION, kind: preliminary.kind,
      session: text(input.session, "application query response.session", 256, false),
      payload: options.attachments === undefined ? input.payload : restorePacketValue(input.payload, options.attachments)});
  }
  if (preliminary.kind !== "frame") {
    throw new ApplicationProtocolError("malformed", `application response kind ${preliminary.kind} is unsupported`);
  }
  const input = record(parsed, "application frame", [
    "version", "kind", "session", "revision", "generation", "view",
    "resourceScopes", "effects", "cancellations", "subscriptions", "outputs",
  ]);
  if (!Array.isArray(input.effects) || input.effects.length > resolved.maxEffects) {
    throw new ApplicationProtocolError("malformed", `application frame.effects exceeds ${resolved.maxEffects} entries`);
  }
  if (!Array.isArray(input.subscriptions) || input.subscriptions.length > resolved.maxSubscriptions) {
    throw new ApplicationProtocolError("malformed", `application frame.subscriptions exceeds ${resolved.maxSubscriptions} entries`);
  }
  if (!Array.isArray(input.outputs) || input.outputs.length > resolved.maxOutputs) {
    throw new ApplicationProtocolError("malformed", `application frame.outputs exceeds ${resolved.maxOutputs} entries`);
  }
  const declaredScopes = resourceScopes(input.resourceScopes, resolved.maxResourceScopes);
  const scopeKeys = new Set(declaredScopes.map(scope => scope.key));
  const effectIds = new Set<string>();
  const effects = Object.freeze(input.effects.map((effect, index) => {
    const candidate = record(effect, `application frame.effects[${index}]`,
      ["version", "requestId", "scope", "operation", "resourceScope"]);
    const { resourceScope: scope, ...request } = candidate;
    const key = scope === null ? null : text(scope, `application frame.effects[${index}].resourceScope`, 256, false);
    if (key !== null && !scopeKeys.has(key)) {
      throw new ApplicationProtocolError("malformed", `effect refers to unknown resource scope ${key}`);
    }
    const decoded = decodeHostRequest(request, options.attachments === undefined ? {} : {attachments: options.attachments});
    if (effectIds.has(decoded.requestId)) {
      throw new ApplicationProtocolError("malformed", `application frame.effects contains duplicate request ${decoded.requestId}`);
    }
    effectIds.add(decoded.requestId);
    return Object.freeze({ ...decoded, resourceScope: key });
  }));
  const bindingIds = new Set<string>();
  const keys = new Set<string>();
  const subscriptions = Object.freeze(input.subscriptions.map((value, index) => {
    const decoded = subscription(value, `application frame.subscriptions[${index}]`);
    if (decoded.resourceScope !== null && !scopeKeys.has(decoded.resourceScope)) {
      throw new ApplicationProtocolError("malformed", `subscription refers to unknown resource scope ${decoded.resourceScope}`);
    }
    if (bindingIds.has(decoded.bindingId)) {
      throw new ApplicationProtocolError("malformed", `duplicate application binding ${decoded.bindingId}`);
    }
    if (keys.has(decoded.key)) {
      throw new ApplicationProtocolError("malformed", `duplicate application subscription key ${decoded.key}`);
    }
    bindingIds.add(decoded.bindingId);
    keys.add(decoded.key);
    return decoded;
  }));
  return Object.freeze({
    version: APPLICATION_PROTOCOL_VERSION,
    kind: "frame",
    session: text(input.session, "application frame.session", 256, false),
    revision: uint64(input.revision, "application frame.revision"),
    generation: uint64(input.generation, "application frame.generation"),
    view: (options.attachments === undefined ? input.view : restorePacketValue(input.view, options.attachments)) as View,
    resourceScopes: declaredScopes,
    effects,
    cancellations: stringArray(input.cancellations, "application frame.cancellations", resolved.maxEffects),
    subscriptions,
    outputs: Object.freeze(input.outputs.map(value => options.attachments === undefined ? value : restorePacketValue(value, options.attachments))) as readonly Output[],
  });
}

export type CommandEncoder<Encoded = string> = (value: unknown) => Encoded;
const textCommand = stringifyText;

function encode<Encoded>(kind: string, session: string, fields: Record<string, unknown>,
    serialize: CommandEncoder<Encoded>): Encoded {
  if (typeof session !== "string" || session.length === 0 || session.length > 256) {
    throw new TypeError("application session must contain between 1 and 256 characters");
  }
  return serialize({version: APPLICATION_PROTOCOL_VERSION, kind, session, ...fields});
}

export function encodeInitializeCommand<Encoded = string>(session: string, scope: OpaqueHandle, payload: unknown,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  return encode("initialize", session, {scope, payload}, serialize);
}
export function encodeDispatchCommand<Encoded = string>(session: string, payload: unknown,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  return encode("dispatch", session, {payload}, serialize);
}
export function encodeControlCommand<Encoded = string>(session: string, payload: unknown,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  return encode("control", session, {payload}, serialize);
}

export function encodeQueryCommand<Encoded = string>(session: string, payload: unknown,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  return encode("query", session, {payload}, serialize);
}
export function encodeEventCommand<Encoded = string>(session: string, bindingId: string, generation: string, payload: unknown,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  parseUInt64(bindingId, "bindingId");
  parseUInt64(generation, "generation");
  return encode("event", session, {bindingId, generation, payload}, serialize);
}
export function encodeCompletionCommand<Encoded = string>(session: string, completion: HostCompletionWire,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  return encode("complete", session, {completion}, serialize);
}
export function encodeCompletionLimitCommand<Encoded = string>(session: string, requestId: string,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  parseUInt64(requestId, "requestId");
  return encode("completeLimit", session, {requestId}, serialize);
}
export function encodeDisposeCommand<Encoded = string>(session: string,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  return encode("dispose", session, {}, serialize);
}
export function encodeReleaseCommand<Encoded = string>(session: string, bindingIds: readonly string[],
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  const seen = new Set<string>();
  const encoded = bindingIds.map((value, index) => {
    const bindingId = parseUInt64(value, `bindingIds[${index}]`).toString();
    if (seen.has(bindingId)) throw new TypeError(`bindingIds contains duplicate ID ${bindingId}`);
    seen.add(bindingId);
    return bindingId;
  });
  return encode("release", session, {bindingIds: encoded}, serialize);
}
export function encodeSubscriptionErrorCommand<Encoded = string>(session: string, bindingId: string, generation: string, error: HostFailureWire,
    serialize: CommandEncoder<Encoded> = textCommand as CommandEncoder<Encoded>): Encoded {
  parseUInt64(bindingId, "bindingId");
  parseUInt64(generation, "generation");
  const checked = decodeHostCompletion({version: 2, requestId: "0", kind: "failure", error});
  if (checked.kind !== "failure") throw new TypeError("subscription error must be a host failure");
  return encode("subscriptionError", session, {bindingId, generation, error: checked.error}, serialize);
}
