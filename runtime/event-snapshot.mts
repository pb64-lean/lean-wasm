export interface EventFileHandle { readonly slot: number; readonly generation: number }
export type EventValue = null | boolean | number | string | readonly EventValue[] | { readonly [key: string]: EventValue };
export interface EventRead { readonly name: string; readonly path: readonly string[] }
export interface FileSnapshot {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly lastModified: number;
  readonly relativePath: string;
  readonly handle: EventFileHandle | null;
}
export interface TransferSnapshot {
  readonly types: readonly string[];
  readonly items: readonly { readonly type: string; readonly value: string }[];
  readonly files: readonly FileSnapshot[];
  readonly dropEffect: string;
  readonly effectAllowed: string;
}
export interface BrowserEventSnapshot {
  readonly properties: {readonly [key: string]: EventValue};
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly defaultPrevented: boolean;
  readonly timeStamp: number;
  readonly facts: { readonly trusted: boolean; readonly cancelable: boolean; readonly bubbles: boolean };
  readonly modifiers: { readonly altKey: boolean; readonly controlKey: boolean; readonly metaKey: boolean; readonly shiftKey: boolean };
  readonly target: { readonly value?: string; readonly checked?: boolean; readonly selectedIndex?: number };
  readonly key: string;
  readonly code: string;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly inputType: string;
  readonly data: string | null;
  readonly value: string;
  readonly checked: boolean;
  readonly selected: boolean;
  readonly button: number;
  readonly buttons: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly pageX: number;
  readonly pageY: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly movementX: number;
  readonly movementY: number;
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  readonly pressure: number;
  readonly tangentialPressure: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly twist: number;
  readonly width: number;
  readonly height: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaZ: number;
  readonly deltaMode: number;
  readonly detail: EventValue;
  readonly clipboardText: string | null;
  readonly clipboard: TransferSnapshot | null;
  readonly dataTransfer: TransferSnapshot | null;
  readonly files: readonly FileSnapshot[];
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}
export interface EventSnapshotOptions {
  readonly retainFile?: (file: File) => EventFileHandle;
  readonly reads?: readonly EventRead[];
}

const forbiddenMembers = new Set(["__proto__", "prototype", "constructor", "eval", "Function", "call", "apply", "bind"]);

export function browserMember(name: string): string {
  if (typeof name !== "string" || name.length === 0 || [...name].length > 256 || forbiddenMembers.has(name)) {
    throw new TypeError("Browser member name is invalid or reserved");
  }
  return name;
}

export function eventReads(value: unknown): readonly EventRead[] {
  if (!Array.isArray(value) || value.length > 64) throw new TypeError("Event reads must be an array of at most 64 entries");
  const names = new Set<string>();
  return Object.freeze(value.map(read => {
    if (read === null || typeof read !== "object" || Object.keys(read).length !== 2 ||
        typeof read.name !== "string" || read.name.length === 0 || [...read.name].length > 256 || names.has(read.name) ||
        !Array.isArray(read.path) || read.path.length === 0 || read.path.length > 16) throw new TypeError("Invalid event read");
    names.add(read.name);
    return Object.freeze({name: read.name, path: Object.freeze(read.path.map(browserMember))});
  }));
}

export function readBrowserPath(source: unknown, path: readonly string[]): EventValue {
  let current = source;
  for (const member of path) {
    browserMember(member);
    if (current === null || current === undefined) return null;
    if (typeof current !== "object") throw new TypeError("Event read cannot traverse a primitive or function");
    current = Reflect.get(current, member);
  }
  return current === undefined ? null : eventValue(current);
}

export function eventValue(value: unknown, depth = 0): EventValue {
  if (depth > 64) throw new TypeError("Event detail exceeds its nesting limit");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (value.length > 4096) throw new TypeError("Event detail has too many items");
    return Object.freeze(value.map(item => eventValue(item, depth + 1)));
  }
  if (typeof value === "object" && value !== null &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const entries = Object.entries(value);
    if (entries.length > 4096) throw new TypeError("Event detail has too many fields");
    return Object.freeze(Object.fromEntries(entries.map(([key, item]) => [key, eventValue(item, depth + 1)])));
  }
  throw new TypeError("Event detail must contain JSON values");
}

export function snapshotFiles(files: Iterable<File> | ArrayLike<File> | null | undefined,
  options: EventSnapshotOptions = {}): readonly FileSnapshot[] {
  if (files === null || files === undefined) return Object.freeze([]);
  const values = Array.from(files);
  if (values.length > 4096) throw new TypeError("An event has too many files");
  return Object.freeze(values.map(file => Object.freeze({
    name: file.name, type: file.type, size: file.size, lastModified: file.lastModified,
    relativePath: file.webkitRelativePath ?? "", handle: options.retainFile?.(file) ?? null,
  })));
}

function transfer(value: DataTransfer | null | undefined, options: EventSnapshotOptions): TransferSnapshot | null {
  if (value === null || value === undefined) return null;
  const types = Array.from(value.types);
  if (types.length > 4096) throw new TypeError("An event has too many transfer formats");
  return Object.freeze({ types: Object.freeze(types),
    items: Object.freeze(types.filter(type => type !== "Files").map(type => Object.freeze({ type, value: value.getData(type) }))),
    files: snapshotFiles(value.files, options), dropEffect: value.dropEffect, effectAllowed: value.effectAllowed,
  });
}

export function snapshotBrowserEvent(event: Event, target?: EventTarget | null,
  options: EventSnapshotOptions = {}): BrowserEventSnapshot {
  const source = event as unknown as { [name: string]: unknown };
  const number = (name: string) => typeof source[name] === "number" && Number.isFinite(source[name]) ? source[name] as number : 0;
  const string = (name: string) => typeof source[name] === "string" ? source[name] as string : "";
  const boolean = (name: string) => source[name] === true;
  const node = (target ?? event.currentTarget ?? event.target) as HTMLInputElement | null;
  const modifiers = Object.freeze({ altKey: boolean("altKey"), controlKey: boolean("ctrlKey"), metaKey: boolean("metaKey"), shiftKey: boolean("shiftKey") });
  const clipboard = transfer(source.clipboardData as DataTransfer | null | undefined, options);
  const dataTransfer = transfer(source.dataTransfer as DataTransfer | null | undefined, options);
  const targetSnapshot = Object.freeze({
    ...(typeof node?.value === "string" ? { value: node.value } : {}),
    ...(typeof node?.checked === "boolean" ? { checked: node.checked } : {}),
    ...(typeof (node as unknown as HTMLSelectElement)?.selectedIndex === "number" ? { selectedIndex: (node as unknown as HTMLSelectElement).selectedIndex } : {}),
  });
  return Object.freeze({
    properties: Object.freeze(Object.fromEntries(eventReads(options.reads ?? []).map(read => [read.name, readBrowserPath(event, read.path)]))),
    type: event.type, bubbles: event.bubbles, cancelable: event.cancelable, defaultPrevented: event.defaultPrevented,
    timeStamp: number("timeStamp"), facts: Object.freeze({ trusted: event.isTrusted, cancelable: event.cancelable, bubbles: event.bubbles }),
    modifiers, target: targetSnapshot, key: string("key"), code: string("code"), repeat: boolean("repeat"), isComposing: boolean("isComposing"),
    inputType: string("inputType"), data: typeof source.data === "string" ? source.data : null,
    value: targetSnapshot.value ?? "", checked: targetSnapshot.checked ?? false, selected: (node as unknown as HTMLOptionElement)?.selected === true,
    button: number("button"), buttons: number("buttons"), clientX: number("clientX"), clientY: number("clientY"),
    pageX: number("pageX"), pageY: number("pageY"), screenX: number("screenX"), screenY: number("screenY"),
    offsetX: number("offsetX"), offsetY: number("offsetY"), movementX: number("movementX"), movementY: number("movementY"),
    pointerId: number("pointerId"), pointerType: string("pointerType"), isPrimary: boolean("isPrimary"),
    pressure: number("pressure"), tangentialPressure: number("tangentialPressure"), tiltX: number("tiltX"), tiltY: number("tiltY"),
    twist: number("twist"), width: number("width"), height: number("height"),
    deltaX: number("deltaX"), deltaY: number("deltaY"), deltaZ: number("deltaZ"), deltaMode: number("deltaMode"),
    detail: source.detail === undefined ? null : eventValue(source.detail),
    clipboardText: clipboard?.items.find(item => item.type === "text/plain")?.value ?? null,
    clipboard, dataTransfer, files: snapshotFiles(node?.files, options),
    altKey: modifiers.altKey, ctrlKey: modifiers.controlKey, metaKey: modifiers.metaKey, shiftKey: modifiers.shiftKey,
  });
}
