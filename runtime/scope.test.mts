import assert from "node:assert/strict";
import test from "node:test";
import { ResourceScope } from "./scope.mjs";

test("resource scopes abort first and release every resource in reverse order", async () => {
  const scope = new ResourceScope();
  const actions: string[] = [];
  scope.signal.addEventListener("abort", () => actions.push("abort"));
  scope.defer(() => { actions.push("first"); });
  scope.defer(async () => { actions.push("second"); throw new Error("second failed"); });
  scope.defer(() => { actions.push("third"); });
  const disposal = scope.dispose("finished");
  assert.equal(scope.state, "disposing");
  assert.strictEqual(scope.dispose(), disposal);
  await assert.rejects(disposal, (error: unknown) => error instanceof AggregateError && error.errors.length === 1);
  assert.deepEqual(actions, ["abort", "third", "second", "first"]);
  assert.equal(scope.state, "disposed");
});

test("abort-listener reentrancy observes the one ordered disposal", async () => {
  const scope = new ResourceScope();
  const actions: string[] = [];
  let reentrant: Promise<void> | undefined;
  scope.signal.addEventListener("abort", () => {
    actions.push("abort");
    reentrant = scope.dispose();
  });
  scope.defer(() => { actions.push("first"); });
  scope.defer(async () => {
    actions.push("second:start");
    await Promise.resolve();
    actions.push("second:end");
  });

  const disposal = scope.dispose("reentrant");
  assert.strictEqual(reentrant, disposal);
  assert.deepEqual(actions, ["abort"]);
  await disposal;
  assert.deepEqual(actions, ["abort", "second:start", "second:end", "first"]);
  assert.equal(scope.state, "disposed");
});

test("child scopes and guarded callbacks follow parent lifetime", async () => {
  const parent = new ResourceScope();
  const child = parent.fork();
  let calls = 0;
  const guarded = child.guard(() => ++calls);
  assert.equal(guarded(), 1);
  await parent.dispose();
  assert.equal(child.state, "disposed");
  assert.equal(guarded(), undefined);
  assert.equal(calls, 1);
  assert.throws(() => parent.defer(() => {}), /not active/);
});

test("registered cleanup can be removed without waiting for scope disposal", async () => {
  const scope = new ResourceScope();
  let calls = 0;
  const unregister = scope.defer(() => { calls += 1; });
  unregister();
  unregister();
  await scope.dispose();
  assert.equal(calls, 0);
});
