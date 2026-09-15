import type { OpaqueHandle } from "./handles.mjs";
import { decodeHostRequest, parseUInt64 } from "./host-protocol.mjs";
import type { HostCompletionWire, HostRequestWire } from "./host-protocol.mjs";
import { parseStrictJson } from "./strict-json.mjs";

export const APPLICATION_PROTOCOL_VERSION = 2 as const;
export const DEFAULT_APPLICATION_JSON_LIMIT = 16 * 1024 * 1024;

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
}

export interface ApplicationSubscriptionWire {
  readonly bindingId: string;
  readonly generation: string;
  readonly key: string;
  readonly selector: string;
  readonly eventType: string;
  readonly resourceScope: string | null;
  readonly options: ApplicationEventOptionsWire;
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

export type ApplicationResponse<View = unknown, Output = unknown> =
  | ApplicationFrame<View, Output>
  | ApplicationReleased
  | ApplicationDisposed
  | ApplicationRemoteError;

export interface ApplicationProtocolLimits {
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
  const input = record(value, label, ["capture", "passive", "once", "preventDefault", "stopPropagation"]);
  const result = Object.freeze({
    capture: bool(input.capture, `${label}.capture`),
    passive: bool(input.passive, `${label}.passive`),
    once: bool(input.once, `${label}.once`),
    preventDefault: bool(input.preventDefault, `${label}.preventDefault`),
    stopPropagation: bool(input.stopPropagation, `${label}.stopPropagation`),
  });
  if (result.passive && result.preventDefault) {
    throw new ApplicationProtocolError("malformed", `${label} cannot be passive and preventDefault`);
  }
  return result;
}

function subscription(value: unknown, label: string): ApplicationSubscriptionWire {
  const input = record(value, label, ["bindingId", "generation", "key", "selector", "eventType", "resourceScope", "options"]);
  return Object.freeze({
    bindingId: uint64(input.bindingId, `${label}.bindingId`),
    generation: uint64(input.generation, `${label}.generation`),
    key: text(input.key, `${label}.key`, 256, false),
    selector: text(input.selector, `${label}.selector`, 4096, false),
    eventType: text(input.eventType, `${label}.eventType`, 128, false),
    resourceScope: input.resourceScope === null ? null : text(input.resourceScope, `${label}.resourceScope`, 256, false),
    options: eventOptions(input.options, `${label}.options`),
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
    const decoded = decodeHostRequest(request);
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
    view: input.view as View,
    resourceScopes: declaredScopes,
    effects,
    cancellations: stringArray(input.cancellations, "application frame.cancellations", resolved.maxEffects),
    subscriptions,
    outputs: Object.freeze([...input.outputs]) as readonly Output[],
  });
}

function encode(kind: string, session: string, fields: Record<string, unknown> = {}): string {
  if (typeof session !== "string" || session.length === 0 || session.length > 256) {
    throw new TypeError("application session must contain between 1 and 256 characters");
  }
  const result = JSON.stringify({ version: APPLICATION_PROTOCOL_VERSION, kind, session, ...fields });
  if (result === undefined) throw new TypeError("application command is not JSON serializable");
  return result;
}

export function encodeInitializeCommand(session: string, scope: OpaqueHandle, payload: unknown): string {
  return encode("initialize", session, { scope, payload });
}

export function encodeDispatchCommand(session: string, payload: unknown): string {
  return encode("dispatch", session, { payload });
}

export function encodeEventCommand(
  session: string,
  bindingId: string,
  generation: string,
  payload: unknown,
): string {
  parseUInt64(bindingId, "bindingId");
  parseUInt64(generation, "generation");
  return encode("event", session, { bindingId, generation, payload });
}

export function encodeCompletionCommand(session: string, completion: HostCompletionWire): string {
  return encode("complete", session, { completion });
}

export function encodeDisposeCommand(session: string): string { return encode("dispose", session); }

export function encodeReleaseCommand(session: string, bindingIds: readonly string[]): string {
  const seen = new Set<string>();
  const encoded = bindingIds.map((value, index) => {
    const bindingId = parseUInt64(value, `bindingIds[${index}]`).toString();
    if (seen.has(bindingId)) throw new TypeError(`bindingIds contains duplicate ID ${bindingId}`);
    seen.add(bindingId);
    return bindingId;
  });
  return encode("release", session, { bindingIds: encoded });
}
