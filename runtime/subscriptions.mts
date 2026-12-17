import { CapabilityError, HandleError } from "./errors.mjs";
import type { HostFailureWire } from "./host-protocol.mjs";
import type { OpaqueHandle, OpaqueHandleTable } from "./handles.mjs";
import { ResourceScope } from "./scope.mjs";
import type { Cleanup } from "./scope.mjs";
import type {EventRead} from "./event-snapshot.mjs";

export interface DomSubscriptionOptions {
  readonly capture: boolean;
  readonly passive: boolean;
  readonly once: boolean;
  readonly preventDefault: boolean;
  readonly stopPropagation: boolean;
  readonly reads?: readonly EventRead[];
}

export type SubscriptionSource =
  | { readonly kind: "dom"; readonly selector: string; readonly eventType: string; readonly options: DomSubscriptionOptions }
  | { readonly kind: "mediaQuery"; readonly query: string }
  | { readonly kind: "resize"; readonly selector: string; readonly box: ResizeObserverBoxOptions }
  | { readonly kind: "intersection"; readonly selector: string; readonly rootSelector: string | null; readonly rootMargin: string; readonly thresholds: readonly number[] }
  | { readonly kind: "webSocket"; readonly url: string; readonly protocols: readonly string[] }
  | { readonly kind: "extension"; readonly name: string; readonly payload: string };

export interface HostSubscriptionContext {
  readonly scope: ResourceScope;
  readonly signal: AbortSignal;
  readonly handles: OpaqueHandleTable;
  emit(payload: unknown): void;
  fail(error: HostFailureWire): void;
}

export type HostSubscriptionExtension = (payload: string, context: HostSubscriptionContext) =>
  void | Cleanup | Promise<void | Cleanup>;

export interface SubscriptionEnvironment {
  readonly root?: ParentNode;
  readonly matchMedia?: (query: string) => MediaQueryList;
  readonly ResizeObserver?: typeof ResizeObserver;
  readonly IntersectionObserver?: typeof IntersectionObserver;
  readonly WebSocket?: typeof WebSocket;
}

interface RetainedSocket { readonly owner: ResourceScope; readonly socket: WebSocket }

function element(root: ParentNode | undefined, selector: string): Element {
  if (root === undefined) throw new CapabilityError("dom", "unavailable", "subscriptions require a document root");
  const found = root.querySelector(selector);
  if (found === null) throw new CapabilityError("dom", "unavailable", `subscription target ${selector} matched no element`);
  return found;
}

function rectangle(value: DOMRectReadOnly): object {
  return { x: value.x, y: value.y, width: value.width, height: value.height,
    top: value.top, right: value.right, bottom: value.bottom, left: value.left };
}

function sizes(values: readonly ResizeObserverSize[]): object[] {
  return [...values].map(value => ({ inlineSize: value.inlineSize, blockSize: value.blockSize }));
}

export function startBrowserSubscription(
  source: Exclude<SubscriptionSource, { readonly kind: "dom" }>,
  owner: ResourceScope,
  handles: OpaqueHandleTable,
  extensions: ReadonlyMap<string, HostSubscriptionExtension>,
  environment: SubscriptionEnvironment,
  maximumBytes: number,
  emit: (payload: unknown) => void,
  fail: (error: HostFailureWire) => void,
): ResourceScope {
  const scope = owner.fork();
  const stop = (): void => {
    void scope.dispose().catch(error => fail({ code: "hostException", message: String(error) }));
  };
  const send = (payload: unknown): void => { if (scope.active) emit(payload); };
  const failed = (error: HostFailureWire): void => { if (scope.active) fail(error); };
  const root = environment.root ?? globalThis.document;
  const candidate = root as (ParentNode & { nodeType?: number; ownerDocument?: Document | null }) | undefined;
  const document = candidate?.nodeType === 9 ? root as Document : candidate?.ownerDocument ?? globalThis.document;
  const realm = (document?.defaultView ?? globalThis) as typeof globalThis;
  const start = async (): Promise<void | Cleanup> => {
    scope.throwIfDisposed();
    switch (source.kind) {
      case "mediaQuery": {
        const matchMedia = environment.matchMedia ?? realm.matchMedia?.bind(realm);
        if (!matchMedia) throw new CapabilityError("dom", "unavailable", "matchMedia is unavailable");
        const query = matchMedia(source.query);
        const changed = (): void => send({ matches: query.matches, media: query.media });
        query.addEventListener("change", changed);
        scope.defer(() => query.removeEventListener("change", changed));
        changed();
        return;
      }
      case "resize": {
        const Observer = environment.ResizeObserver ?? realm.ResizeObserver;
        if (!Observer) throw new CapabilityError("dom", "unavailable", "ResizeObserver is unavailable");
        const target = element(root, source.selector);
        const observer = new Observer(entries => {
          for (const entry of entries) {
            if (entry.target !== target) continue;
            send({ contentRect: rectangle(entry.contentRect), contentBoxSize: sizes(entry.contentBoxSize),
              borderBoxSize: sizes(entry.borderBoxSize), devicePixelContentBoxSize: sizes(entry.devicePixelContentBoxSize ?? []) });
          }
        });
        scope.defer(() => observer.disconnect());
        observer.observe(target, { box: source.box });
        return;
      }
      case "intersection": {
        const Observer = environment.IntersectionObserver ?? realm.IntersectionObserver;
        if (!Observer) throw new CapabilityError("dom", "unavailable", "IntersectionObserver is unavailable");
        const target = element(root, source.selector);
        const observer = new Observer(entries => {
          for (const entry of entries) {
            if (entry.target !== target) continue;
            send({ time: entry.time, isIntersecting: entry.isIntersecting, intersectionRatio: entry.intersectionRatio,
              boundingClientRect: rectangle(entry.boundingClientRect), intersectionRect: rectangle(entry.intersectionRect),
              rootBounds: entry.rootBounds === null ? null : rectangle(entry.rootBounds) });
          }
        }, { root: source.rootSelector === null ? null : element(root, source.rootSelector),
          rootMargin: source.rootMargin, threshold: [...source.thresholds] });
        scope.defer(() => observer.disconnect());
        observer.observe(target);
        return;
      }
      case "webSocket": {
        const Constructor = environment.WebSocket ?? realm.WebSocket;
        if (!Constructor) throw new CapabilityError("websocket", "unavailable", "WebSocket is unavailable");
        const socket = new Constructor(source.url, [...source.protocols]);
        socket.binaryType = "arraybuffer";
        const handle = handles.retain<RetainedSocket>(scope, "websocket", { owner, socket }, value => value.socket.close());
        const opened = (): void => send({ kind: "open", socket: handle, protocol: socket.protocol });
        const closed = (event: CloseEvent): void => send({ kind: "close", code: event.code, reason: event.reason, wasClean: event.wasClean });
        const error = (): void => failed({ code: "network", message: "WebSocket connection failed" });
        let tail = Promise.resolve();
        const message = (event: MessageEvent<unknown>): void => {
          tail = tail.then(async () => {
            if (!scope.active) return;
            if (typeof event.data === "string") {
              if (new TextEncoder().encode(event.data).byteLength > maximumBytes) throw new CapabilityError("websocket", "limit", "WebSocket message exceeds its byte limit");
              send({ kind: "message", data: { kind: "text", value: event.data } });
            } else {
              const data = event.data instanceof Blob ? await event.data.arrayBuffer() : event.data;
              if (!(data instanceof ArrayBuffer)) throw new TypeError("WebSocket message is not text or binary data");
              if (data.byteLength > maximumBytes) throw new CapabilityError("websocket", "limit", "WebSocket message exceeds its byte limit");
              send({ kind: "message", data: { kind: "bytes", value: new Uint8Array(data) } });
            }
          }).catch(error => failed({ code: error instanceof CapabilityError && error.code === "limit" ? "limit" : "hostException", message: String(error) }));
        };
        socket.addEventListener("open", opened);
        socket.addEventListener("message", message);
        socket.addEventListener("close", closed);
        socket.addEventListener("error", error);
        scope.defer(() => {
          socket.removeEventListener("open", opened);
          socket.removeEventListener("message", message);
          socket.removeEventListener("close", closed);
          socket.removeEventListener("error", error);
        });
        return;
      }
      case "extension": {
        const extension = extensions.get(source.name);
        if (!extension) throw new CapabilityError(source.name, "unavailable", `subscription extension ${source.name} is unavailable`);
        // Only the subscription waits for setup. The extension can await its own
        // child scope's disposal, and either side still stops callbacks immediately.
        const child = scope.fork();
        scope.signal.addEventListener("abort", () => { void child.dispose(scope.signal.reason); }, {once: true});
        child.signal.addEventListener("abort", () => { if (scope.active) stop(); }, {once: true});
        const cleanup = await extension(source.payload, { scope: child, signal: child.signal, handles, emit: send, fail: failed });
        if (cleanup !== undefined && typeof cleanup !== "function") {
          throw new TypeError("subscription extension must return a cleanup function or nothing");
        }
        return cleanup;
      }
    }
  };
  const setup = Promise.resolve().then(start).catch(error => {
    failed({ code: error instanceof CapabilityError ? (error.code === "unavailable" ? "unavailable" : "hostException") : "hostException", message: error instanceof Error ? error.message : String(error) });
    stop();
  });
  // Register before start forks the child. LIFO disposal joins the child first,
  // so the returned cleanup can safely await context.scope.dispose() itself.
  scope.defer(async () => {
    const cleanup = await setup;
    await cleanup?.();
  });
  return scope;
}

function socketFor(handles: OpaqueHandleTable, owner: ResourceScope, handle: OpaqueHandle): WebSocket {
  owner.throwIfDisposed();
  const retained = handles.get<RetainedSocket>(handle, "websocket");
  if (!(retained.owner instanceof ResourceScope) || !owner.isWithin(retained.owner) || !retained.socket) {
    throw new HandleError("invalid-handle", "WebSocket handle belongs to another resource scope");
  }
  return retained.socket;
}

export function sendWebSocket(handles: OpaqueHandleTable, owner: ResourceScope, handle: OpaqueHandle,
  data: string | Uint8Array, maximumBytes: number): void {
  const socket = socketFor(handles, owner, handle);
  const size = typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;
  if (size > maximumBytes || socket.bufferedAmount > maximumBytes - size) throw new CapabilityError("websocket", "limit", "WebSocket send exceeds its buffer limit");
  if (socket.readyState !== 1) throw new CapabilityError("websocket", "invalid-input", "WebSocket is not open");
  socket.send(typeof data === "string" ? data : Uint8Array.from(data));
}

export function closeWebSocket(handles: OpaqueHandleTable, owner: ResourceScope, handle: OpaqueHandle,
  code: number, reason: string): void {
  if (code !== 1000 && (code < 3000 || code > 4999)) throw new CapabilityError("websocket", "invalid-input", "WebSocket close code must be 1000 or between 3000 and 4999");
  if (new TextEncoder().encode(reason).byteLength > 123) throw new CapabilityError("websocket", "invalid-input", "WebSocket close reason exceeds 123 UTF-8 bytes");
  socketFor(handles, owner, handle).close(code, reason);
}
