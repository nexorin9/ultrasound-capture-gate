/**
 * 领域层的结构化失败类型。
 *
 * 与入站解析器同一纪律：**不抛裸异常**。绑定三键失败是超声现场的常态
 *（RIS 未预分配检查号、工作站回错患者、申请重发造成一对多），
 * 抛异常会把「一条报文对不上」放大成「整条 MLLP 连接处理中断」。
 * 因此绑定结果是值对象，看板按 `reasonCode` + `message` 直接把原因讲给信息科。
 */

/** 三键绑定的拒绝原因码；看板「拒绝原因」一列按此渲染。 */
export const BIND_REASON_CODES = [
  'BIND_KEY_MISSING',
  'BIND_KEY_CONFLICT',
  'BIND_AMBIGUOUS',
  'BIND_TYPE_MISMATCH',
  'BIND_ORDER_UNKNOWN',
] as const;

export type BindReasonCode = (typeof BIND_REASON_CODES)[number];

/** 三键的键名（看板用院内说法，不写 field 编号）。 */
export const BIND_KEY_NAMES = ['申请号', '患者标识', '检查号'] as const;

export type BindKeyName = (typeof BIND_KEY_NAMES)[number];

/** 绑定被拒的原因。`missingKeys` 只在缺键时非空，其余场景为空数组。 */
export interface BindRejection {
  readonly ok: false;
  readonly reasonCode: BindReasonCode;
  /** 给人看的一句话：说清缺哪键 / 哪个键冲突 / 为什么有歧义 */
  readonly message: string;
  /** 缺键场景下具体缺哪几个键 */
  readonly missingKeys: readonly BindKeyName[];
  /** 定位信息：涉及段位与候选记录 id（不含任何患者可识别字段） */
  readonly detail: BindRejectionDetail;
}

export interface BindRejectionDetail {
  /** 出问题的段位，如 `PID-3` / `OBR-3`；无则 null */
  readonly field: string | null;
  /** 命中多条时的候选记录 id 列表（一对多歧义的证据） */
  readonly candidateRecordIds: readonly number[];
  /** 冲突时对端已占用的键（只回显申请号 / 检查号，不回显患者标识明文） */
  readonly conflictingKey: string | null;
}

export function bindRejection(
  reasonCode: BindReasonCode,
  message: string,
  extra: { missingKeys?: readonly BindKeyName[]; field?: string | null; candidateRecordIds?: readonly number[]; conflictingKey?: string | null } = {},
): BindRejection {
  return {
    ok: false,
    reasonCode,
    message,
    missingKeys: extra.missingKeys ?? [],
    detail: {
      field: extra.field ?? null,
      candidateRecordIds: extra.candidateRecordIds ?? [],
      conflictingKey: extra.conflictingKey ?? null,
    },
  };
}

/** 绑定成功的结果。`alreadyBound` 表示检查号早已挂在这条记录上（重复回传），不代表新增。 */
export interface BindSuccess {
  readonly ok: true;
  readonly recordId: number;
  readonly examNo: string;
  readonly accessionNo: string;
  /** 本次是否真正写入了检查号；false = 已绑定过，未产生新写入 */
  readonly newlyBound: boolean;
}

export type BindOutcome = BindSuccess | BindRejection;

/** 三键绑定返回值构造器（供 binding.ts 与测试复用）。 */
export function bindSuccess(args: { recordId: number; examNo: string; accessionNo: string; newlyBound: boolean }): BindSuccess {
  return { ok: true, ...args };
}