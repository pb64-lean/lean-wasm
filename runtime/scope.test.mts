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
