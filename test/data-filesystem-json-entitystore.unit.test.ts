import assert from "node:assert/strict";
import test from "node:test";
import { FilesystemJsonEntityStoreFactory, filesystemJsonEntityStoreExtension } from "../src/data/extensions/filesystem-json-entitystore/index.js";


test("filesystem JSON EntityStore is one independent EntityStore factory", () => {
  assert.equal(filesystemJsonEntityStoreExtension.id, "memsphere/filesystem-json-entitystore");
  assert.equal(filesystemJsonEntityStoreExtension.version, "0.1.0");
  assert.equal(filesystemJsonEntityStoreExtension.entityStoreFactories?.length, 1);
  assert.equal(filesystemJsonEntityStoreExtension.entityStoreFactories?.[0].id, "memsphere/filesystem-json");
  assert.equal(new FilesystemJsonEntityStoreFactory().id, "memsphere/filesystem-json");
  assert.equal("payloadStoreFactories" in filesystemJsonEntityStoreExtension, false);
  assert.equal("payloadSerializers" in filesystemJsonEntityStoreExtension, false);
});
