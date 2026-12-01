// 仅供 TypeScript 编译检查，不执行这些声明和示例。
import {
  Config,
  type AppendablePayloadStore,
  type Context,
  type PayloadRecord,
  type DataExtension,
  type DataId,
  type PayloadStore,
  type PayloadStoreReadResult,
  type PayloadStoreFactory,
  type DeleteOptions,
  type Descriptor,
  type JsonObject,
  type JsonValue,
  type ListOptions,
  type ListResult,
  type Model,
  type ModelRef,
  type ModelRuntime,
  type ModelRuntimeFactory,
  type ModelRuntimeFactoryTarget,
  type ModelRuntimeRegistry,
  type Payload,
  type PayloadContent,
  type PayloadSerializer,
  type StoredPayload,
  type StoredEntity,
  type StoreRegistry,
  type StoreId,
  type UpdateOptions,
  type Value,
  type EntityStore,
  type EntityStoreFactory
} from "../../src/data/index.js";

declare const content: PayloadContent;
declare const reflected: Value;
declare const runtimes: ModelRuntimeRegistry;
declare const stores: StoreRegistry;
declare const dataStores: PayloadStoreFactory;
declare const entityStores: EntityStoreFactory;
declare const serializer: PayloadSerializer<{ quantity: number }>;
declare const factory: ModelRuntimeFactory<JsonObject>;

const context: Context = { signal: new AbortController().signal };
const id: DataId = "order-001";
const modelRef: ModelRef = "order-model";
const storeId: StoreId = "orders";
const payload: Payload = { contentType: "application/json", content };
const data: PayloadRecord = { id, model: modelRef, payload };
const record: StoredPayload = { payloadRecord: data };
const valueRecord: StoredEntity = { id, value: { quantity: 2 } };
const annotatedRecord: StoredEntity = {
  ...valueRecord,
  revision: "1",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
  createdBy: "user-001",
  updatedBy: null
};

const json: JsonObject = { enabled: false, limit: 0, values: [null, "", true] };
const nested: JsonValue = [json, null];
const config = new Config(json);
const model: Model<JsonObject> = {
  payloadRecord: { id: modelRef, model: "json-schema/2020-12", payload },
  definition: { type: "object" }
};
const descriptor: Descriptor = {
  id: modelRef,
  root: { kind: "object", fields: [], field: () => undefined }
};
const runtime: ModelRuntime = { descriptor, reflect: () => reflected };
const exact: ModelRuntimeFactoryTarget = { model: modelRef };
const byStandard: ModelRuntimeFactoryTarget = { metaModel: "json-schema/2020-12" };

const extension: DataExtension = {
  id: "test/data",
  version: "1.0.0",
  payloadSerializers: [serializer],
  modelRuntimeFactories: [factory],
  payloadStoreFactories: [dataStores],
  entityStoreFactories: [entityStores]
};
const emptyExtension: DataExtension = { id: "test/empty", version: "1.0.0" };

async function exerciseInterfaces(payloadStore: PayloadStore, entityStore: EntityStore): Promise<void> {
  const stream: ReadableStream<Uint8Array> = content.stream();
  const updateOptions: UpdateOptions = { expectedRevision: "1" };
  const deleteOptions: DeleteOptions = { expectedRevision: "1" };
  const listOptions: ListOptions = { limit: 10, cursor: "opaque-cursor" };

  const maybeData: PayloadStoreReadResult | undefined = await payloadStore.get(context, id);
  const hasData: boolean = await payloadStore.has(context, id);
  const createdData: void = await payloadStore.create(context, data);
  const updatedData: void = await payloadStore.update(context, data, updateOptions);
  const identity: StoreId = payloadStore.id;
  // @ts-expect-error 普通 PayloadStore 不要求支持追加。
  payloadStore.append(context, data);
  // @ts-expect-error 字节写入不返回 StoredPayload。
  const writtenRecord: StoredPayload = await payloadStore.create(context, data);
  const deletedData: boolean = await payloadStore.delete(context, id, deleteOptions);
  const dataPage: ListResult = await payloadStore.list(context, listOptions);

  const maybeValue: StoredEntity | undefined = await entityStore.get(context, id);
  const hasValue: boolean = await entityStore.has(context, id);
  const createdValue: StoredEntity = await entityStore.create(context, id, valueRecord.value);
  const updatedValue: StoredEntity = await entityStore.update(context, id, valueRecord.value, updateOptions);
  const deletedValue: boolean = await entityStore.delete(context, id, deleteOptions);
  const valuePage: ListResult = await entityStore.list(context, listOptions);
  const ids: DataId[] = valuePage.items.map(item => item.id);

  const deserialized: { quantity: number } = await serializer.deserialize(context, descriptor, content);
  const serialized: PayloadContent = await serializer.serialize(context, descriptor, deserialized);
  const createdRuntime: ModelRuntime = await factory.createRuntime(context, model, runtimes);
  const createdPayloadStore: PayloadStore = await dataStores.createStore(context, storeId, modelRef, config);
  const createdEntityStore: EntityStore = await entityStores.createStore(context, "order-values", runtime, config);
  const reflection: Value = runtime.reflect(deserialized);

  runtimes.register(createdRuntime);
  const maybeRuntime: ModelRuntime | undefined = runtimes.get(modelRef);
  stores.register(createdPayloadStore);
  stores.register(createdEntityStore);
  const maybeStore: PayloadStore | EntityStore | undefined = stores.get(storeId);
  if (maybeStore?.kind === "PayloadStore") {
    const stored: void = await maybeStore.create(context, data);
  } else if (maybeStore?.kind === "EntityStore") {
    const stored: StoredEntity = await maybeStore.create(context, id, deserialized);
  }

  // @ts-expect-error Context 必须是第一个参数。
  payloadStore.create(data, context);
  // @ts-expect-error EntityStoreFactory 需要 Runtime，不是模型 ID。
  entityStores.createStore(context, storeId, modelRef, config);
  // @ts-expect-error Store 身份由业务显式提供。
  dataStores.createStore(context, modelRef, config);
  // @ts-expect-error 不提供 upsert。
  payloadStore.upsert(context, data);
  // @ts-expect-error PayloadContent 只提供 stream。
  content.bytes();
  // @ts-expect-error 列表项只包含 ID。
  dataPage.items[0].data;
  // @ts-expect-error Serializer 的 TValue 保留具体值类型。
  serializer.serialize(context, descriptor, { quantity: "two" });
}

async function exerciseAppendableStore(store: AppendablePayloadStore): Promise<void> {
  const base: PayloadStore = store;
  const appended: void = await store.append(context, data);
  // @ts-expect-error 可选追加也遵守 Context-first。
  store.append(data, context);
}

// @ts-expect-error Factory 的两种匹配方式必须互斥。
const ambiguous: ModelRuntimeFactoryTarget = { model: modelRef, metaModel: modelRef };
// @ts-expect-error Factory 必须声明一种匹配方式。
const noTarget: ModelRuntimeFactoryTarget = {};
// @ts-expect-error StoredEntity 的模型由 Store 提供，不在记录中重复。
const duplicateModel: StoredEntity = { ...valueRecord, model: modelRef };
// @ts-expect-error 时间戳是毫秒数字，不是字符串。
const invalidTimestamp: StoredPayload = { data, createdAt: "2026-01-01" };
// @ts-expect-error JSON 不接受 undefined。
const invalidJson: JsonObject = { field: undefined };
// @ts-expect-error Config 顶层必须是 JSON 对象。
new Config([]);
// @ts-expect-error Config.json 成员不可重新赋值。
config.json = {};
// @ts-expect-error DataExtension 注册 Factory，不直接注册 Runtime。
const directRuntime: DataExtension = { id: "test/invalid", version: "1", modelRuntimes: [runtime] };
// @ts-expect-error DataExtension 注册 Factory，不直接注册 Store。
const directStore: DataExtension = { id: "test/invalid", version: "1", stores: [] };
// @ts-expect-error 原始值不是反射操作对象。
const rawValue: Value = 2;

// @ts-expect-error revision tokens are strings for every Store.
const numericRevision: UpdateOptions = { expectedRevision: 1 };
