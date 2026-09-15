import { CapabilityError, HandleError } from "./errors.mjs";
import { OpaqueHandleTable, type OpaqueHandle } from "./handles.mjs";
import type { ResourceScope } from "./scope.mjs";

interface RetainedFile { readonly file: File; readonly owner: ResourceScope }

export class BrowserFiles {
  readonly #handles: OpaqueHandleTable;
  readonly #cache = new WeakMap<ResourceScope, WeakMap<File, OpaqueHandle>>();

  constructor(handles: OpaqueHandleTable) { this.#handles = handles; }

  retain(owner: ResourceScope, file: File): OpaqueHandle {
    owner.throwIfDisposed();
    let files = this.#cache.get(owner);
    if (!files) { files = new WeakMap(); this.#cache.set(owner, files); }
    const previous = files.get(file);
    if (previous && this.#handles.has(previous, "file")) return previous;
    const handle = this.#handles.retain<RetainedFile>(owner, "file", { file, owner });
    files.set(file, handle);
    return handle;
  }

  #file(owner: ResourceScope, handle: OpaqueHandle): File {
    owner.throwIfDisposed();
    const retained = this.#handles.get<RetainedFile>(handle, "file");
    if (!owner.isWithin(retained.owner)) throw new HandleError("invalid-handle", "File handle belongs to another resource scope");
    return retained.file;
  }

  async read(owner: ResourceScope, handle: OpaqueHandle, offset: bigint, maximumBytes: bigint,
    byteLimit: number): Promise<Uint8Array> {
    if (offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER)) throw new CapabilityError("files", "invalid-input", "File offset is out of range");
    if (maximumBytes < 0n || maximumBytes > BigInt(byteLimit)) throw new CapabilityError("files", "limit", "File read exceeds its byte limit");
    const file = this.#file(owner, handle);
    const start = Math.min(Number(offset), file.size);
    const end = Math.min(file.size, start + Number(maximumBytes));
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    this.#file(owner, handle);
    return bytes;
  }

  async release(owner: ResourceScope, handle: OpaqueHandle): Promise<void> {
    this.#file(owner, handle);
    await this.#handles.release(handle);
  }
}
