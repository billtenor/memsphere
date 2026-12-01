# 数据层

本目录实现[数据层设计](../../docs/data-layer-design.md)的公共接口和内置扩展。公共入口为 `memsphere/data`，内置扩展入口为 `memsphere/data/extensions`。Project 已装配 Run 内容及模型定义存储，View 提供模型只读浏览与目录配置；CLI 提供模型 CRUD、显式业务 Store 管理与业务数据访问。

## 目录组织

公共类型、接口和 Config 等公共类放在 `api/`，通过根目录的 [index.ts](./index.ts) 统一导出。装配管理实现放在 `management/`；内置扩展放在 `extensions/`，其私有共用代码放在 `extensions/shared/`。

`api/` 不依赖具体实现；扩展依赖公共 API，框架装配负责组合实现。

内置扩展按单个可独立替换的 Serializer 或 Factory 拆分，每个扩展在 `extensions/` 下独立组织并拥有独立 ID。默认装配维护扩展列表，在注册前选择保留或替换哪些扩展；共用代码可以复用，不要求每个扩展单独发布 npm 包。注册与替换规则见[设计文档第 6.5 节](../../docs/data-layer-design.md#65-dataextension扩展的组织与注册)。

## 公共定义

| 文件 | 内容 |
| --- | --- |
| [data.ts](./api/data.ts)、[payload.ts](./api/payload.ts) | PayloadRecord（序列化记录）、模型引用及内容读取协议 |
| [context.ts](./api/context.ts)、[config.ts](./api/config.ts) | 操作上下文和 JSON 配置 |
| [model.ts](./api/model.ts)、[model-runtime.ts](./api/model-runtime.ts) | 模型定义、Runtime、Registry 和 Factory |
| [serializer.ts](./api/serializer.ts) | Payload 与值实例之间的转换接口 |
| [store.ts](./api/store.ts) | StoreId、两种 Store 的公共参数、分页结果和 Registry |
| [payload-store.ts](./api/payload-store.ts)、[entity-store.ts](./api/entity-store.ts) | Store、可选追加能力、读取记录及对应 Factory |
| [extension.ts](./api/extension.ts) | DataExtension 能力清单 |
| [extension-registry.ts](./api/extension-registry.ts) | 进程共享的扩展登记及 Serializer、Factory 查询接口 |
| [data-manager.ts](./api/data-manager.ts) | Project 内的模型加载、Runtime 与 Store 准备接口 |
| [reflection.ts](./api/reflection.ts) | object / array / scalar / map 的结构描述和值操作 |

## 扩展装配与实例管理

DataExtensionRegistry 登记 Extension 提供的能力，不创建 Runtime 或 Store。查询均为同步操作，未找到时返回 undefined。Runtime Factory 查询按 `target` 精确匹配，具体模型优先于元模型的选择顺序由 DataManager 执行。

DataManager 属于一个 Project，通过 `getModel / getRuntime / getStore` 按需准备并复用结果。前两者按模型 ID 查询，`getStore` 按业务指定的 StoreId 查询。每个 Store 只绑定一个模型，同一模型可以拥有多个 Store；StoreId 在 Project 内唯一，不等于物理目录。Manager 内部管理 ModelRuntimeRegistry 和 StoreRegistry，不向业务暴露可登记实例的入口。异步准备失败时抛错，不返回 undefined。不同 Project 不共享 Runtime 或 Store。

默认实现为 `DefaultDataExtensionRegistry` 和 `DefaultDataManager`，同样从 `memsphere/data` 导入。宿主显式提供扩展、模型来源与存储绑定；构造时不加载模型或创建 Store。完整装配示例见 [management](./management/README.md)。业务侧的调用如下：

```ts
import type { Context, DataManager } from "memsphere/data";

declare const context: Context;
declare const dataManager: DataManager; // 宿主绑定当前 Project。

const store = await dataManager.getStore(context, "orders");
if (store.kind !== "EntityStore") throw new Error("orders 不是 EntityStore");
await store.create(context, "order-001", { orderNo: "O-001", amount: 100 });
```

模型可以直接提供已解码的 Model，或通过 `loadPayloadRecord(context)` 读取原始模型 PayloadRecord，由 Manager 准备元模型 Runtime 后解码。模型依赖通过 `dependencies` 显式声明；Manager 不解析 JSON Schema 等标准的引用语法。并发准备合并为一次共享创建，调用方取消只停止自己的等待，共享工作仍可完成并缓存。`DataManager` 不代替 Store 的业务数据增删改查接口，也不提供热更新或 `close()`。

## 内容流与写入

`PayloadContent.stream()` 提供内容读取流，仅保证一次消费，不保证重复调用或从头重放。内容可以在读取过程中产生；需要再次读取已保存的数据时，重新调用 `store.get()`。

PayloadStore 的 `create/update` 消费输入流至正常 EOF，并在保存完成后返回 `Promise<void>`；流错误、取消或存储失败时拒绝，不返回 StoredPayload，也不自动重放输入。`get()` 才返回 StoredPayload。EntityStore 的 `create/update` 仍返回 StoredEntity。

`AppendablePayloadStore` 是可选能力，`append(context, data)` 只追加 Payload 中的新字节。目标必须存在，model 与 contentType 必须一致；不自动创建或补换行。失败可能留下已写部分，不保证回滚或安全重试，也不保证并发操作的整流排序。是否支持追加、追加何时可见，由具体实现声明。

## 反射接口

反射接口描述内存值的结构，并提供读取、修改能力，不规定序列化方式。

| 结构描述 | 值操作 |
| --- | --- |
| ObjectDescriptor：字段名称与类型 | ObjectValue：字段存在性、读写、删除与遍历 |
| ArrayDescriptor：元素类型 | ArrayValue：元素读写、插入、删除与遍历 |
| ScalarDescriptor：标量类型及可选枚举 | ScalarValue：当前标量值的读取与替换 |
| MapDescriptor：键与值的类型 | MapValue：条目读写、删除与遍历 |

`Descriptor` 包含模型 ID 和 `root: TypeDescriptor`。根类型和嵌套类型共用上述四种描述；`runtime.reflect(value)` 直接返回相应的 Value，视图的 `descriptor` 是 `runtime.descriptor.root`。

tuple、Record、Set 不另设类型。动态对象字段仍由 `ObjectDescriptor.additionalProperties` 描述，不增加 RecordDescriptor；集合可表达为 `Map<T, null>`，但不承诺适配原生 JS Set。

`ScalarDescriptor.enum` 可关联字符串或数值枚举。`EnumDescriptor` 以 `scalar` 指定实际值类型，`values` 按声明顺序提供 `EnumValueDescriptor` 成员，`byName` / `byValue` 分别按名称和实际值查找。成员可无名称，也可用不同名称表达同一值的别名；按值查找返回第一项。`open: true` 允许同类型的未声明值，`false` 只接受已声明值。枚举值仍是 ScalarValue，读写实际值，不将成员名隐式转换为值；不引入通用约束语言。

主要契约：

- 字段结构在描述符上查询，实例操作在 Value 上进行；公共反射对象不带泛型。
- 缺失字段返回 undefined，显式 null 是有效标量；读取不填默认值。已存在但为 undefined 的可反射字段是非法值。
- 字段、数组元素和 Map 条目值读取为子 Value 视图，写入接收原始值；修改子视图直接反映到父值。父容器替换、删除位置后，旧子视图及其后代失效；数组长度变化使已有元素视图失效，Map 增删其他键不影响已有条目值视图。
- 标量包括 null、boolean、number、string、bigint 和整体读写的 bytes，不包括 symbol 或 undefined；number 对应 JS 浮点数，bigint 表达不受安全整数范围限制的精确整数。
- Map 使用原始键，只将条目值包装为子 Value。键按 SameValueZero 比较：基本值按值，对象和字节按身份；反射和写入均不转换、复制键。原始内存表示不必是原生 JS Map。
- Value.value 是当前原始值实例。根标量的 set 更新视图持有的值，不会改写调用方原来的 JS 变量；保存时读取视图的当前 value。

接口使用示例见[类型测试](../../test/fixtures/data-reflection.ts)。JSON Schema 扩展已提供普通对象、数组和标量的反射实现，raw 扩展将原始字节作为整体标量反射；共用反射实现也支持原生 Map。

## 内置扩展

- 文件系统 PayloadStore：以可读的相对文件路径保存原始 Payload，支持子目录，通过文件扩展名恢复 contentType；逐块写入，支持可选追加能力，无锁，不维护 revision。
- JSON Schema Draft-07 ModelRuntimeFactory：将模型定义转换为 Descriptor，并提供值实例反射。
- JSON Schema 元模型 Factory：单独匹配 `json-schema/draft-07.json` 本身，启动模型定义的读取与校验。
- Raw ModelRuntimeFactory：匹配 `raw.json` 模型定义标准，提供 `bytes` 标量的整体读取与替换，不暴露内部字段或元素。
- JSON PayloadSerializer：在 JSON 字节与原生值实例之间转换。
- 文件系统 JSON EntityStore：保存包含 id、值实例及记录信息的格式化 JSON；按真实目录和记录文件共享操作系统文件锁，保护多进程 revision 条件写；删除后重建同 ID 延续 revision。

六项分别注册、替换，导入不会自动装配。配置、使用示例和支持范围见[内置扩展说明](./extensions/README.md)。raw 的 Runtime 不负责 Payload 编解码；原始 PayloadStore 的内容读写仍不要求创建 Runtime 或进行反射。

## 尚未展开的部分

- 模型定义标准中其他复杂类型到基础反射结构的映射。
- 跨 Data 引用和领域约束；不混入基本的字段、元素读写操作。
- 路径访问由 CLI `data read --path <path>` 提供，目前实现 RFC 9535 JSONPath，输出匹配值数组；没有改变公共 Store 查询接口或新增扩展注册字段。
- Project 模型目录通过 `src/project/models.ts` 装配。模型定义 Store 绑定 Draft-07，ModelId 是包含 `.json` 的相对文件路径。相对 `modelsDirectory` 以 Registry 的 Project 根目录为基准，不依赖 Git、Memory 或 cwd。刷新创建新的宿主，不承诺跨请求的文件快照。
- Manager 的 dependencies 接口保留，但 Project 和内置 JSON Schema Runtime 全部拒绝跨模型引用，只允许本模型内部复用，不下载远端定义或建立 `$id` 别名。所有模型与元模型 ID 统一带 `.json`；未支持的 Runtime 规则明确报错，不改写定义约束。

- TOS PayloadStore：`memsphere/tos`，通过官方 SDK 使用已有 bucket/prefix；raw 模式不加头且拒绝覆盖，revision 模式用十四字节随机标识头和 ETag 条件 PUT 支持更新、逻辑删除和普通 update 重新写入。详见 [TOS 扩展](extensions/tos-payloadstore/README.md)。所有 Store 的公开 revision/expectedRevision 均为字符串，调用方原样回传。

- TOS JSON EntityStore：`memsphere/tos-json`，直接存储 JSON 值，不提供 mode；支持可选条件更新/删除、原子 upsert、删除后同 ID 重建。两种 TOS 的公开 revision 都是原始 ETag，内部随机标识由 Store 生成。两类请求超时均默认 120000 毫秒，支持配置和 View 编辑。详见 [TOS EntityStore](extensions/tos-json-entitystore/README.md)。
