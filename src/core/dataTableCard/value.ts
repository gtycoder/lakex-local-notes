/**
 * 内联数据表卡（core/dataTableCard）：**纯卡值模型**（无 React / DOM / 内核接线）。
 *
 * 一个卡 = 一张表：字段 / 记录 / 视图直接复用 core/bitable 的类型（BitableField /
 * BitableRecord / BitableView），本模块只补「卡值外壳 + 上限 + 宽容解码」。
 * 卡值随 Lake 正文同步，所以这里的所有函数都必须是纯函数、可 JSON 序列化。
 *
 * 上限（产品硬约束，UI 与写入路径共用同一套）：
 * - 10 字段（含主字段；261210 用户裁决：从 20 压缩到 10）；
 * - 200 行（含空行）；
 * - 2000 个**非空单元格**（空串 / 空附件数组不算；一行里填了几格都计入）；
 * - 卡值 JSON 软 48 KiB / 硬 64 KiB。
 * 依据（261209 机制 spike 实测，桌面卡值落盘 = JSON + `$htmlStr` + percent-encoding）：
 * 100 行 × 2 列填满 ≈ 24 KB JSON / 45 KB encoded；200 行 × 5 列填满 ≈ 84 KB JSON /
 * 168 KB encoded。即 encoded 体积约是 JSON 的 1.8–1.9 倍、`$htmlStr` 又占 JSON 的一半左右，
 * 所以「64 KiB JSON（含 `$htmlStr`）」对应的 .lake 属性约 120 KB，是内联卡可接受的硬顶；
 * 48 KiB 是软限（仍可写，只提示用户尽快转独立多维表文档，避免继续增长到硬顶）。
 * **附件字节不计入**（文件在宿主 note-assets，单文件 25 MiB；261210 用户裁决：**取消每记录附件个数上限**）；
 * 261209 用户裁决：卡值字节 / 非空单元格上限放宽，**只限行数与字段数**。
 * 行/字段上限在 ops 里直接拦住；checkDataTableCaps 只做这两项兜底（UI 明确提示）。
 */
import type { BitableField, BitableRecord, BitableView, BitableViewType } from "../bitable/types.js";
import { newBitableId, nowIso } from "../bitable/types.js";

export const DATA_TABLE_CARD_VERSION = 1 as const;

export const DATA_TABLE_DEFAULT_NAME = "数据表";
export const DATA_TABLE_DEFAULT_VIEW_NAME = "表格";
export const DATA_TABLE_PRIMARY_FIELD_NAME = "字段 1";

/** 字段数上限（含主字段；261210 用户裁决：20 → 10）。 */
export const DATA_TABLE_MAX_FIELDS = 10;
/** 记录数上限（含空行）。 */
export const DATA_TABLE_MAX_RECORDS = 200;

/**
 * 上限的单一来源：**只限行数与字段数**（261209 用户裁决：卡值字节 / 非空单元格上限放宽）。
 * 卡值大小仍可由 `dataTableValueBytes` 读出用于展示，但不再参与写入门禁。
 */
export const DATA_TABLE_CAPS = {
  fields: DATA_TABLE_MAX_FIELDS,
  records: DATA_TABLE_MAX_RECORDS,
} as const;

/**
 * 卡值 = 一张多维表。
 * version 是格式版本；tableId 让同一篇正文里的多张卡互相区分（也便于以后引用）；
 * fields[0] = 主字段（文本，行标题），不可删除。
 */
export interface DataTableCardValue {
  version: typeof DATA_TABLE_CARD_VERSION;
  tableId: string;
  name: string;
  fields: BitableField[];
  records: BitableRecord[];
  views: BitableView[];
  activeViewId: string;
}

/**
 * 卡片内「附件 / 图片」单元格的一项。与多维表文档里的 BitableAttachment（file/name/size）
 * 不同：卡值里的附件是**正文资产引用**，需要 url 才能在卡内直接渲染，filename 是稳定去重键。
 */
export interface DataTableAttachmentRef {
  filename: string;
  url: string;
  name: string;
  size: number;
  mime?: string;
}

/** 超限原因：字段 / 行 / 非空单元格 / 卡值字节。 */
/** 超限原因（261209：只剩行数 / 字段数）。 */
export type DataTableCapReason = "fields" | "records";

/**
 * 上限检查结果：
 * - `ok: true` = 在限内；
 * - `ok: false` = 超过硬限，调用方应拒绝这次增长。
 */
export type DataTableCapsResult =
  | { ok: true }
  | { ok: false; reason: DataTableCapReason; limit: number; actual: number };

/** 内部共享的小工具：只有普通对象才算结构化卡值。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 新建一条空记录（id / 时间戳由 core 口径生成）。 */
export function createDataTableRecord(): BitableRecord {
  const ts = nowIso();
  return { id: newBitableId("rec"), values: {}, createdAt: ts, updatedAt: ts };
}

/** 新建一个文本字段。 */
export function createDataTableTextField(name = "字段"): BitableField {
  return { id: newBitableId("fld"), name, type: "text" };
}

const DEFAULT_VIEW_NAMES: Record<BitableViewType, string> = {
  grid: "表格",
  form: "表单",
  kanban: "看板",
  gallery: "画册",
  calendar: "日历",
};

/** 新建一个视图（grid 默认行高与多维表文档一致）。 */
export function createDataTableView(type: BitableViewType, name?: string): BitableView {
  const clean = name?.trim();
  const view: BitableView = { id: newBitableId("vew"), name: clean || DEFAULT_VIEW_NAMES[type], type };
  if (type === "grid") view.rowHeight = "low";
  return view;
}

/** 下一个不冲突的默认文本列名（「字段 N」）。 */
export function nextDataTableFieldName(fields: readonly BitableField[]): string {
  const used = new Set(fields.map((field) => field.name));
  let index = fields.length + 1;
  while (used.has(`字段 ${index}`)) index += 1;
  return `字段 ${index}`;
}

/**
 * 空表（坏数据的唯一回退）：1 个文本主字段 + 0 行 + 1 个 grid 视图。
 * 每次调用生成新的 id（同一张卡的所有写操作必须走不可变 ops，不能复用同一份可变对象）。
 */
export function emptyDataTableValue(): DataTableCardValue {
  const field = createDataTableTextField(DATA_TABLE_PRIMARY_FIELD_NAME);
  const view = createDataTableView("grid", DATA_TABLE_DEFAULT_VIEW_NAME);
  return {
    version: DATA_TABLE_CARD_VERSION,
    tableId: newBitableId("tbl"),
    name: DATA_TABLE_DEFAULT_NAME,
    fields: [field],
    records: [],
    views: [view],
    activeViewId: view.id,
  };
}

/** 卡值 → 稳定 JSON 字符串（键顺序固定；未知顶层键不落盘）。 */
export function encodeDataTableValue(value: DataTableCardValue): string {
  return JSON.stringify({
    version: DATA_TABLE_CARD_VERSION,
    tableId: value.tableId,
    name: value.name,
    fields: value.fields,
    records: value.records,
    views: value.views,
    activeViewId: value.activeViewId,
  });
}

/**
 * 单元格是否算「非空」：空串 / 纯空白 / 空数组 / null / undefined 不算，0 和 false 算。
 * 附件单元格的「空数组」= 没放附件（删掉最后一个附件后保留 `[]`，不应占额度）。
 */
export function isNonEmptyDataTableCell(cell: unknown): boolean {
  if (cell === undefined || cell === null) return false;
  if (typeof cell === "string") return cell.trim() !== "";
  if (Array.isArray(cell)) return cell.length > 0;
  if (isPlainObject(cell)) return Object.keys(cell).length > 0;
  return true;
}

/** 卡值里的非空单元格数（上限判据之一；任何记录 / 字段组合都逐格数，不依赖视图）。 */
export function countDataTableNonEmptyCells(value: DataTableCardValue): number {
  const fieldIds = value.fields.map((field) => field.id);
  let count = 0;
  for (const record of value.records) {
    for (const fieldId of fieldIds) {
      if (isNonEmptyDataTableCell(record.values[fieldId])) count += 1;
    }
  }
  return count;
}

const utf8Encoder = new TextEncoder();

/**
 * 卡值编码后的 UTF-8 字节数（上限判据的唯一口径）。
 * `extraBytes` = 内核在卡壳上加的字段（`$name` / `$htmlStr`）的 UTF-8 字节数；
 * UI 用 `dataTableCardJsonBytes` 把整份内核卡值算出来再传差额，纯 core 测试默认 0。
 */
export function dataTableValueBytes(value: DataTableCardValue, extraBytes = 0): number {
  return utf8Encoder.encode(encodeDataTableValue(value)).length
    + (Number.isFinite(extraBytes) && extraBytes > 0 ? Math.round(extraBytes) : 0);
}

/**
 * 上限检查：只查字段 / 记录（261209 用户裁决：字节与非空单元格上限放宽）。
 * `_extraBytes` 仅为兼容既有调用签名保留（内核 `$htmlStr` 差额），不再参与判定。
 */
export function checkDataTableCaps(value: DataTableCardValue, _extraBytes = 0): DataTableCapsResult {
  if (value.fields.length > DATA_TABLE_MAX_FIELDS) {
    return { ok: false, reason: "fields", limit: DATA_TABLE_MAX_FIELDS, actual: value.fields.length };
  }
  if (value.records.length > DATA_TABLE_MAX_RECORDS) {
    return { ok: false, reason: "records", limit: DATA_TABLE_MAX_RECORDS, actual: value.records.length };
  }
  return { ok: true };
}

function parseJsonString(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const text = raw.trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function normalizeFields(raw: unknown): BitableField[] {
  const out: BitableField[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (out.length >= DATA_TABLE_MAX_FIELDS) break;
      if (!isPlainObject(item)) continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const type = typeof item.type === "string" ? item.type.trim() : "";
      if (!id || !type || seen.has(id)) continue;
      seen.add(id);
      const name = typeof item.name === "string" && item.name.trim() ? item.name : type;
      out.push({ ...item, id, name, type });
    }
  }
  if (out.length === 0) {
    out.push(createDataTableTextField(DATA_TABLE_PRIMARY_FIELD_NAME));
    return out;
  }
  // 主字段必须是文本：优先把已有的文本字段提到最前（保留全部数据），没有才补一个。
  if (out[0].type !== "text") {
    const textIndex = out.findIndex((field) => field.type === "text");
    if (textIndex > 0) {
      const [primary] = out.splice(textIndex, 1);
      out.unshift(primary);
    } else {
      out.unshift(createDataTableTextField(nextDataTableFieldName(out)));
      if (out.length > DATA_TABLE_MAX_FIELDS) out.length = DATA_TABLE_MAX_FIELDS;
    }
  }
  return out;
}

function normalizeRecords(raw: unknown): BitableRecord[] {
  const out: BitableRecord[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.length >= DATA_TABLE_MAX_RECORDS) break;
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const values: Record<string, unknown> = {};
    if (isPlainObject(item.values)) {
      for (const [key, cell] of Object.entries(item.values)) {
        if (cell !== undefined) values[key] = cell;
      }
    }
    const createdAt = typeof item.createdAt === "string" && item.createdAt ? item.createdAt : nowIso();
    const updatedAt = typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : createdAt;
    out.push({ ...item, id, values, createdAt, updatedAt });
  }
  return out;
}

function normalizeViews(raw: unknown): BitableView[] {
  const out: BitableView[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isPlainObject(item)) continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const type = typeof item.type === "string" ? item.type.trim() : "";
      if (!id || !type || seen.has(id)) continue;
      seen.add(id);
      const name = typeof item.name === "string" && item.name.trim() ? item.name : type;
      out.push({ ...item, id, name, type });
    }
  }
  if (out.length === 0) out.push(createDataTableView("grid", DATA_TABLE_DEFAULT_VIEW_NAME));
  return out;
}

/**
 * 宽容读取卡值（从未知数据 → 卡值，**永不抛错、永不返回 null**）：
 * - 坏 JSON / 非对象 → 空表；
 * - 缺字段 → 补一个文本主字段并保留其它可用部分；
 * - 主字段不是文本 → 把已有文本字段提到最前；没有文本字段才补新的；
 * - 缺视图 → 补一个 grid；activeViewId 失效 → 回落第一个视图；
 * - 字段 / 记录超过硬上限（20 / 200）时只保留前 N 个（保证模型自身不越界）；
 *   非空单元格数 / 字节上限不在这里截断，UI 用 checkDataTableCaps 给出提示并拒绝继续增长。
 */
export function decodeDataTableValue(raw: unknown): DataTableCardValue {
  const parsed = parseJsonString(raw);
  if (!isPlainObject(parsed)) return emptyDataTableValue();
  try {
    const fields = normalizeFields(parsed.fields);
    const records = normalizeRecords(parsed.records);
    const views = normalizeViews(parsed.views);
    const tableId = typeof parsed.tableId === "string" && parsed.tableId.trim() ? parsed.tableId.trim() : newBitableId("tbl");
    const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : DATA_TABLE_DEFAULT_NAME;
    const activeViewId = typeof parsed.activeViewId === "string" && views.some((view) => view.id === parsed.activeViewId)
      ? parsed.activeViewId
      : views[0].id;
    return {
      version: DATA_TABLE_CARD_VERSION,
      tableId,
      name,
      fields,
      records,
      views,
      activeViewId,
    };
  } catch {
    return emptyDataTableValue();
  }
}
