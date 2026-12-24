// The archived Run list and the archive StoreSets in a real browser over the real View service.
import assert from "node:assert/strict";
import { once } from "node:events";
import { rename, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Page } from "playwright";
import { createViewServer } from "../src/commands/view.js";
import { readProjectConfig } from "../src/config.js";
import { openContextControl } from "../src/project/context-control.js";
import { browserScope } from "./helpers/browser.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { migrateArchivedRuns, openRunArchive } from "../src/project/run-archive.js";
import { activateArchive } from "./helpers/run-archive.js";

/** 32 Runs archived before the archive Stores were enabled. The page, the check and the server stop before the fixture is removed. */
async function archivedPage(t: TestContext, check: (page: Page, f: { root: string; base: string; ids: string[] }) => Promise<void>) {
  const f = await initializedContextFixture(t), browser = await browserScope();
  let server: Server | undefined, stopping: Promise<void> | undefined;
  const work = (async () => {
    const service = (await openContextControl(f.root, true))!, ids: string[] = [];
    for (let index = 1; index <= 32; index++) {
      t.signal.throwIfAborted();
      const { id } = await service.start(`存量 ${String(index).padStart(2, "0")}`);
      await service.finish(id); await service.archive(id); ids.push(id);
    }
    server = createViewServer(await readProjectConfig("test-project", f.home));
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    t.signal.throwIfAborted();
    const page = await browser.newPage(); page.setDefaultTimeout(15_000);
    t.signal.throwIfAborted();
    await check(page, { root: f.root, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/test-project`, ids });
  })();
  // Closing the page rejects what the check still waits for, so the check ends before the server does.
  const stop = () => stopping ??= (async () => {
    try { await browser.close(); }
    finally { await work.catch(() => undefined); await browser.close(); if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve())); }
  })();
  f.beforeCleanup(stop);
  try { await work; } finally { await stop(); }
}
const rows = (page: Page) => page.locator(".mem-view-list-item[data-item-id^='run-']:not([data-item-id='run-list-more'])");
const filter = (page: Page) => page.locator(".mem-view-list-filter input");

test("the archived list loads page by page, filters what is loaded, finds a complete Run ID and explains restoring", { timeout: 90_000 }, async t => {
  await archivedPage(t, async (page, { root, base, ids }) => {
    await page.goto(`${base}/tasks?status=archived`);
    await page.getByText("已加载 30 条", { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 30);
    // The oldest Run is on the next page: a name only searches what is loaded, a complete ID searches everything.
    await filter(page).fill("存量 01");
    await page.getByText("仅搜索已加载的 30 条", { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 0);
    await page.getByRole("button", { name: "加载更多", exact: true }).click();
    await page.getByText("仅搜索已加载的 32 条", { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 1);
    await page.goto(`${base}/tasks?status=archived&q=${ids[0]}`);
    await page.locator(`[data-item-id="${ids[0]}"]`).waitFor();
    assert.equal(await rows(page).count(), 1);

    await activateArchive(root); await migrateArchivedRuns(await openRunArchive(root));
    await page.goto(`${base}/tasks?status=archived`);
    await page.getByText("已加载 30 条", { exact: true }).waitFor();

    // Restoring moves data, so it is explained first.
    await page.goto(`${base}/tasks/${ids[0]}?status=archived`);
    await page.getByRole("button", { name: "恢复归档", exact: true }).click();
    const dialog = page.getByRole("dialog"); await dialog.getByText("归档位置中的数据会移回当前位置", { exact: false }).waitFor();
    await dialog.getByRole("button", { name: "恢复归档", exact: true }).click();
    await page.getByRole("button", { name: "归档", exact: true }).first().waitFor();
    assert.equal(new URL(page.url()).searchParams.get("status"), "done");

    // An unreachable archive is an error with a retry, never an empty list; other lists keep working.
    const runs = join(root, "data/context_control_archive/runs");
    await rename(runs, `${runs}.off`); await writeFile(runs, "");
    await page.goto(`${base}/tasks?status=archived`);
    await page.getByRole("button", { name: "重试" }).waitFor();
    await page.goto(`${base}/tasks?status=done`);
    await page.locator(`[data-item-id="${ids[0]}"]`).waitFor();
    // The global search says it could not look there instead of finding nothing.
    await page.locator("[data-view-search-trigger]").click();
    await page.locator("[data-view-search-input]").fill(ids[1]);
    await page.locator(".view-shell-search-result").filter({ hasText: "无法查找已归档的 Run" }).click();
    await page.getByRole("button", { name: "重试" }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("q"), ids[1]);
  });
});

test("Settings groups the archive StoreSets and copies one StoreSet to another", { timeout: 90_000 }, async t => {
  await archivedPage(t, async (page, { base }) => {
    await page.goto(`${base}/settings/stores`);
    await page.getByRole("heading", { name: "上下文控制归档", exact: true }).waitFor();
    const source = page.locator('[data-store-set="context_control-local"]');
    await source.getByRole("button", { name: "复制", exact: true }).click();
    const definition = page.locator("#storeset-definition");
    await definition.fill((await definition.inputValue()).replace(/"directory": "[^"]*"/, '"directory": "backup/{{name}}"'));
    await page.locator('[data-action="storeset-confirm"]').click();
    await page.locator('[data-store-set="context_control-local-copy"]').waitFor();

    await page.getByRole("button", { name: "迁移数据", exact: true }).click();
    await page.locator("#storeset-migrate-from").selectOption("context_control-local");
    // Only StoreSets with the same Stores can be chosen; one that is not active asks for its parameters.
    assert.deepEqual((await page.locator("#storeset-migrate-to option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))).sort(), ["", "context_control-local-copy", "context_control-tos"]);
    await page.locator("#storeset-migrate-to").selectOption("context_control-tos");
    await page.locator('[data-storeset-param="bucket"]').waitFor();
    await page.locator("#storeset-migrate-to").selectOption("context_control-local-copy");
    await page.locator('[data-action="storeset-migrate-run"]').click();
    await page.getByText("迁移完成", { exact: false }).waitFor();
    assert.match(await page.locator("[data-storeset-migration-result]").innerText(), /context_control\/runs\s+复制 32，已有相同 0，冲突 0/);
    await page.locator("[data-storeset-panel] footer").getByRole("button", { name: "关闭" }).click();
    assert.equal(await source.getByRole("button", { name: "已生效" }).count(), 1);
  });
});
