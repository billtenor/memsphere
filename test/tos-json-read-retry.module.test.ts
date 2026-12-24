// Reads of the TOS JSON ValueStore over a lossy connection: what is sent again, for how long, and what is not.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { TosJsonValueStore } from "../src/data/extensions/tos-json-valuestore/index.js";
import { createPlainRuntime } from "../src/data/extensions/shared/reflection.js";
import { TosRequestError } from "../src/data/extensions/tos-datastore/response.js";
import { MemoryTosClient } from "./support/tos-object-client.js";

const settings = { timeout: 10_000 };
const runtime = createPlainRuntime({ id: "value.json", root: { kind: "object", fields: [], field: () => undefined, additionalProperties: { kind: "scalar", scalar: "string" } } });
const config = { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "test-bucket", prefix: "values/", credentials: { source: "env" as const, accessKeyIdEnv: "TEST_AK", accessKeySecretEnv: "TEST_SK" } };
const lost = () => new TosRequestError("TOS_TRANSPORT_ERROR");

/** One stored record; time only moves when a test moves it. */
async function fixture(t: TestContext, extra: { controlTimeoutMs?: number; dataTimeoutMs?: number } = {}) {
  const client = new MemoryTosClient(), store = new TosJsonValueStore("values", runtime, { ...config, ...extra }, client, () => 1000);
  await store.create({}, "a", { name: "kept" }); client.calls.length = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 20; i++) await turn(); };
  const pass = async (ms: number) => { await settle(); t.mock.timers.tick(ms); await settle(); };
  return { client, store, pass, count: (method: string) => client.calls.filter(call => call.method === method).length };
}
/** A request that gets no answer until its context is aborted. */
const unanswered = (signal?: AbortSignal) => new Promise<never>((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));

for (const [name, method, run] of [
  ["get", "read", (store: TosJsonValueStore) => store.get({}, "a").then(row => (row!.value as { name: string }).name === "kept")],
  ["has", "head", (store: TosJsonValueStore) => store.has({}, "a")],
  ["list", "list", (store: TosJsonValueStore) => store.list({}).then(page => page.items.length === 1)],
  ["bucket check", "versioning", (store: TosJsonValueStore) => store.checkBucket({}).then(() => true)],
] as const) test(`${name} is sent again after a lost connection and a server error`, settings, async t => {
  const { client, store, pass } = await fixture(t), original = client[method].bind(client) as (...args: unknown[]) => Promise<never>;
  let sent = 0;
  (client as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
    sent++; if (sent === 1) throw lost(); if (sent === 2) throw new TosRequestError("InternalError", 503);
    return original(...args);
  };
  const result = run(store); await pass(500); assert.equal(sent, 2); await pass(1000);
  assert.equal(await result, true); assert.equal(sent, 3);
});

test("a read that keeps failing at once gives up after three tries", settings, async t => {
  const { client, store, pass } = await fixture(t); let sent = 0;
  client.read = async () => { sent++; throw lost(); };
  const failed = assert.rejects(store.get({}, "a"), { code: "TOS_TRANSPORT_ERROR" });
  await pass(500); await pass(1000); await failed; assert.equal(sent, 3);
});

test("a definite answer is never asked for again", settings, async t => {
  const { client, store } = await fixture(t); let sent = 0;
  client.read = async () => { sent++; throw new TosRequestError("AccessDenied", 403); };
  await assert.rejects(store.get({}, "a"), { code: "AccessDenied" }); assert.equal(sent, 1);
});

test("a body that stops arriving is closed and read again from the start", settings, async t => {
  const { client, store, pass } = await fixture(t), read = client.read.bind(client); let stuck: Readable | undefined;
  client.read = async (...args) => {
    const response = await read(...args); if (stuck) return response;
    response.stream.destroy(); stuck = new Readable({ read() {} }); stuck.push("{"); return { ...response, stream: stuck };
  };
  const row = store.get({}, "a"); await pass(20_000);
  assert.deepEqual((await row)!.value, { name: "kept" }); assert.equal(stuck!.destroyed, true);
});

test("a slow body is not interrupted while it keeps arriving", settings, async t => {
  const { client, store, pass, count } = await fixture(t), read = client.read.bind(client), bytes = client.objects.get("values/a.json")!.bytes;
  const slow = new Readable({ read() {} });
  client.read = async (...args) => { const response = await read(...args); response.stream.destroy(); return { ...response, stream: slow }; };
  const row = store.get({}, "a"), part = Math.ceil(bytes.length / 4);
  for (let at = 0; at < bytes.length; at += part) { await pass(15_000); slow.push(bytes.subarray(at, at + part)); }
  slow.push(null); assert.deepEqual((await row)!.value, { name: "kept" }); assert.equal(count("GET"), 1);
});

for (const [name, extra, total, tries] of [["by default", {}, 120_000, 6], ["with a configured timeout", { dataTimeoutMs: 30_000 }, 30_000, 2]] as const)
  test(`${name}, unanswered reads end within the time allowed for one request`, settings, async t => {
    const { client, store, pass } = await fixture(t, extra); let sent = 0, ended = false;
    client.read = async context => { sent++; return unanswered(context.signal); };
    const failed = assert.rejects(store.get({}, "a"), { code: "TOS_DEADLINE" }).then(() => { ended = true; });
    for (let at = 10_000; at < total; at += 10_000) { await pass(10_000); assert.equal(ended, false); }
    await pass(10_000); await failed; assert.equal(sent, tries);
  });

test("cancelling between two tries ends the read without another request", settings, async t => {
  const { client, store, pass } = await fixture(t), controller = new AbortController(); let sent = 0;
  client.read = async () => { sent++; throw lost(); };
  const failed = assert.rejects(store.get({ signal: controller.signal }, "a"), { code: "ABORTED" });
  await pass(0); controller.abort(); await failed; await pass(5_000); assert.equal(sent, 1);
});

test("a write is sent once, while the check before it is repeated", settings, async t => {
  const { client, store, pass } = await fixture(t), head = client.head.bind(client); let heads = 0, puts = 0;
  client.head = async (...args) => { if (++heads === 1) throw lost(); return head(...args); };
  client.put = async () => { puts++; throw lost(); };
  const failed = assert.rejects(store.update({}, "a", { name: "new" }), { code: "TOS_TRANSPORT_ERROR", message: /may be committed/ });
  await pass(500); await failed; assert.deepEqual([heads, puts], [2, 1]);
});
