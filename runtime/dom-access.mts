import {browserMember, eventValue as browserValue} from "./event-snapshot.mjs";
import type {EventValue as BrowserValue} from "./event-snapshot.mjs";
import {CapabilityError} from "./errors.mjs";
import {parseStrictJson} from "./strict-json.mjs";

export interface DomSelectionPoint { readonly path: readonly number[]; readonly offset: number }
export interface DomSelection { readonly anchor: DomSelectionPoint; readonly focus: DomSelectionPoint }
export type DomAccess =
  | {readonly operation: "read"; readonly payload: {readonly name: string}}
  | {readonly operation: "write"; readonly payload: {readonly name: string; readonly value: string}}
  | {readonly operation: "invoke"; readonly payload: {readonly name: string; readonly arguments: string}}
  | {readonly operation: "getSelection"; readonly payload: null}
  | {readonly operation: "setSelection"; readonly payload: DomSelection};

function offset(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError("Selection offsets must be non-negative safe integers");
  return value as number;
}

export function domSelection(value: unknown): DomSelection {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== 2 || !("anchor" in value) || !("focus" in value)) throw new TypeError("Invalid DOM selection");
  const point = (value: unknown): DomSelectionPoint => {
    if (value === null || typeof value !== "object" || Object.keys(value).length !== 2 ||
        !("path" in value) || !("offset" in value) || !Array.isArray(value.path) || value.path.length > 256) throw new TypeError("Invalid selection point");
    return Object.freeze({path: Object.freeze(value.path.map(offset)), offset: offset(value.offset)});
  };
  return Object.freeze({anchor: point(value.anchor), focus: point(value.focus)});
}

function control(target: Element): HTMLInputElement | HTMLTextAreaElement | undefined {
  return target.localName === "input" || target.localName === "textarea" ? target as HTMLInputElement | HTMLTextAreaElement : undefined;
}

function nodePoint(root: Element, node: Node, offset: number): DomSelectionPoint {
  const path: number[] = [];
  let current = node;
  while (current !== root) {
    if (path.length >= 256 || current.parentNode === null) throw new TypeError("Selection is outside its target");
    const parent = current.parentNode;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, current));
    current = parent;
  }
  return {path, offset};
}

function selection(target: Element): DomSelection | null {
  const input = control(target);
  if (input) {
    if (input.selectionStart === null || input.selectionEnd === null) return null;
    const [anchor, focus] = input.selectionDirection === "backward"
      ? [input.selectionEnd, input.selectionStart] : [input.selectionStart, input.selectionEnd];
    return {anchor: {path: [], offset: anchor}, focus: {path: [], offset: focus}};
  }
  const value = target.ownerDocument.getSelection();
  if (!value?.anchorNode || !value.focusNode || !target.contains(value.anchorNode) || !target.contains(value.focusNode)) return null;
  return {anchor: nodePoint(target, value.anchorNode, value.anchorOffset), focus: nodePoint(target, value.focusNode, value.focusOffset)};
}

function select(target: Element, value: DomSelection): void {
  const input = control(target);
  if (input) {
    if (value.anchor.path.length || value.focus.path.length || value.anchor.offset > input.value.length || value.focus.offset > input.value.length) throw new TypeError("Selection is outside its control");
    input.setSelectionRange(Math.min(value.anchor.offset, value.focus.offset), Math.max(value.anchor.offset, value.focus.offset),
      value.anchor.offset > value.focus.offset ? "backward" : "forward");
    return;
  }
  const resolve = (point: DomSelectionPoint): Node => {
    let node: Node = target;
    for (const index of point.path) {
      const child = node.childNodes[index];
      if (!child) throw new TypeError("Selection path does not exist");
      node = child;
    }
    const length = node.nodeType === 3 || node.nodeType === 4 || node.nodeType === 8 ? node.textContent?.length ?? 0 : node.childNodes.length;
    if (point.offset > length) throw new TypeError("Selection offset is outside its node");
    return node;
  };
  const anchor = resolve(value.anchor);
  const focus = resolve(value.focus);
  const current = target.ownerDocument.getSelection();
  if (!current) throw new CapabilityError("dom", "unavailable", "Document selection is unavailable");
  current.setBaseAndExtent(anchor, value.anchor.offset, focus, value.focus.offset);
}

export async function accessDom(target: Element, access: DomAccess): Promise<BrowserValue> {
  switch (access.operation) {
    case "read": return browserValue(Reflect.get(target, browserMember(access.payload.name)));
    case "write": {
      const name = browserMember(access.payload.name);
      const value = browserValue(parseStrictJson(access.payload.value));
      if (!Reflect.set(target, name, value)) throw new TypeError("DOM property is not writable");
      return null;
    }
    case "invoke": {
      const name = browserMember(access.payload.name);
      const method = Reflect.get(target, name);
      if (typeof method !== "function") throw new TypeError("DOM member is not a method");
      const args = browserValue(parseStrictJson(access.payload.arguments));
      if (!Array.isArray(args)) throw new TypeError("DOM method arguments must be an array");
      const result: unknown = await Reflect.apply(method, target, args as unknown[]);
      if (result === undefined) return null;
      const Rect = target.ownerDocument.defaultView?.DOMRectReadOnly;
      if (Rect && result instanceof Rect) return browserValue(result.toJSON());
      return browserValue(result);
    }
    case "getSelection": return browserValue(selection(target));
    case "setSelection": select(target, domSelection(access.payload)); return null;
  }
}
