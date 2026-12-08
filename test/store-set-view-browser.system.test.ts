// Real View service and browser over a migrated Project: StoreSet settings flows.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Page } from "playwright";
import { browserScope, type TestBrowser } from "./helpers/browser.js";
import { migratedFixture } from "./helpers/store-set-cli.js";
import { readProjectConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";
import { createBusinessStore } from "../src/project/business-stores.js";
import { executeStoreSet, previewStoreSet, type StoreSetRequest } from "../src/project/store-sets/activation.js";
import { createActivationDeps } from "../src/project/store-sets/runtime-deps.js";
import { readBusinessProject } from "../src/project/business-stores.js";
import { openContextControl } from "../src/project/context-control.js";

const set = (members: Record<string, string>, directory = "data/{{name}}") => ({
  template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory } },
  members: Object.fromEntries(Object.entries(members).map(([id, name]) => [id, name ? { name } : {}]))
});

async function withStoreSetPage(t: TestContext, check: (page: Page, root: string) => Promise<void>) {
  const f = await migratedFixture(t, { "record.json": { type: "object" } });
  const deps = createActivationDeps();
  const apply = async (request: StoreSetRequest) => executeStoreSet({}, f.root, request, (await previewStoreSet({}, f.root, request, deps)).preview.digest, deps);
  await executeStoreSet({}, f.root, { kind: "create", storeSetId: "ab", definition: set({ "biz/a": "ab-a", "biz/b": "ab-b" }) }, undefined, deps);
  await executeStoreSet({}, f.root, { kind: "create", storeSetId: "aonly", definition: set({ "biz/a": "only-a" }) }, undefined, deps);
  const param = set({ "biz/p": "" }, "data/{{dir}}") as { members: Record<string, Record<string, string>> };
  param.members["biz/q"] = { dir: "fixed" };
  await executeStoreSet({}, f.root, { kind: "create", storeSetId: "param", definition: param }, undefined, deps);
  // A context_control group whose runs location already holds a record.
  const cc = { template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: "data/cc2/{{name}}" } },
    members: Object.fromEntries(["runs", "steps", "artifacts", "externals", "reviews"].map(n => [`context_control/${n}`, { entity: n.slice(0, -1), name: n }])) };
  await executeStoreSet({}, f.root, { kind: "create", storeSetId: "cc2", definition: cc }, undefined, deps);
  const seed = await (await openContextControl(f.root))!.start("seed");
  await mkdir(join(f.root, "data/cc2/runs"), { recursive: true });
  await copyFile(join(f.root, "data/context_control/runs", `${seed.id}.json`), join(f.root, "data/cc2/runs", `${seed.id}.json`));
  await apply({ kind: "activate", storeSetId: "ab" });
  await createBusinessStore({}, f.root, "side", { model: "record.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/side" } });
  const server = createViewServer(await readProjectConfig("test-project", f.home));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  let browser: TestBrowser | undefined;
  try {
    browser = await browserScope();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/test-project/settings/stores`);
    await page.locator('[data-store-set="ab"]').waitFor();
    await check(page, f.root);
    assert.deepEqual(errors, []);
  } finally { try { await browser?.close(); } finally { await new Promise<void>(resolve => server.close(() => resolve())); } }
}
const card = (page: Page, id: string) => page.locator(`[data-store-set="${id}"]`);
const panel = (page: Page) => page.locator("[data-storeset-panel]");
const active = async (root: string) => Object.keys((await readBusinessProject(root)).activeStoreSets ?? {}).sort();

const summary = (page: Page) => page.locator("[data-storeset-summary]");

test("switching from a set providing A and B to one providing only A says B is no longer provided before confirming", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async (page, root) => {
    await card(page, "aonly").getByRole("button", { name: "生效", exact: true }).click();
    // Nothing to fill in, so the dialog shows the changes right away.
    await summary(page).getByText("不再提供 biz/b（解除绑定，数据保留）").waitFor();
    assert.match(await page.locator('[data-storeset-replace="ab"]').innerText(), /ab 将同时停用/, "the conflicting set is named as deactivated");
    assert.equal(await page.locator('[data-storeset-replace="context_control-local"]').count(), 0, "non-conflicting sets are not mentioned");
    assert.deepEqual(await active(root), ["ab", "context_control-local"], "preview writes nothing");
    await page.locator('[data-action="storeset-confirm"]').click();
    await card(page, "aonly").getByRole("button", { name: "已生效", exact: true }).waitFor();
    assert.deepEqual(await active(root), ["aonly", "context_control-local"]);
  });
});

test("activation parameters typed in the dialog reach the preview and the saved activation", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async (page, root) => {
    await card(page, "param").getByRole("button", { name: "生效", exact: true }).click();
    assert.match(await page.locator('label[for="storeset-param-dir"]').innerText(), /仅用于 biz\/p/, "a parameter some members already set names the members it fills");
    await page.locator('[data-storeset-param="dir"]').fill("typed");
    assert.match(await page.locator("[data-storeset-where]").innerText(), /本地 · data\/typed/, "the location updates while typing");
    assert.equal(await page.locator('[data-action="storeset-confirm"]').isDisabled(), true, "confirmation needs a preview");
    await page.locator('[data-storeset-param="dir"]').fill("typed");
    await page.locator('[data-action="storeset-preview"]').click();
    await summary(page).getByText("新增 biz/p").waitFor();
    assert.match(await panel(page).locator(".ss-members").textContent() ?? "", /本地 · data\/typed/, "the typed parameter renders the location");
    await page.locator('[data-action="storeset-confirm"]').click();
    await card(page, "param").getByRole("button", { name: "已生效", exact: true }).waitFor();
    assert.deepEqual((await readBusinessProject(root)).activeStoreSets?.param?.vars, { dir: "typed" });
    assert.equal((await readBusinessProject(root)).storeSets?.param?.members["biz/q"]?.dir, "fixed", "assigned members keep their value");
  });
});

test("editing an active set renders the draft live, names invalid fields and requires a preview before saving", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async (page, root) => {
    await card(page, "ab").getByRole("button", { name: "编辑", exact: true }).click();
    const editor = page.locator("#storeset-definition"), rendered = page.locator("[data-storeset-render]");
    await rendered.getByText("本地 · data/ab-a").waitFor();
    const invalid = set({ "biz/a": "ab-a", "biz/b": "ab-b" }) as { template: Record<string, unknown> };
    await editor.fill(JSON.stringify({ ...invalid, template: { ...invalid.template, kind: "value" } }));
    await rendered.getByText(/template: .*kind/).waitFor();
    await editor.fill(JSON.stringify(set({ "biz/a": "ab-a", "biz/b": "ab-b", "biz/c": "ab-c" })));
    await rendered.getByText("本地 · data/ab-c").waitFor();
    const row = await rendered.locator('[data-storeset-rendered="biz/c"]').innerText();
    assert.match(row, /memsphere\/filesystem-json · value · record\.json/, "model, kind and factory are shown");
    assert.match(row, /"directory":"data\/ab-c"/, "the rendered configuration is shown");
    assert.equal(await page.locator('[data-action="storeset-confirm"]').isDisabled(), true, "an active set is saved only after a preview");
    await page.locator('[data-action="storeset-preview"]').click();
    await summary(page).getByText("新增 biz/c").waitFor();
    assert.equal((await readBusinessProject(root)).storeSets?.ab?.members["biz/c"], undefined, "nothing is saved before confirmation");
    await page.locator('[data-action="storeset-confirm"]').click();
    await panel(page).waitFor({ state: "detached" });
    await card(page, "ab").getByText("查看成员（3）").waitFor();
    assert.match(await card(page, "ab").locator(".ss-members").textContent() ?? "", /biz\/c本地 · data\/ab-c/);
    assert.deepEqual((await readBusinessProject(root)).storeSets?.ab?.members["biz/c"], { name: "ab-c" });
  });
});

test("a configuration change after the preview refreshes it and asks for confirmation again", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async (page, root) => {
    // Deactivation sits with the members, away from the right-aligned activation button.
    assert.equal(await card(page, "ab").getByRole("button", { name: "已生效", exact: true }).isDisabled(), true);
    await card(page, "ab").locator("summary").click();
    await card(page, "ab").getByRole("button", { name: "停用", exact: true }).click();
    await summary(page).waitFor();
    await createBusinessStore({}, root, "side2", { model: "record.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/side2" } });
    await page.locator('[data-action="storeset-confirm"]').click();
    await panel(page).getByText("配置已变化，已刷新预览，请重新确认。").waitFor();
    assert.deepEqual(await active(root), ["ab", "context_control-local"], "the stale confirmation wrote nothing");
    await page.locator('[data-action="storeset-confirm"]').click();
    await panel(page).waitFor({ state: "detached" });
    assert.deepEqual(await active(root), ["context_control-local"]);
  });
});

test("switching Run storage to a group that already holds Runs reads as one move and uses them after confirmation", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async (page, root) => {
    await card(page, "cc2").getByRole("button", { name: "生效", exact: true }).click();
    await summary(page).getByText("5 个 Store 从 本地 · data/context_control/ 改到 本地 · data/cc2/").waitFor();
    assert.match(await page.locator('[data-storeset-replace="context_control-local"]').innerText(), /context_control-local 将同时停用/);
    assert.equal(await page.locator('[data-storeset-replace="ab"]').count(), 0, "ab provides no Run storage and stays active");
    assert.deepEqual(await active(root), ["ab", "context_control-local"], "previews write nothing");
    await page.locator('[data-action="storeset-confirm"]').click();
    await card(page, "cc2").getByRole("button", { name: "已生效", exact: true }).waitFor();
    assert.deepEqual(await active(root), ["ab", "cc2"]);
  });
});

test("StoreSet-provided Stores link to the set that provides them", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async page => {
    const row = page.locator('[data-provided-store="biz/a"]');
    assert.match(await row.innerText(), /由 StoreSet ab 提供 · 只读/);
    await row.getByRole("button", { name: "ab", exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.closest('[data-store-set="ab"]') !== null);
    assert.equal(await card(page, "ab").locator("details").getAttribute("open"), "", "the plan opens its members");
  });
});

test("business Store edits on a StoreSet Project save after a revision conflict and keep the StoreSet ledger", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async (page, root) => {
    const configPath = join(root, "config.json");
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "删除 Store side", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("button", { name: "确认保存", exact: true }).waitFor();
    const external = await readFile(configPath, "utf8") + "\n\n";
    await writeFile(configPath, external);
    const response = page.waitForResponse(r => r.url().endsWith("/settings/project") && r.request().method() === "PUT");
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    assert.equal((await response).status(), 409);
    await page.getByText("保存失败：配置文件已被其他进程修改，请重新读取。", { exact: true }).waitFor();
    assert.equal(await readFile(configPath, "utf8"), external, "the external write is kept");
    await page.getByRole("button", { name: "重新读取", exact: true }).click();
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "删除 Store side", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).waitFor();
    const saved = await readBusinessProject(root);
    assert.equal(saved.dataStores?.side, undefined);
    assert.equal(saved.storeBindings?.side, undefined, "the ledger drops the removed Store");
    assert.equal(saved.storeBindings?.["biz/a"]?.source, "storeSet:ab", "StoreSet bindings are kept");
  });
});

test("copying a read-only builtin opens a prefilled new plan that can be saved", { timeout: 60000 }, async t => {
  await withStoreSetPage(t, async (page, root) => {
    const local = card(page, "context_control-local");
    assert.equal(await local.getByRole("button", { name: "编辑", exact: true }).count(), 0, "builtins are read-only");
    await local.getByRole("button", { name: "复制", exact: true }).click();
    assert.equal(await page.locator("#storeset-id").inputValue(), "context_control-local-copy");
    await page.locator("[data-storeset-render]").getByText("本地 · data/context_control/runs").waitFor();
    await page.locator('[data-action="storeset-confirm"]').click();
    await card(page, "context_control-local-copy").waitFor();
    assert.ok((await readBusinessProject(root)).storeSets?.["context_control-local-copy"], "the copy is saved as a custom plan");
  });
});
