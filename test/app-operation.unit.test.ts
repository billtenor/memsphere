import assert from "node:assert/strict";
import test from "node:test";

import { appMemoryChanges, appTargetComplete, diffAppMemories } from "../src/app/operation.js";
import { appStateSchema } from "../src/app/state.js";
import { appOperationOf, isPackageManagedChangeIntent } from "../src/memory/changeset.js";

const asset = (key: string, digest: string, kind = "concepts") => ({ key, path: `${kind}/app-0-${key}.yaml`, reference: `${kind}/${key}`, digest });

test("upgrade Memory follows the release by asset key: create, update, delete, keep and a kind change moves", () => {
  const previous = [asset("same", "a"), asset("changed", "b"), asset("gone", "c"), asset("moved", "d")];
  const next = [asset("same", "a"), asset("changed", "b2"), asset("new", "e"), asset("moved", "d", "statements")];
  assert.deepEqual(diffAppMemories(previous, next), [
    { operation: "write", ...asset("changed", "b2") },
    { operation: "write", ...asset("new", "e") },
    { operation: "delete", key: "moved", path: "concepts/app-0-moved.yaml", reference: "concepts/moved" },
    { operation: "write", ...asset("moved", "d", "statements") },
    { operation: "delete", key: "gone", path: "concepts/app-0-gone.yaml", reference: "concepts/gone" }
  ]);
  assert.deepEqual(diffAppMemories(previous, previous), []);
  assert.deepEqual(appMemoryChanges(diffAppMemories(previous, next), previous), {
    created: ["concepts/new", "statements/moved"], updated: ["concepts/changed"], removed: ["concepts/moved", "concepts/gone"]
  });
});

test("a target is complete only when every observed location holds its result", () => {
  const write = { operation: "write" as const, ...asset("x", "d1") };
  const remove = { operation: "delete" as const, key: "x", path: write.path, reference: write.reference };
  assert.equal(appTargetComplete(write, ["d1"]), true);
  assert.equal(appTargetComplete(write, ["d1", "d0"]), false, "Managed: the published revision is not written yet");
  assert.equal(appTargetComplete(write, [undefined]), false);
  assert.equal(appTargetComplete(remove, [undefined, undefined]), true);
  assert.equal(appTargetComplete(remove, [undefined, "d1"]), false, "Managed: still published");
});

test("an operation recorded before upgrade and uninstall existed reads as an installation of every Memory asset", () => {
  const state = appStateSchema.parse({ schemaVersion: 1, revision: 3, memoryRoot: "/m", installations: {},
    operations: { "example.app": { id: "op-1", packageDigest: "p", memories: [asset("intro", "d")], changeId: "c" } } });
  assert.deepEqual(state.operations["example.app"], { id: "op-1", kind: "install", packageDigest: "p", memories: [asset("intro", "d")],
    changeId: "c", targets: [{ operation: "write", ...asset("intro", "d") }] });
});

test("App ChangeSet intents share the package path and expose their App operation", () => {
  for (const intent of ["market_import", "app_install", "app_upgrade", "app_uninstall"] as const) assert.equal(isPackageManagedChangeIntent(intent), true);
  assert.equal(isPackageManagedChangeIntent("system_upgrade"), false);
  assert.equal(isPackageManagedChangeIntent(undefined), false);
  const payload = { appId: "example.app", operationId: "op-1", packageDigest: "p" };
  assert.deepEqual(appOperationOf({ intent: "app_uninstall", app_uninstall: payload }), { appId: "example.app", operationId: "op-1" });
  assert.deepEqual(appOperationOf({ intent: "app_upgrade", app_upgrade: payload }), { appId: "example.app", operationId: "op-1" });
  assert.equal(appOperationOf({ intent: "market_import" }), undefined);
});
