import { abortReason } from "./errors.mjs";

export type Cleanup = () => void | Promise<void>;
export type ResourceScopeState = "active" | "disposing" | "disposed";

export interface ScopedResource {
  dispose(): void | Promise<void>;
}

export class ResourceScope implements ScopedResource {
  readonly #controller = new AbortController();
  readonly #cleanups: Cleanup[] = [];
  #state: ResourceScopeState = "active";
  #disposal?: Promise<void>;
  #detachParent?: () => void;
  #parent?: ResourceScope;

  get signal(): AbortSignal { return this.#controller.signal; }
  get state(): ResourceScopeState { return this.#state; }
  get active(): boolean { return this.#state === "active"; }

  isWithin(owner: ResourceScope): boolean {
    let current: ResourceScope | undefined = this;
    while (current !== undefined) {
      if (!current.active) return false;
      if (current === owner) return true;
      current = current.#parent;
    }
    return false;
  }

  /** Registers a cleanup and returns an idempotent function that unregisters it. */
  defer(cleanup: Cleanup): () => void {
    if (typeof cleanup !== "function") throw new TypeError("cleanup must be a function");
    if (!this.active) throw new Error("resource scope is not active");
    this.#cleanups.push(cleanup);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      const index = this.#cleanups.indexOf(cleanup);
      if (index !== -1) this.#cleanups.splice(index, 1);
    };
  }

  use<Resource extends ScopedResource>(resource: Resource): Resource {
    this.defer(() => resource.dispose());
    return resource;
  }

  fork(): ResourceScope {
    const child = new ResourceScope();
    child.#parent = this;
    child.#detachParent = this.defer(() => child.dispose());
    return child;
  }

  guard<Arguments extends unknown[], Result>(callback: (...args: Arguments) => Result): (...args: Arguments) => Result | undefined {
    return (...args) => this.active ? callback(...args) : undefined;
  }

  throwIfDisposed(): void {
    if (!this.active) throw abortReason(this.signal);
  }

  dispose(reason?: unknown): Promise<void> {
    if (this.#disposal !== undefined) return this.#disposal;
    this.#state = "disposing";
    // Install the single disposal promise before abort dispatch. Abort listeners
    // run synchronously and are allowed to call dispose themselves.
    this.#disposal = Promise.resolve().then(() => this.#runCleanups());
    this.#controller.abort(reason);
    return this.#disposal;
  }

  async #runCleanups(): Promise<void> {
    const failures: unknown[] = [];
    while (this.#cleanups.length !== 0) {
      const cleanup = this.#cleanups.pop()!;
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    // The parent must still join a child whose cleanup started independently.
    this.#detachParent?.();
    this.#detachParent = undefined;
    this.#parent = undefined;
    this.#state = "disposed";
    if (failures.length !== 0) throw new AggregateError(failures, "resource scope cleanup failed");
  }
}
