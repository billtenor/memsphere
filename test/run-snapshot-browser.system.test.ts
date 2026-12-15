import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { browserScope } from "./helpers/browser.js";
import { businessFixture } from "./helpers/business-data.js";
import { openNewContextControl } from "./helpers/context-control.js";
import { readProjectConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";
import type { Run } from "../src/context_control/types.js";

test("the Run detail shows a snapshot's source and cut points; an ordinary Run shows none", { timeout: 90000 }, async t => {
  const f = await businessFixture(t, {}), service = await openNewContextControl(f.root);
  const plain = await service.start("Ordinary run", "zh-CN", { tags: ["business"] });
  const copy = await service.start("Snapshot run", "zh-CN", { tags: ["eval"] });
  const at = [{ artifactId: "artifact-a", stage: "reviewed" }, { artifactId: "artifact-b", stage: "submitted" }];
  const row = (await service.stores.run.get({}, copy.id))!;
  await service.stores.run.update({}, copy.id, { ...row.value as Run, origin: { snapshot: { sourceProject: "source-project", sourceStoreSet: "context_control-local", sourceRunId: "run-source",
    sourceStores: { run: "filesystem:source" }, at: JSON.stringify(at), mode: "full", claimExternalId: "external-claim", claimDigest: "0".repeat(64), requestDigest: "0".repeat(64) } } }, { expectedRevision: row.revision });

  const config = await readProjectConfig("test-project", f.home);
  const server = createViewServer(config);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, browser = await browserScope();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const diagnose = async <T>(work: () => Promise<T>) => {
    try { return await work(); }
    catch (error) { t.diagnostic((await page.locator("body").innerText()).slice(0, 4000)); throw error; }
  };

  await page.goto(`${origin}/projects/test-project/tasks/${copy.id}`);
  const facts = page.locator(".run-classification");
  await diagnose(() => facts.getByText("快照来源", { exact: true }).waitFor({ state: "visible" }));
  const text = await facts.innerText();
  assert.match(text, /source-project \/ context_control-local \/ run-source · full/);
  assert.match(text, /artifact-a · reviewed/);
  assert.match(text, /artifact-b · submitted/);
  assert.equal(await facts.getByRole("link", { name: "run-source" }).count(), 0, "the source lives elsewhere and is not linked");

  await page.goto(`${origin}/projects/test-project/tasks/${plain.id}`);
  await diagnose(() => facts.getByRole("link", { name: "business" }).waitFor({ state: "visible" }));
  assert.equal(await facts.getByText("快照来源", { exact: true }).count(), 0);
});
