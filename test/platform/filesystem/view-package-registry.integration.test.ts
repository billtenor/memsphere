import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ViewPackageAssetRegistry } from "../../../src/module/package-registry.js";

test("asset registry isolates Projects, rejects unsafe types and invalidates changed bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-view-assets-"));
  try {
    await writeFile(join(root, "entry.js"), "export default 1;\n");
    await writeFile(join(root, "unsafe.svg"), "<svg/>");
    const registry = new ViewPackageAssetRegistry(Buffer.alloc(32, 7));
    const asset = await registry.register({ projectId: "a", instanceId: "view", packageRoot: root, file: "./entry.js" });
    assert.equal((await registry.read(asset.key, "a"))?.body.toString(), "export default 1;\n");
    assert.equal(await registry.read(asset.key, "b"), undefined);
    await writeFile(join(root, "entry.js"), "export default 2;\n");
    assert.equal(await registry.read(asset.key, "a"), undefined);
    await assert.rejects(
      registry.register({ projectId: "a", instanceId: "view", packageRoot: root, file: "./unsafe.svg" }),
      /not allowed/
    );
    const outside = join(root, "..", `outside-${Date.now()}.js`);
    await writeFile(outside, "export default 3;\n");
    await symlink(outside, join(root, "escape.js"));
    await assert.rejects(
      registry.register({ projectId: "a", instanceId: "view", packageRoot: root, file: "./escape.js" }),
      /escapes/
    );
    await rm(outside, { force: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
