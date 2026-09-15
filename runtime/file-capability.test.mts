import assert from "node:assert/strict";
import test from "node:test";
import { BrowserFiles } from "./file-capability.mjs";
import { OpaqueHandleTable } from "./handles.mjs";
import { ResourceScope } from "./scope.mjs";

test("component files are usable by descendant tasks but not siblings or ancestors", async () => {
  const root = new ResourceScope();
  const component = root.fork();
  const task = component.fork().fork();
  const sibling = root.fork();
  const handles = new OpaqueHandleTable();
  const files = new BrowserFiles(handles);
  const file = new File(["hello"], "hello.txt");
  const handle = files.retain(component, file);
  assert.equal(files.retain(component, file), handle);
  assert.equal(new TextDecoder().decode(await files.read(task, handle, 1n, 3n, 1024)), "ell");
  for (const other of [sibling, root]) {
    await assert.rejects(files.read(other, handle, 0n, 5n, 1024), /another resource scope/);
    await assert.rejects(files.release(other, handle), /another resource scope/);
  }
  assert.equal(new TextDecoder().decode(await files.read(component, handle, 0n, 5n, 1024)), "hello");
  await files.release(task, handle);
  await assert.rejects(files.read(component, handle, 0n, 5n, 1024), /stale/);
  const next = files.retain(component, file);
  assert.notDeepEqual(next, handle);
  await component.dispose();
  await assert.rejects(files.read(sibling, next, 0n, 5n, 1024));
  assert.equal(handles.size, 0);
  await root.dispose();
  await handles.dispose();
});

test("file reads reject a result after their owner is disposed", async () => {
  const component = new ResourceScope();
  const task = component.fork();
  const handles = new OpaqueHandleTable();
  const files = new BrowserFiles(handles);
  let finish!: (value: ArrayBuffer) => void;
  const bytes = new Promise<ArrayBuffer>(resolve => { finish = resolve; });
  const file = { size: 3, slice: () => ({ arrayBuffer: () => bytes }) } as unknown as File;
  const handle = files.retain(component, file);
  const pending = files.read(task, handle, 0n, 3n, 1024);
  await component.dispose();
  finish(new Uint8Array([1, 2, 3]).buffer);
  await assert.rejects(pending);
  assert.equal(handles.size, 0);
  await handles.dispose();
});
