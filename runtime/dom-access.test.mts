import assert from "node:assert/strict";
import test from "node:test";
import {accessDom, domSelection} from "./dom-access.mjs";
import {createDomCapability} from "./dom.mjs";
import {BrowserEffectProvider} from "./effect-provider.mjs";
import {eventReads, snapshotBrowserEvent} from "./event-snapshot.mjs";
import {decodeHostRequest, encodeHostRequest} from "./host-protocol.mjs";
import type {HostOperationWire} from "./host-protocol.mjs";

test("DOM access preserves structured values and awaits methods with their receiver", async () => {
  class Rect { toJSON() { return {x: 2, y: 3, width: 40, height: 50}; } }
  const node = {localName: "custom-player", ownerDocument: {defaultView: {DOMRectReadOnly: Rect}},
    scrollTop: 12, value: {items: ["λ", 7]},
    async move(delta: number) { this.scrollTop += delta; return {position: this.scrollTop}; },
    pause() {}, getBoundingClientRect() { return new Rect(); }};
  const target = node as unknown as Element;
  const value = await accessDom(target, {operation: "read", payload: {name: "value"}});
  node.value.items.push(8);
  assert.deepEqual(value, {items: ["λ", 7]});
  await accessDom(target, {operation: "write", payload: {name: "scrollTop", value: "125.5"}});
  assert.equal(node.scrollTop, 125.5);
  assert.deepEqual(await accessDom(target, {operation: "invoke", payload: {name: "move", arguments: "[4.5]"}}), {position: 130});
  assert.equal(await accessDom(target, {operation: "invoke", payload: {name: "pause", arguments: "[]"}}), null);
  assert.deepEqual(await accessDom(target, {operation: "invoke", payload: {name: "getBoundingClientRect", arguments: "[]"}}), {x: 2, y: 3, width: 40, height: 50});
  for (const name of ["constructor", "__proto__", "prototype", "move"]) {
    await assert.rejects(accessDom(target, {operation: "read", payload: {name}}));
  }
  for (const name of ["__proto__", "constructor", "prototype"]) {
    await assert.rejects(accessDom(target, {operation: "write", payload: {name, value: '"bad"'}}));
  }
  for (const name of ["constructor", "Function", "eval"]) {
    await assert.rejects(accessDom(target, {operation: "invoke", payload: {name, arguments: "[]"}}));
  }
  await assert.rejects(accessDom(target, {operation: "invoke", payload: {name: "move", arguments: "{}"}}), /array/);
});

test("DOM control selection preserves backwards ranges and checks UTF-16 offsets", async () => {
  const node = {localName: "textarea", value: "a🙂bc", selectionStart: 1, selectionEnd: 4, selectionDirection: "backward",
    setSelectionRange(start: number, end: number, direction: string) {
      this.selectionStart = start; this.selectionEnd = end; this.selectionDirection = direction;
    }};
  const target = node as unknown as Element;
  assert.deepEqual(await accessDom(target, {operation: "getSelection", payload: null}), {
    anchor: {path: [], offset: 4}, focus: {path: [], offset: 1},
  });
  await accessDom(target, {operation: "setSelection", payload: {anchor: {path: [], offset: 5}, focus: {path: [], offset: 3}}});
  assert.deepEqual([node.selectionStart, node.selectionEnd, node.selectionDirection], [3, 5, "backward"]);
  await assert.rejects(accessDom(target, {operation: "setSelection", payload: {anchor: {path: [], offset: 6}, focus: {path: [], offset: 0}}}), /outside/);
  assert.throws(() => domSelection({anchor: {path: [-1], offset: 0}, focus: {path: [], offset: 0}}), /non-negative/);
});

test("DOM access wire encodings preserve JSON source and reject malformed values", () => {
  const target = {slot: 2, generation: 1};
  const operations: HostOperationWire[] = [
    {kind: "domCall", target, operation: "read", payload: {name: "scrollTop"}},
    {kind: "domCall", target, operation: "write", payload: {name: "value", value: '{"$binary":4}'}},
    {kind: "domCall", target, operation: "invoke", payload: {name: "scrollTo", arguments: '[{"top":20}]'}},
    {kind: "domCall", target, operation: "getSelection", payload: null},
    {kind: "domCall", target, operation: "setSelection", payload: {anchor: {path: [0], offset: 1}, focus: {path: [0], offset: 3}}},
  ];
  for (const operation of operations) {
    const request = {version: 2 as const, requestId: "1", scope: {slot: 1, generation: 1}, operation};
    assert.deepEqual(decodeHostRequest(encodeHostRequest(request)), request);
  }
  for (const operation of [
    {kind: "domCall", target, operation: "read", payload: {name: "constructor"}},
    {kind: "domCall", target, operation: "invoke", payload: {name: "scrollTo", arguments: "{}"}},
    {kind: "domCall", target, operation: "write", payload: {name: "value", value: '{"x":1,"x":2}'}},
  ]) assert.throws(() => decodeHostRequest({version: 2, requestId: "1", scope: target, operation}));
});

test("DOM method completions cannot outlive their owner", async () => {
  for (const action of ["cancel", "scope"] as const) {
    let finish!: (value: number) => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => {started = resolve;});
    const target = {ownerDocument: {defaultView: {}}, wait: () => new Promise<number>(resolve => {finish = resolve; started();})} as unknown as Element;
    const provider = new BrowserEffectProvider({dom: createDomCapability({} as Document)}, {allowedCapabilities: ["dom"]});
    const scope = provider.openScope();
    const handle = provider.retainDomNode(scope, target);
    const pending = provider.handle({version: 2, requestId: "1", scope,
      operation: {kind: "domCall", target: handle, operation: "invoke", payload: {name: "wait", arguments: "[]"}}});
    await ready;
    if (action === "cancel") provider.cancel(scope, "1"); else await provider.closeScope(scope);
    const completion = await pending;
    assert.equal(completion.kind, "failure");
    if (completion.kind === "failure") assert.equal(completion.error.code, action === "cancel" ? "cancelled" : "disposed");
    finish(42);
    assert.equal(await pending, completion);
    assert.equal(provider.pending, 0);
    await provider.dispose();
  }
});

test("declared event reads copy native target and custom detail properties at dispatch", () => {
  const target = {scrollTop: 175.5};
  const detail = {selected: {id: "row-7", values: [1, 2]}};
  const event = {type: "virtual-scroll", target, currentTarget: {clientHeight: 400}, detail} as unknown as Event;
  const reads = eventReads([
    {name: "top", path: ["target", "scrollTop"]},
    {name: "height", path: ["currentTarget", "clientHeight"]},
    {name: "selection", path: ["detail", "selected"]},
    {name: "absent", path: ["detail", "missing"]},
  ]);
  const snapshot = snapshotBrowserEvent(event, target as unknown as EventTarget, {reads});
  target.scrollTop = 0; detail.selected.values.push(3);
  assert.deepEqual(snapshot.properties, {top: 175.5, height: 400, selection: {id: "row-7", values: [1, 2]}, absent: null});
  assert.throws(() => eventReads([{name: "x", path: ["target"]}, {name: "x", path: ["detail"]}]), /Invalid/);
  assert.throws(() => eventReads([{name: "x", path: ["constructor"]}]), /reserved/);
  assert.throws(() => snapshotBrowserEvent(event, target as unknown as EventTarget, {reads: [{name: "x", path: ["target", "toString"]}]}));
});
