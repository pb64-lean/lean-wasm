import { HandleError } from "./errors.mjs";
import type { ResourceScope, ScopedResource } from "./scope.mjs";

export type OpaqueHandleKind = "callback" | "timer" | "fetch" | "worker" | "file" | "dom-node" | "host-object";

export interface OpaqueHandle {
  readonly slot: number;
  readonly generation: number;
}

export type HandleCleanup<Value> = (value: Value) => void | Promise<void>;

interface HandleSlot {
  generation: number;
  kind: OpaqueHandleKind | undefined;
  value: unknown | undefined;
  cleanup: HandleCleanup<unknown> | undefined;
  unregister: (() => void) | undefined;
}

function u32(value: unknown, label: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 0xffffffff) {
    throw new HandleError("invalid-handle", `${label} must be an unsigned 32-bit integer`);
  }
  return value as number;
}

function nextGeneration(value: number): number | undefined {
  return value === 0xffffffff ? undefined : value + 1;
}

/**
 * Owns JavaScript values referenced by Lean. Generations make every handle
 * fail closed after release even when its slot is reused.
 */
export class OpaqueHandleTable implements ScopedResource {
  readonly #slots: HandleSlot[] = [];
  readonly #free: number[] = [];
  #disposed = false;

  static scoped(scope: ResourceScope): OpaqueHandleTable {
    return scope.use(new OpaqueHandleTable());
  }

  get size(): number {
    let size = 0;
    for (const slot of this.#slots) if (slot.value !== undefined) size += 1;
    return size;
  }

  get disposed(): boolean { return this.#disposed; }

  retain<Value>(
    scope: ResourceScope,
    kind: OpaqueHandleKind,
    value: Value,
    cleanup?: HandleCleanup<Value>,
  ): OpaqueHandle {
    if (this.#disposed) throw new HandleError("table-disposed", "opaque handle table is disposed");
    if (!scope.active) throw new HandleError("invalid-handle", "cannot retain a value in an inactive resource scope");
    if (value === undefined) throw new TypeError("opaque handle values cannot be undefined");
    const slotIndex = this.#free.pop() ?? this.#slots.length;
    const slot = this.#slots[slotIndex] ?? {
      generation: 1,
      kind: undefined,
      value: undefined,
      cleanup: undefined,
      unregister: undefined,
    };
    slot.kind = kind;
    slot.value = value;
    slot.cleanup = cleanup as HandleCleanup<unknown> | undefined;
    this.#slots[slotIndex] = slot;
    const handle = Object.freeze({ slot: slotIndex, generation: slot.generation });
    slot.unregister = scope.defer(() => this.#releaseIfPresent(handle));
    return handle;
  }

  get<Value>(handle: OpaqueHandle, expectedKind?: OpaqueHandleKind): Value {
    const slot = this.#resolve(handle);
    if (expectedKind !== undefined && slot.kind !== expectedKind) {
      throw new HandleError("wrong-kind", `opaque handle is ${String(slot.kind)}, expected ${expectedKind}`);
    }
    return slot.value as Value;
  }

  has(handle: OpaqueHandle, expectedKind?: OpaqueHandleKind): boolean {
    try {
      this.get(handle, expectedKind);
      return true;
    } catch (error) {
      if (error instanceof HandleError) return false;
      throw error;
    }
  }

  async release(handle: OpaqueHandle): Promise<void> {
    const slot = this.#resolve(handle);
    await this.#releaseSlot(handle.slot, slot);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const failures: unknown[] = [];
    for (let index = this.#slots.length - 1; index >= 0; index -= 1) {
      const slot = this.#slots[index]!;
      if (slot.value === undefined) continue;
      try { await this.#releaseSlot(index, slot); }
      catch (error) { failures.push(error); }
    }
    if (failures.length !== 0) throw new AggregateError(failures, "opaque handle cleanup failed");
  }

  #resolve(handle: OpaqueHandle): HandleSlot {
    if (this.#disposed) throw new HandleError("table-disposed", "opaque handle table is disposed");
    if (handle === null || typeof handle !== "object") throw new HandleError("invalid-handle", "opaque handle must be an object");
    const slotIndex = u32(handle.slot, "opaque handle slot");
    const generation = u32(handle.generation, "opaque handle generation");
    const slot = this.#slots[slotIndex];
    if (slot === undefined || slot.value === undefined || slot.generation !== generation) {
      throw new HandleError("stale-handle", "opaque handle is stale or was never allocated");
    }
    return slot;
  }

  async #releaseIfPresent(handle: OpaqueHandle): Promise<void> {
    if (this.#disposed) return;
    const slot = this.#slots[handle.slot];
    if (slot === undefined || slot.value === undefined || slot.generation !== handle.generation) return;
    await this.#releaseSlot(handle.slot, slot);
  }

  async #releaseSlot(index: number, slot: HandleSlot): Promise<void> {
    const value = slot.value;
    const cleanup = slot.cleanup;
    slot.unregister?.();
    slot.value = undefined;
    slot.kind = undefined;
    slot.cleanup = undefined;
    slot.unregister = undefined;
    const generation = nextGeneration(slot.generation);
    if (generation === undefined) {
      // Retire an exhausted slot permanently so a 32-bit generation can never
      // wrap around and make an ancient handle valid again.
      slot.generation = 0;
    } else {
      slot.generation = generation;
      this.#free.push(index);
    }
    if (cleanup !== undefined) await cleanup(value);
  }
}
