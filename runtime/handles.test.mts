import assert from "node:assert/strict";
import test from "node:test";
import { HandleError } from "./errors.mjs";
import { OpaqueHandleTable } from "./handles.mjs";
import { ResourceScope } from "./scope.mjs";

test("opaque handles reject stale generations after a slot is reused", async () => {
  const scope = new ResourceScope();
  const handles = new OpaqueHandleTable();
  const cleaned: string[] = [];
  const first = handles.retain(scope, "host-object", { name: "first" }, value => { cleaned.push(value.name); });
  assert.equal(handles.get<{ name: string }>(first, "host-object").name, "first");
  assert.throws(() => handles.get(first, "worker"), (error: unknown) =>
    error instanceof HandleError && error.code === "wrong-kind");

  await handles.release(first);
  const second = handles.retain(scope, "host-object", { name: "second" }, value => { cleaned.push(value.name); });
  assert.equal(second.slot, first.slot);
  assert.notEqual(second.generation, first.generation);
  assert.throws(() => handles.get(first), (error: unknown) =>
    error instanceof HandleError && error.code === "stale-handle");

  await scope.dispose();
  assert.deepEqual(cleaned, ["first", "second"]);
  assert.equal(handles.size, 0);
});

test("aborting an undelivered worker handle invalidates it immediately and preserves cleanup failures", async () => {
  const scope = new ResourceScope();
  const handles = new OpaqueHandleTable();
  const controller = new AbortController();
  const failure = new Error("worker cleanup failed");
  const worker = handles.retain(scope, "worker", {}, async () => { throw failure; });
  handles.releaseOnAbort(worker, controller.signal);
  controller.abort();
  assert.equal(handles.size, 0);
  await assert.rejects(scope.dispose(), (error: unknown) =>
    error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === failure);
});

test("a scoped handle table releases every retained value and then rejects access", async () => {
  const scope = new ResourceScope();
  const handles = OpaqueHandleTable.scoped(scope);
  let cleanups = 0;
  const handle = handles.retain(scope, "callback", () => {}, () => { cleanups += 1; });
  assert.equal(handles.has(handle, "callback"), true);
  await scope.dispose();
  assert.equal(cleanups, 1);
  assert.equal(handles.disposed, true);
  assert.throws(() => handles.get(handle), (error: unknown) =>
    error instanceof HandleError && error.code === "table-disposed");
});
