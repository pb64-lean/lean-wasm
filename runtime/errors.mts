export type LeanWasmPhase = "manifest" | "instantiation" | "initialization" | "call" | "memory" | "capability" | "worker";

export class LeanWasmError extends Error {
  readonly phase: LeanWasmPhase;
  readonly cause?: unknown;

  constructor(phase: LeanWasmPhase, message: string, cause?: unknown) {
    super(message);
    this.name = "LeanWasmError";
    this.phase = phase;
    this.cause = cause;
  }
}

export class ManifestError extends LeanWasmError {
  constructor(message: string, cause?: unknown) {
    super("manifest", message, cause);
    this.name = "ManifestError";
  }
}

export class WasmAbiError extends LeanWasmError {
  constructor(phase: "instantiation" | "initialization" | "call" | "memory", message: string, cause?: unknown) {
    super(phase, message, cause);
    this.name = "WasmAbiError";
  }
}

const wasmInputLimitError = Symbol.for("lean-wasm.wasmInputLimitError");

/** The request was rejected before the dispatcher could change its state. */
export class WasmInputLimitError extends WasmAbiError {
  readonly [wasmInputLimitError] = true;
  readonly code = "input-limit";

  static is(error: unknown): error is WasmInputLimitError {
    return typeof error === "object" && error !== null &&
      wasmInputLimitError in error && error[wasmInputLimitError] === true;
  }

  constructor(limit: number) {
    super("memory", `input exceeds ${limit} bytes`);
    this.name = "WasmInputLimitError";
  }
}

export class WasmCallError extends LeanWasmError {
  readonly status: number;

  constructor(phase: "initialization" | "call", status: number, message: string) {
    super(phase, message);
    this.name = "WasmCallError";
    this.status = status;
  }
}

export class CapabilityError extends LeanWasmError {
  readonly capability: string;
  readonly code: "unavailable" | "invalid-input" | "limit" | "failed" | "timeout" | "network";

  constructor(capability: string, code: CapabilityError["code"], message: string, cause?: unknown) {
    super("capability", message, cause);
    this.name = "CapabilityError";
    this.capability = capability;
    this.code = code;
  }
}

export class HandleError extends LeanWasmError {
  readonly code: "invalid-handle" | "stale-handle" | "wrong-kind" | "table-disposed";

  constructor(code: HandleError["code"], message: string) {
    super("capability", message);
    this.name = "HandleError";
    this.code = code;
  }
}

export class HostProtocolError extends LeanWasmError {
  readonly code = "malformed" as const;

  constructor(message: string, cause?: unknown) {
    super("capability", message, cause);
    this.name = "HostProtocolError";
  }
}

const workerProtocolError = Symbol.for("lean-wasm.workerProtocolError");

export class WorkerProtocolError extends LeanWasmError {
  readonly [workerProtocolError] = true;
  readonly code: string;

  static is(error: unknown): error is WorkerProtocolError {
    return typeof error === "object" && error !== null &&
      workerProtocolError in error && error[workerProtocolError] === true;
  }

  constructor(code: string, message: string, cause?: unknown) {
    super("worker", message, cause);
    this.name = "WorkerProtocolError";
    this.code = code;
  }
}

export function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  if (typeof DOMException === "function") return new DOMException("The operation was aborted", "AbortError");
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}
