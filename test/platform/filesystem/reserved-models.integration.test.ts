import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundledReservedModelsRoot, readReservedModelCatalog, type ReservedModelManifest } from "../../../src/reserved/models.js";

function fixture(run: (root: string, manifest: ReservedModelManifest, save: () => void) => void): void {
  const root = mkdtempSync(join(tmpdir(), "reserved-models-"));
  try {
    cpSync(bundledReservedModelsRoot(), root, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as ReservedModelManifest;
    run(root, manifest, () => writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest)));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("Catalog asset paths reject traversal, source-category substitution and symlinks without following their targets", () => {
  fixture((root, manifest, save) => { manifest.market_packages[0]!.models[0]!.source = "../outside.json"; save(); assert.throws(() => readReservedModelCatalog(root), /portable/); });
  fixture((root, manifest, save) => { manifest.market_packages[0]!.models[0]!.source = "system-models/model-registration.json"; save(); assert.throws(() => readReservedModelCatalog(root), /Invalid market model asset/); });
  fixture((root, manifest) => {
    const path = join(root, manifest.market_packages[0]!.models[0]!.source);
    renameSync(path, `${path}.original`); symlinkSync(`${path}.original`, path);
    assert.throws(() => readReservedModelCatalog(root), /not a regular file/);
  });
  fixture(root => {
    const path = join(root, "market-models/examples");
    renameSync(path, `${path}-original`); symlinkSync(`${path}-original`, path, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => readReservedModelCatalog(root), /not a regular directory/);
  });
});
