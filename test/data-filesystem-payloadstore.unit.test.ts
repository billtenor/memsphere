import assert from "node:assert/strict";
import test from "node:test";
import { Config, type JsonObject } from "../src/data/api/config.js";
import { FilesystemPayloadStoreFactory, filesystemPayloadStoreExtension } from "../src/data/extensions/filesystem-payloadstore/index.js";


const MODEL = "example/file-v1.json";

const STORE = "example/files";

const factory = new FilesystemPayloadStoreFactory();


test("filesystem extension supplies one independent PayloadStore factory", () => {
  assert.equal(filesystemPayloadStoreExtension.id, "memsphere/filesystem-payloadstore");
  assert.equal(filesystemPayloadStoreExtension.version, "0.1.0");
  assert.equal(filesystemPayloadStoreExtension.payloadStoreFactories?.length, 1);
  assert.equal(filesystemPayloadStoreExtension.payloadStoreFactories?.[0].id, "memsphere/filesystem");
  assert.equal(factory.id, "memsphere/filesystem");
  assert.equal("payloadSerializers" in filesystemPayloadStoreExtension, false);
});


test("factory rejects invalid mappings and removed lock options before filesystem work", async () => {
  const invalidMappings: JsonObject[] = [
    { "text/custom": [".json"] },
    { "text/custom": [".a", ".A"] },
    { "text/custom": ".custom" },
    { "text/custom": [null] },
    { "text/custom": ["custom"] },
    { "text/custom": ["../bad"] },
    { "text/custom": [".bad."] },
    { "text/custom": [".a..b"] },
    { "text/custom": [".a/b"] },
    { "Text/Custom": [".custom"] },
    { "text/custom; charset=utf-8": [".custom"] },
    { "text/*": [".custom"] },
    { "not-mime": [".custom"] }
  ];
  const invalidConfigs: JsonObject[] = [
    {}, { directory: "" }, { directory: false }, { directory: null },
    { directory: "not-created", lockTimeoutMs: 100 },
    { directory: "not-created", anything: true },
    ...[null, [], "mapping", 1].map((contentTypeExtensions) => ({ directory: "not-created", contentTypeExtensions })),
    ...invalidMappings.map((contentTypeExtensions) => ({ directory: "not-created", contentTypeExtensions }))
  ];
  for (const config of invalidConfigs) await assert.rejects(factory.createStore({}, STORE, MODEL, new Config(config)));
  await assert.rejects(factory.createStore({}, STORE, "", new Config({ directory: "not-created" })), /model.*non-empty/);
  await assert.rejects(factory.createStore({}, "", MODEL, new Config({ directory: "not-created" })), /store id.*non-empty/);
});
