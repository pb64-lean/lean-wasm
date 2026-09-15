import { CapabilityError, HandleError } from "./errors.mjs";
import { OpaqueHandleTable } from "./handles.mjs";
import type { OpaqueHandle } from "./handles.mjs";
import type { ResourceScope } from "./scope.mjs";
import {accessDom} from "./dom-access.mjs";
import type {DomAccess} from "./dom-access.mjs";
import type {EventValue as BrowserValue} from "./event-snapshot.mjs";

export interface DomCapability {
  readonly handles: OpaqueHandleTable;
  querySelector(selector: string, scope: ResourceScope): OpaqueHandle | null;
  createElement(tagName: string, scope: ResourceScope): OpaqueHandle;
  setText(target: OpaqueHandle, value: string): void;
  setAttribute(target: OpaqueHandle, name: string, value: string): void;
  appendChild(parent: OpaqueHandle, child: OpaqueHandle): void;
  remove(target: OpaqueHandle): Promise<void>;
  release(target: OpaqueHandle): Promise<void>;
  access?(target: OpaqueHandle, operation: DomAccess): Promise<BrowserValue>;
  addEventListener(
    target: OpaqueHandle,
    type: string,
    listener: (event: Event) => void,
    scope: ResourceScope,
    options?: boolean | AddEventListenerOptions,
  ): OpaqueHandle;
}

function nonEmpty(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CapabilityError("dom", "invalid-input", `${label} must be a non-empty string`);
  }
  return value;
}

function wrap<Result>(action: () => Result): Result {
  try { return action(); }
  catch (error) {
    if (error instanceof CapabilityError || error instanceof HandleError) throw error;
    throw new CapabilityError("dom", "failed", "DOM operation failed", error);
  }
}

function listenerOptions(options?: boolean | AddEventListenerOptions): {
  readonly add: boolean | AddEventListenerOptions | undefined;
  readonly capture: boolean;
} {
  if (typeof options === "boolean") return { add: options, capture: options };
  if (options === undefined) return { add: undefined, capture: false };
  return wrap(() => {
    const capture = Boolean(options.capture);
    return {
      add: Object.freeze({
        capture,
        once: Boolean(options.once),
        passive: Boolean(options.passive),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
      capture,
    };
  });
}

export function createDomCapability(document: Document, handles = new OpaqueHandleTable()): DomCapability {
  if (document === null || typeof document !== "object") throw new CapabilityError("dom", "unavailable", "document is unavailable");
  const element = (handle: OpaqueHandle): Element => handles.get<Element>(handle, "dom-node");
  return Object.freeze({
    handles,
    access: (target: OpaqueHandle, operation: DomAccess) => accessDom(element(target), operation),
    querySelector(selector: string, scope: ResourceScope): OpaqueHandle | null {
      const found = wrap(() => document.querySelector(nonEmpty(selector, "selector")));
      return found === null ? null : handles.retain(scope, "dom-node", found);
    },
    createElement(tagName: string, scope: ResourceScope): OpaqueHandle {
      const created = wrap(() => document.createElement(nonEmpty(tagName, "tag name")));
      return handles.retain(scope, "dom-node", created, value => value.remove());
    },
    setText(target: OpaqueHandle, value: string): void {
      if (typeof value !== "string") throw new CapabilityError("dom", "invalid-input", "text must be a string");
      wrap(() => { element(target).textContent = value; });
    },
    setAttribute(target: OpaqueHandle, name: string, value: string): void {
      if (typeof value !== "string") throw new CapabilityError("dom", "invalid-input", "attribute value must be a string");
      wrap(() => element(target).setAttribute(nonEmpty(name, "attribute name"), value));
    },
    appendChild(parent: OpaqueHandle, child: OpaqueHandle): void {
      wrap(() => { element(parent).appendChild(element(child)); });
    },
    async remove(target: OpaqueHandle): Promise<void> {
      wrap(() => element(target).remove());
      await handles.release(target);
    },
    async release(target: OpaqueHandle): Promise<void> {
      element(target);
      await handles.release(target);
    },
    addEventListener(
      target: OpaqueHandle,
      type: string,
      listener: (event: Event) => void,
      scope: ResourceScope,
      options?: boolean | AddEventListenerOptions,
    ): OpaqueHandle {
      if (typeof listener !== "function") throw new CapabilityError("dom", "invalid-input", "event listener must be a function");
      const targetElement = element(target);
      const eventType = nonEmpty(type, "event type");
      const normalized = listenerOptions(options);
      const handle = handles.retain(
        scope,
        "callback",
        listener,
        () => targetElement.removeEventListener(eventType, listener, normalized.capture),
      );
      try {
        wrap(() => targetElement.addEventListener(eventType, listener, normalized.add));
        return handle;
      } catch (error) {
        // Invalidate the handle before propagating the registration failure.
        void handles.release(handle).catch(() => undefined);
        throw error;
      }
    },
  });
}
