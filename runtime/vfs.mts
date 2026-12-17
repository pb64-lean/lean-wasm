import { abortReason, CapabilityError } from "./errors.mjs";
import type { CapabilityContext } from "./capabilities.mjs";
import { isUint8Array } from "./worker-protocol.mjs";

export interface VirtualFileSystemCapability {
  readFile(path: string, context?: CapabilityContext): Promise<Uint8Array>;
  writeFile(path: string, contents: Uint8Array, context?: CapabilityContext): Promise<void>;
  removeFile(path: string, context?: CapabilityContext): Promise<void>;
}

export interface EmscriptenFileSystem {
  readFile(path: string, options?: { readonly encoding?: "binary" | "utf8" }): Uint8Array | string;
  writeFile(path: string, contents: ArrayBufferView | string): void;
  unlink(path: string): void;
}

export interface VirtualFileSystemOptions {
  readonly maxFileBytes?: number;
}

function limit(value: number | undefined): number {
  const result = value ?? 64 * 1024 * 1024;
  if (!Number.isSafeInteger(result) || result <= 0) throw new RangeError("maxFileBytes must be a positive safe integer");
  return result;
}

function path(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.includes("\0")) {
    throw new CapabilityError("virtual-filesystem", "invalid-input", "file path must contain 1 through 4096 characters and no NUL");
  }
  return value;
}

function active(context: CapabilityContext): void {
  if (context.signal?.aborted) throw abortReason(context.signal);
}

/** Adapts Emscripten's mounted filesystem without implying host-disk access. */
export function createEmscriptenVirtualFileSystem(
  fileSystem: EmscriptenFileSystem,
  options: VirtualFileSystemOptions = {},
): VirtualFileSystemCapability {
  const maxBytes = limit(options.maxFileBytes);
  const invoke = async <Result,>(context: CapabilityContext, action: () => Result): Promise<Result> => {
    active(context);
    try {
      const result = action();
      active(context);
      return result;
    } catch (error) {
      if (context.signal?.aborted) throw abortReason(context.signal);
      if (error instanceof CapabilityError) throw error;
      throw new CapabilityError("virtual-filesystem", "failed", "virtual filesystem operation failed", error);
    }
  };
  return Object.freeze({
    async readFile(filePath: string, context: CapabilityContext = {}): Promise<Uint8Array> {
      const result = await invoke(context, () => fileSystem.readFile(path(filePath), { encoding: "binary" }));
      if (!isUint8Array(result)) {
        throw new CapabilityError("virtual-filesystem", "failed", "binary file read returned text");
      }
      if (result.byteLength > maxBytes) {
        throw new CapabilityError("virtual-filesystem", "limit", `file exceeds ${maxBytes} bytes`);
      }
      return Uint8Array.from(result);
    },
    async writeFile(filePath: string, contents: Uint8Array, context: CapabilityContext = {}): Promise<void> {
      if (!isUint8Array(contents)) throw new CapabilityError("virtual-filesystem", "invalid-input", "file contents must be a Uint8Array");
      if (contents.byteLength > maxBytes) throw new CapabilityError("virtual-filesystem", "limit", `file exceeds ${maxBytes} bytes`);
      const copy = Uint8Array.from(contents);
      await invoke(context, () => fileSystem.writeFile(path(filePath), copy));
    },
    async removeFile(filePath: string, context: CapabilityContext = {}): Promise<void> {
      await invoke(context, () => fileSystem.unlink(path(filePath)));
    },
  });
}
