import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { browserScope } from "./helpers/browser.js";
import { businessFixture } from "./helpers/business-data.js";
import { openNewContextControl } from "./helpers/context-control.js";
import { readProjectConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";

test("Run View filters by tag and search through shareable URLs, and a tag in the detail opens its filtered list", { timeout: 90000 }, async t => {
  const f = await businessFixture(t, {}), service = await openNewContextControl(f.root);
  const business = await service.start("Business order run", "zh-CN", { tags: ["business"] });
  const replay = await service.start("Replay of order run", "zh-CN", { tags: ["eval", "mr-4"], origin: { parentRunId: business.id } });
  const old = await service.start("Old unlabeled run");
  const config = await readProjectConfig("test-project", f.home);
  const server = createViewServer(config);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, browser = await browserScope();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const row = (id: string) => page.locator(`[data-item-id="${id}"]`);
  const diagnose = async <T>(work: () => Promise<T>) => {
    try { return await work(); }
    catch (error) { t.diagnostic((await page.locator("body").innerText()).slice(0, 4000)); throw error; }
  };

  // A shared URL selects one tag; rows show their tags.
  await page.goto(`${origin}/projects/test-project/tasks?tag=eval`);
  await diagnose(() => row(replay.id).waitFor({ state: "visible" }));
  assert.equal(await row(business.id).count(), 0);
  assert.equal(await row(old.id).count(), 0);
  assert.match(await row(replay.id).innerText(), /eval · mr-4/);

  // The active tag filter appears in the navigation; selecting it clears the filter.
  await diagnose(() => page.getByText("标签 · eval", { exact: true }).click());
  await diagnose(() => row(old.id).waitFor({ state: "visible" }));
  assert.equal(new URL(page.url()).searchParams.get("tag"), null);

  // Search is reflected in the URL.
  await page.getByRole("searchbox").or(page.getByRole("textbox", { name: "按名称或 ID 筛选" })).first().fill("order");
  await diagnose(() => page.waitForURL(url => url.searchParams.get("q") === "order"));
  await diagnose(() => row(old.id).waitFor({ state: "detached" }));
  assert.equal(await row(business.id).count(), 1);
  assert.equal(await row(replay.id).count(), 1);

  // The detail shows the tags; the parent link keeps the list query; a tag opens the list filtered by it.
  await page.goto(`${origin}/projects/test-project/tasks/${replay.id}?tag=mr-4`);
  const facts = page.locator(".run-classification");
  await diagnose(() => facts.waitFor({ state: "visible" }));
  await facts.getByRole("link", { name: business.id }).click();
  await diagnose(() => page.waitForURL(url => url.pathname.endsWith(`/tasks/${business.id}`) && url.searchParams.get("tag") === "mr-4"));
  await diagnose(() => page.locator(".run-classification").getByRole("link", { name: "business" }).click());
  await diagnose(() => page.waitForURL(url => url.pathname.endsWith("/tasks") && url.searchParams.get("tag") === "business"));
  await diagnose(() => row(business.id).waitFor({ state: "visible" }));
  assert.equal(await row(replay.id).count(), 0);
});
