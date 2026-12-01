import type { Payload } from "./payload.js";

/** 在所属数据空间内稳定且唯一的身份，由调用方提供。 */
export type DataId = string;

/** 保存模型定义的 PayloadRecord 的 ID。 */
export type ModelRef = DataId;

/**
 * 一份带名字和类型的序列化载荷：`id` 是它的名字，`model` 是它的语义类型，
 * `payload` 是原始字节及其 MIME。PayloadStore 原样保存它，不解读内容。
 */
export type PayloadRecord = {
  id: DataId;
  /** 载荷的语义类型（模型）；Store 只核对，不据此解码。 */
  model: ModelRef;
  /** 原始载荷及其表示格式；不包含存储管理信息。 */
  payload: Payload;
};
