import { WorkerProtocolError } from "./errors.mjs";

export const WORKER_PROTOCOL = "lean-wasm/worker/1" as const;
export const DEFAULT_WORKER_MESSAGE_LIMIT = 16 * 1024 * 1024;

export interface WorkerRequestMessage {
  readonly protocol: typeof WORKER_PROTOCOL;
  readonly kind: "request";
  readonly id: number;
  readonly method: string;
  readonly body: Uint8Array;
}

export interface WorkerCancelMessage {
  readonly protocol: typeof WORKER_PROTOCOL;
  readonly kind: "cancel";
  readonly id: number;
}

export interface WorkerSuccessMessage {
  readonly protocol: typeof WORKER_PROTOCOL;
  readonly kind: "response";
  readonly id: number;
  readonly ok: true;
  readonly body: Uint8Array;
}

export interface WorkerFailureMessage {
  readonly protocol: typeof WORKER_PROTOCOL;
  readonly kind: "response";
  readonly id: number;
  readonly ok: false;
  readonly error: {
    readonly code: string;
    readonly message: string;
  };
}

export type WorkerMessage = WorkerRequestMessage | WorkerCancelMessage | WorkerSuccessMessage | WorkerFailureMessage;

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkerProtocolError("invalid-message", "worker message must be an object");
  }
  return value as Record<string, unknown>;
}

export function isWorkerRequestId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function id(value: unknown): number {
  if (!isWorkerRequestId(value)) {
    throw new WorkerProtocolError("invalid-id", "worker request id must be a positive safe integer");
  }
  return value;
}

export function validateWorkerMethod(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9._/-]{0,127}$/.test(value)) {
    throw new WorkerProtocolError("invalid-method", "worker method contains unsupported characters");
  }
  return value;
}

// Read the intrinsic typed array tag across realms, ignoring any own Symbol.toStringTag.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);

export function isUint8Array(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && Reflect.get(typedArrayPrototype, Symbol.toStringTag, value) === "Uint8Array";
}

function bytes(value: unknown, limit: number, kind: "request" | "response"): Uint8Array {
  if (!isUint8Array(value)) throw new WorkerProtocolError("invalid-body", "worker message body must be a Uint8Array");
  if (value.byteLength > limit) throw new WorkerProtocolError(`${kind}-message-limit`, `worker ${kind} exceeds ${limit} bytes`);
  return value;
}

function errorPayload(value: unknown): WorkerFailureMessage["error"] {
  const payload = object(value);
  if (typeof payload.code !== "string" || payload.code.length === 0 || payload.code.length > 128) {
    throw new WorkerProtocolError("invalid-error", "worker error code is invalid");
  }
  if (typeof payload.message !== "string" || payload.message.length > 8192) {
    throw new WorkerProtocolError("invalid-error", "worker error message is invalid");
  }
  return Object.freeze({ code: payload.code, message: payload.message });
}

export function parseWorkerMessage(value: unknown, limit = DEFAULT_WORKER_MESSAGE_LIMIT): WorkerMessage | null {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("worker message limit must be a positive safe integer");
  const input = object(value);
  if (input.protocol !== WORKER_PROTOCOL) return null;
  const requestId = id(input.id);
  switch (input.kind) {
    case "request":
      return Object.freeze({ protocol: WORKER_PROTOCOL, kind: "request", id: requestId,
        method: validateWorkerMethod(input.method), body: bytes(input.body, limit, input.kind) });
    case "cancel":
      return Object.freeze({ protocol: WORKER_PROTOCOL, kind: "cancel", id: requestId });
    case "response":
      if (input.ok === true) {
        return Object.freeze({ protocol: WORKER_PROTOCOL, kind: "response", id: requestId, ok: true,
          body: bytes(input.body, limit, input.kind) });
      }
      if (input.ok === false) {
        return Object.freeze({ protocol: WORKER_PROTOCOL, kind: "response", id: requestId, ok: false,
          error: errorPayload(input.error) });
      }
      throw new WorkerProtocolError("invalid-response", "worker response must contain a boolean ok field");
    default:
      throw new WorkerProtocolError("invalid-kind", `unknown worker message kind ${String(input.kind)}`);
  }
}

export function requestMessage(requestId: number, method: string, body: Uint8Array): WorkerRequestMessage {
  return { protocol: WORKER_PROTOCOL, kind: "request", id: id(requestId), method: validateWorkerMethod(method), body };
}

export function cancelMessage(requestId: number): WorkerCancelMessage {
  return { protocol: WORKER_PROTOCOL, kind: "cancel", id: id(requestId) };
}

export function successMessage(requestId: number, body: Uint8Array): WorkerSuccessMessage {
  return { protocol: WORKER_PROTOCOL, kind: "response", id: id(requestId), ok: true, body };
}

export function failureMessage(requestId: number, code: string, message: string): WorkerFailureMessage {
  return { protocol: WORKER_PROTOCOL, kind: "response", id: id(requestId), ok: false,
    error: errorPayload({ code, message }) };
}
