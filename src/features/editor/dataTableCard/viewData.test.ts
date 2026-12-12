/**
 * 内联数据表卡：视图筛选 + 排序求值（viewData.ts）。
 *
 * 钉：
 *  · 过滤/排序语义**只经** core/bitable 的 applyViewToRecords（evaluateFilterGroup + 排序比较）；
 *  · and / or、各字段类型的操作符、空值、"值未填"的规则不拦截；
 *  · 多字段排序与稳定序；未知字段 / 非法规则按 evaluateFilterNode 的现有语义（不崩、不猜）；
 *  · 无配置返回原 records 引用（不派生新卡值）。
 */
import { describe, expect, it } from "vitest";
import type { BitableField, BitableRecord } from "../../../core/bitable/types.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { emptyDataTableValue } from "../../../core/dataTableCard/value.js";
import { dataTableCapsOf, dataTableCardJsonBytes, patchView } from "./model.js";
import { sanitizeFilterNodes, sanitizeSortRules, viewConfigCountsOf, visibleRecordsOf } from "./viewData.js";

const TEXT: BitableField = { id: "fld_text", name: "名称", type: "text" };
const NUMBER: BitableField = { id: "fld_num", name: "数量", type: "number" };
const STATUS: BitableField = {
  id: "fld_status",
  name: "状态",
  type: "select",
  options: [
    { id: "opt_todo", name: "待办" },
    { id: "opt_doing", name: "进行中" },
  ],
};
const DATE: BitableField = { id: "fld_date", name: "日期", type: "date" };
const FILES: BitableField = { id: "fld_files", name: "附件", type: "attachment" };

function record(id: string, values: Record<string, unknown> = {}): BitableRecord {
  return { id, values, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };
}

const RECORDS: BitableRecord[] = [
  record("rec_a", { fld_text: "Alpha X", fld_num: 5, fld_status: "opt_todo", fld_date: "2026-12-01", fld_files: [{ filename: "a.png", url: "u", name: "a.png", size: 1 }] }),
  record("rec_b", { fld_text: "Beta", fld_num: 20, fld_status: "opt_doing", fld_date: "2026-12-09" }),
  record("rec_c", { fld_text: "gamma x", fld_num: 10, fld_status: "opt_todo", fld_date: "2026-12-05" }),
  record("rec_d", {}),
];

function table(records: BitableRecord[] = RECORDS): DataTableCardValue {
  const base = emptyDataTableValue();
  return { ...base, fields: [TEXT, NUMBER, STATUS, DATE, FILES], records };
}

const ids = (records: readonly BitableRecord[]): string[] => records.map((item) => item.id);

describe("dataTableCard viewData：筛选", () => {
  it("无筛选无排序：返回原 records 引用（调用方据此不派生新卡值）", () => {
    const value = table();
    expect(visibleRecordsOf(value, { id: "v", name: "表格", type: "grid" })).toBe(value.records);
    expect(visibleRecordsOf(value, undefined)).toBe(value.records);
    expect(visibleRecordsOf(value, { id: "v", name: "表格", type: "grid", filters: [], sorts: [] })).toBe(value.records);
  });

  it("AND：状态=待办 且 文本包含 x（大小写不敏感）", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [
        { fieldId: STATUS.id, operator: "is" as const, value: "opt_todo" },
        { fieldId: TEXT.id, operator: "contains" as const, value: "x" },
      ],
      filterOperator: "and" as const,
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_a", "rec_c"]);
  });

  it("OR：文本包含 Beta 或 数量 > 15", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [
        { fieldId: TEXT.id, operator: "contains" as const, value: "beta" },
        { fieldId: NUMBER.id, operator: "greaterThan" as const, value: "15" },
      ],
      filterOperator: "or" as const,
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_b"]);
  });

  it("filterOperator 缺省 = and", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [
        { fieldId: STATUS.id, operator: "is" as const, value: "opt_todo" },
        { fieldId: NUMBER.id, operator: "greaterThan" as const, value: "6" },
      ],
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_c"]);
  });

  it("各字段类型操作符走 core 语义：文本 / 数字 / 单选 / 日期 / 附件", () => {
    const value = table();
    const view = (filters: { fieldId: string; operator: string; value?: unknown; valueMode?: string }[]) => ({
      id: "v", name: "表格", type: "grid", filters: filters as never,
    });
    expect(ids(visibleRecordsOf(value, view([{ fieldId: TEXT.id, operator: "startsWith", value: "Alpha" }])))).toEqual(["rec_a"]);
    // notContains 对空值也成立（空串不含 x）——这是 core 的现有语义，不要另造空值规则。
    expect(ids(visibleRecordsOf(value, view([{ fieldId: TEXT.id, operator: "notContains", value: "x" }])))).toEqual(["rec_b", "rec_d"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: NUMBER.id, operator: "greaterThanOrEqualTo", value: "10" }])))).toEqual(["rec_b", "rec_c"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: NUMBER.id, operator: "lessThan", value: "10" }])))).toEqual(["rec_a"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: STATUS.id, operator: "isNot", value: "opt_todo" }])))).toEqual(["rec_b", "rec_d"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: DATE.id, operator: "equalTo", value: "2026-12-09" }])))).toEqual(["rec_b"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: DATE.id, operator: "lessThan", value: "2026-12-05" }])))).toEqual(["rec_a"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: FILES.id, operator: "isEmpty" }])))).toEqual(["rec_b", "rec_c", "rec_d"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: FILES.id, operator: "isNotEmpty" }])))).toEqual(["rec_a"]);
  });

  it("空值语义：isEmpty / isNotEmpty、值未填的规则不拦截（与多维表一致）", () => {
    const value = table();
    const view = (filters: { fieldId: string; operator: string; value?: unknown }[]) => ({
      id: "v", name: "表格", type: "grid", filters: filters as never,
    });
    expect(ids(visibleRecordsOf(value, view([{ fieldId: TEXT.id, operator: "isEmpty" }])))).toEqual(["rec_d"]);
    expect(ids(visibleRecordsOf(value, view([{ fieldId: TEXT.id, operator: "isNotEmpty" }])))).toEqual(["rec_a", "rec_b", "rec_c"]);
    // 值未填 = 未配置：不拦任何记录
    expect(ids(visibleRecordsOf(value, view([{ fieldId: TEXT.id, operator: "contains", value: "" }])))).toEqual(ids(RECORDS));
    expect(ids(visibleRecordsOf(value, view([{ fieldId: NUMBER.id, operator: "equalTo", value: "" }])))).toEqual(ids(RECORDS));
  });

  it("日期动态值（今天）按注入的 now 求值；跨天不漂移", () => {
    const value = table([record("rec_today", { fld_date: "2026-12-09" }), record("rec_other", { fld_date: "2026-12-10" })]);
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [{ fieldId: DATE.id, operator: "equalTo" as const, value: "today", valueMode: "today" as const }],
    };
    expect(ids(visibleRecordsOf(value, view, { now: new Date(2026, 11, 9, 23, 30) }))).toEqual(["rec_today"]);
    expect(ids(visibleRecordsOf(value, view, { now: new Date(2026, 11, 10, 0, 30) }))).toEqual(["rec_other"]);
  });

  it("未知字段 / 未知操作符按 evaluateFilterNode 现有语义：不猜、不崩，AND 组里视为不拦截", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [
        { fieldId: "fld_missing", operator: "equalTo" as const, value: "whatever" },
        { fieldId: TEXT.id, operator: "contains" as const, value: "Beta" },
      ],
      filterOperator: "and" as const,
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_b"]);
    // 未知操作符：evaluateFilter 落到末尾 return true ⇒ 规则不拦记录
    const unknownOperator = {
      id: "v", name: "表格", type: "grid",
      filters: [{ fieldId: TEXT.id, operator: "madeUp" as never, value: "zzz" }],
    };
    expect(ids(visibleRecordsOf(value, unknownOperator))).toEqual(ids(RECORDS));
  });

  it("未知字段在 OR 组里 = 恒真（evaluateFilterNode 返回 true）——不另造「忽略」语义", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [
        { fieldId: "fld_missing", operator: "equalTo" as const, value: "whatever" },
        { fieldId: TEXT.id, operator: "contains" as const, value: "zzz" },
      ],
      filterOperator: "or" as const,
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(ids(RECORDS));
  });

  it("结构性脏数据（非对象 / 空分组 / 非数组）被挡掉，不抛错", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [null, 42, "x", { filters: [] }, { fieldId: 1, operator: "isEmpty" }, { fieldId: TEXT.id, operator: "isEmpty" }] as never,
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_d"]);
    expect(ids(visibleRecordsOf(value, { id: "v", name: "", type: "grid", filters: "junk" as never }))).toEqual(ids(RECORDS));
  });
});

describe("dataTableCard viewData：排序", () => {
  it("多字段排序：数量降序 → 文本升序；无值排最后（core 字典序）", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      sorts: [
        { fieldId: NUMBER.id, desc: true },
        { fieldId: TEXT.id, desc: false },
      ],
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_b", "rec_c", "rec_a", "rec_d"]);
  });

  it("单选取选项语义序（optionOrder）：空值/已删选项恒排最后", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      sorts: [{ fieldId: STATUS.id, mode: "optionOrder" as const, desc: false }],
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_a", "rec_c", "rec_b", "rec_d"]);
    const reverse = { ...view, sorts: [{ fieldId: STATUS.id, mode: "optionOrder" as const, desc: true }] };
    expect(ids(visibleRecordsOf(value, reverse))).toEqual(["rec_b", "rec_a", "rec_c", "rec_d"]);
  });

  it("排序稳定：同值时保持原顺序；未知字段排序被跳过", () => {
    const value = table([
      record("rec_1", { fld_num: 1 }),
      record("rec_2", { fld_num: 1 }),
      record("rec_3", { fld_num: 1 }),
    ]);
    const view = {
      id: "v", name: "表格", type: "grid",
      sorts: [{ fieldId: "fld_missing", desc: false }, { fieldId: NUMBER.id, desc: false }],
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_1", "rec_2", "rec_3"]);
  });

  it("筛选 + 排序同时生效：先过滤再排序", () => {
    const value = table();
    const view = {
      id: "v", name: "表格", type: "grid",
      filters: [{ fieldId: STATUS.id, operator: "is" as const, value: "opt_todo" }],
      sorts: [{ fieldId: NUMBER.id, desc: true }],
    };
    expect(ids(visibleRecordsOf(value, view))).toEqual(["rec_c", "rec_a"]);
  });

  it("不改原卡值（记录顺序与字段数组都不动）", () => {
    const value = table();
    const before = JSON.stringify(value);
    visibleRecordsOf(value, { id: "v", name: "", type: "grid", sorts: [{ fieldId: NUMBER.id, desc: true }] });
    expect(JSON.stringify(value)).toBe(before);
    expect(ids(value.records)).toEqual(["rec_a", "rec_b", "rec_c", "rec_d"]);
  });
});

describe("dataTableCard viewData：配置归一 / 条数", () => {
  it("sanitizeFilterNodes 保留未知字段规则（求值语义交给 evaluateFilterNode），只丢结构性坏节点", () => {
    expect(sanitizeFilterNodes([
      { fieldId: "fld_missing", operator: "equalTo", value: "x" },
      null,
      { filters: [{ fieldId: TEXT.id, operator: "contains", value: "a" }], operator: "or" },
      { filters: [] },
    ])).toEqual([
      { fieldId: "fld_missing", operator: "equalTo", value: "x" },
      { operator: "or", filters: [{ fieldId: TEXT.id, operator: "contains", value: "a" }] },
    ]);
  });

  it("sanitizeSortRules 只留 fieldId 字符串的对象（未知字段保留、由排序跳过）", () => {
    expect(sanitizeSortRules([{ fieldId: "gone", desc: true }, { fieldId: 1 }, null, { desc: false }])).toEqual([{ fieldId: "gone", desc: true }]);
  });

  it("筛选/排序配置计入卡值字节：保存前 checkDataTableCaps 能拦下超限", () => {
    const value = table();
    const view = value.views[0];
    const before = dataTableCardJsonBytes(value);
    const configured = patchView(value, view.id, {
      filters: [{ fieldId: TEXT.id, operator: "contains", value: "x" }],
      filterOperator: "and",
      sorts: [{ fieldId: NUMBER.id, desc: true }],
    });
    expect(dataTableCardJsonBytes(configured)).toBeGreaterThan(before);
    expect(dataTableCapsOf(configured).ok).toBe(true);

    // 261209：卡值字节上限放宽后，超长筛选值不再触发 caps。
    const huge = patchView(value, view.id, {
      filters: [{ fieldId: TEXT.id, operator: "contains", value: "x".repeat(70 * 1024) }],
      filterOperator: "and",
    });
    expect(dataTableCapsOf(huge).ok).toBe(true);
  });

  it("viewConfigCountsOf：筛选按规则数（分组不单独计），排序按条数", () => {
    expect(viewConfigCountsOf(undefined)).toEqual({ filters: 0, sorts: 0 });
    expect(viewConfigCountsOf({
      id: "v", name: "", type: "grid",
      filters: [
        { fieldId: TEXT.id, operator: "isEmpty" },
        { operator: "or", filters: [{ fieldId: NUMBER.id, operator: "isEmpty" }, { fieldId: DATE.id, operator: "isEmpty" }] },
      ],
      sorts: [{ fieldId: NUMBER.id, desc: true }, { fieldId: TEXT.id }],
    })).toEqual({ filters: 3, sorts: 2 });
  });
});
