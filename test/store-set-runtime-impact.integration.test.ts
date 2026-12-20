import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { openContextControl } from "../src/project/context-control.js";
import { executeStoreSet, previewStoreSet, type StoreSetRequest } from "../src/project/store-sets/activation.js";
import { createActivationDeps } from "../src/project/store-sets/runtime-deps.js";
import { DEFAULT_CONTEXT_CONTROL_STORE_SET } from "../src/project/store-sets/definitions.js";

const deps = createActivationDeps();
const known = { status: "known", ids: [] };
const businessStoreSet = { template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory: "data/{{name}}" } }, members: { records: { name: "set-records" } } };

async function apply(t: TestContext, root: string, request: StoreSetRequest) {
  const context = { signal: t.signal };
  await executeStoreSet(context, root, request, (await previewStoreSet(context, root, request, deps)).preview.digest, deps);
}
const preview = (t: TestContext, root: string, request: StoreSetRequest) => previewStoreSet({ signal: t.signal }, root, request, deps);

async function projectWithRunningRun(t: TestContext) {
  const f = await initializedContextFixture(t, { "record.json": { type: "object" } });
  const run = await (await openContextControl(f.root))!.start("running");
  return { root: f.root, runId: run.id };
}

test("deactivating the context_control StoreSet lists the running Run and reports frozen-target impact as known and empty", async t => {
  const { root, runId } = await projectWithRunningRun(t);
  const impact = (await preview(t, root, { kind: "deactivate", storeSetId: DEFAULT_CONTEXT_CONTROL_STORE_SET })).preview.runtime;
  assert.deepEqual(impact.runs, { status: "known", ids: [runId] }, "the running Run is the real impact");
  assert.deepEqual(impact.procedures, known, "context_control Stores are never frozen write targets; a completed scan is known");
});

test("with no active context_control StoreSet, activating it reports no affected Runs as known", async t => {
  const { root } = await projectWithRunningRun(t);
  await apply(t, root, { kind: "deactivate", storeSetId: DEFAULT_CONTEXT_CONTROL_STORE_SET });
  const impact = (await preview(t, root, { kind: "activate", storeSetId: DEFAULT_CONTEXT_CONTROL_STORE_SET })).preview.runtime;
  assert.deepEqual(impact.runs, known, "no Run is readable, so none is affected");
  assert.deepEqual(impact.procedures, known, "only context_control Stores change, which no Run freezes as a target");
});

test("with no active context_control StoreSet, changing a business Store reports frozen-target impact as unknown with the reason", async t => {
  const { root } = await projectWithRunningRun(t);
  await executeStoreSet({ signal: t.signal }, root, { kind: "create", storeSetId: "biz", definition: businessStoreSet }, undefined, deps);
  await apply(t, root, { kind: "deactivate", storeSetId: DEFAULT_CONTEXT_CONTROL_STORE_SET });
  const impact = (await preview(t, root, { kind: "activate", storeSetId: "biz" })).preview.runtime;
  assert.deepEqual(impact.runs, known, "no Run is readable, so none is affected now");
  assert.deepEqual(impact.procedures, { status: "unknown", ids: [], reason: "No active StoreSet provides context_control; running Runs cannot be checked" },
    "hidden Runs may have frozen this business Store, so the impact is unknown and says why");
});

test("when the context_control Runs cannot be read, changing a business Store reports runs and frozen-target impact as unknown with the read error as the reason", async t => {
  const { root } = await projectWithRunningRun(t);
  await executeStoreSet({ signal: t.signal }, root, { kind: "create", storeSetId: "biz", definition: businessStoreSet }, undefined, deps);
  await writeFile(join(root, "data/context_control/runs/damaged.json"), "{ not json");
  const impact = (await preview(t, root, { kind: "activate", storeSetId: "biz" })).preview.runtime;
  assert.equal(impact.runs.status, "unknown", "a failed scan is never reported as known");
  assert.match(impact.runs.reason ?? "", /JSON/, "the reason is the parse error of the damaged record");
  assert.deepEqual(impact.procedures, { status: "unknown", ids: [], reason: impact.runs.reason },
    "without the running Runs, frozen targets on the business Store cannot be checked, for the same reason");
});
