import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { browserScope } from "./helpers/browser.js";
import { businessFixture } from "./helpers/business-data.js";
import { openContextControl } from "../src/project/context-control.js";
import { readProjectConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";

test("Run View filters by purpose and search through shareable URLs and links a replay to its source", { timeout: 90000 }, async t => {
  const f = await businessFixture(t, {}), service = (await openContextControl(f.root, true))!;
  const business = await service.start("Business order run", "zh-CN", { purpose: "business" });
  const replay = await service.start("Replay of order run", "zh-CN", { purpose: "eval-replay", origin: { parentRunId: business.id } });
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

  // A shared URL selects the evaluation group.
  await page.goto(`${origin}/projects/test-project/tasks?purpose=eval`);
  await diagnose(() => row(replay.id).waitFor({ state: "visible" }));
  assert.equal(await row(business.id).count(), 0);
  assert.equal(await row(old.id).count(), 0);
  assert.match(await row(replay.id).innerText(), /答题重放/);

  // Navigation switches the group and keeps it in the URL.
  await diagnose(() => page.getByRole("link", { name: /用途 · 未分类/ }).click());
  await diagnose(() => row(old.id).waitFor({ state: "visible" }));
  assert.equal(new URL(page.url()).searchParams.get("purpose"), "uncategorized");
  assert.equal(await row(replay.id).count(), 0);

  // Search combines with the group and is reflected in the URL.
  await page.goto(`${origin}/projects/test-project/tasks`);
  await diagnose(() => row(business.id).waitFor({ state: "visible" }));
  await page.getByRole("searchbox").or(page.getByRole("textbox", { name: "按名称或 ID 筛选" })).first().fill("order");
  await diagnose(() => page.waitForURL(url => url.searchParams.get("q") === "order"));
  await diagnose(() => row(old.id).waitFor({ state: "detached" }));
  assert.equal(await row(business.id).count(), 1);
  assert.equal(await row(replay.id).count(), 1);

  // The replay detail shows its purpose and links to its source Run, keeping the list query.
  await page.goto(`${origin}/projects/test-project/tasks/${replay.id}?purpose=eval`);
  const facts = page.locator(".run-classification");
  await diagnose(() => facts.waitFor({ state: "visible" }));
  assert.match(await facts.innerText(), /答题重放/);
  await facts.getByRole("link", { name: business.id }).click();
  await diagnose(() => page.waitForURL(url => url.pathname.endsWith(`/tasks/${business.id}`) && url.searchParams.get("purpose") === "eval"));
  await diagnose(() => page.locator(".run-classification").filter({ hasText: "业务执行" }).waitFor());
});
