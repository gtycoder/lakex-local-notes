/**
 * 内联数据表卡（features/editor/dataTableCard）的**纯 UI 模型**：模板 / 字段类型 / 视图派生 /
 * 复制导出 / 上限换算 / 附件引用归一。
 *
 * 卡值的真正写操作仍由 `core/dataTableCard/ops` 负责；这里只补两处 core 没有的能力：
 * - 追加**指定类型**的字段（core 的 `addTextField` 只收文本；附件 / 单选 / 日期是 P1 新增）；
 * - 写**视图配置**（看板分组字段 / 画册封面字段）与按视图派生列 / 卡片。
 *
 * 所有函数都是纯函数；输入未变化时返回原引用（调用方据此判断 no-op）。
 */
import type {
  BitableField,
  BitableFieldOption,
  BitableFieldType,
  BitableRecord,
  BitableView,
} from "../../../core/bitable/types.js";
import { BITABLE_FIELD_TYPE_LABEL } from "../../../core/bitable/types.js";
import {
  bitableFieldText,
  createBitableField,
  createBitableFieldOptions,
} from "../../../core/bitableDoc.js";
import {
  DATA_TABLE_MAX_FIELDS,
  decodeDataTableValue,
  dataTableValueBytes,
  checkDataTableCaps,
  type DataTableAttachmentRef,
  type DataTableCardValue,
  type DataTableCapsResult,
} from "../../../core/dataTableCard/value.js";

export type { DataTableAttachmentRef };
import {
  addSelectOption,
  deleteSelectOption,
  galleryCoverOf,
  kanbanGroupFieldOf,
  renameSelectOption,
} from "../../../core/dataTableCard/ops.js";
import { isDataTableImageRef } from "../dataTableAssets.js";
// 261209 P1：注册名 / 模板 initValue 搬进**轻模块** initValues.ts（移动端 dock 只引它，不引卡 UI）。
// 这里 re-export 保持对外 API 不变；本地仍要名字才能拼 $name。
import { DATA_TABLE_CARD_NAME } from "./initValues.js";

export {
  DATA_TABLE_CARD_NAME,
  DATA_TABLE_GALLERY_CARD_NAME,
  DATA_TABLE_KANBAN_CARD_NAME,
  DATA_TABLE_TEMPLATES,
  DATA_TABLE_TEMPLATE_CARD_NAME,
  type DataTableTemplate,
} from "./initValues.js";

/** P1 支持的 5 种字段类型（其余类型从旧数据读到时按文本展示，不清空）。 */
export const DATA_TABLE_FIELD_TYPES: readonly BitableFieldType[] = ["text", "number", "select", "date", "attachment"];

export const DATA_TABLE_FIELD_TYPE_LABEL: Partial<Record<BitableFieldType, string>> = {
  text: "文本",
  number: "数字",
  select: "单选",
  date: "日期",
  attachment: "图片/附件",
};

/** 新建字段时的默认名（避免和已有字段重名）。 */
export function nextFieldName(fields: readonly BitableField[], type: BitableFieldType): string {
  const base = type === "text" ? "字段" : (DATA_TABLE_FIELD_TYPE_LABEL[type] ?? BITABLE_FIELD_TYPE_LABEL[type] ?? "字段");
  const used = new Set(fields.map((field) => field.name));
  let index = fields.length + 1;
  while (used.has(base + " " + index)) index += 1;
  return base + " " + index;
}

const SELECT_DEFAULT_OPTIONS = ["选项 1", "选项 2", "选项 3"] as const;

/** 追加一个指定类型的字段；字段数触顶返回原引用（与 core ops 同口径）。 */
export function addFieldOfType(
  value: DataTableCardValue,
  type: BitableFieldType,
  name?: string,
): DataTableCardValue {
  if (value.fields.length >= DATA_TABLE_MAX_FIELDS) return value;
  const clean = typeof name === "string" ? name.trim() : "";
  const field = createBitableField(type, clean || nextFieldName(value.fields, type));
  if (type === "select") field.options = createBitableFieldOptions([...SELECT_DEFAULT_OPTIONS]);
  return { ...value, fields: [...value.fields, field] };
}

/** 改视图配置（看板分组 / 画册封面等）；视图不存在 / 无变化返回原引用。 */
export function patchView(
  value: DataTableCardValue,
  viewId: string,
  patch: Partial<BitableView>,
): DataTableCardValue {
  const index = value.views.findIndex((view) => view.id === viewId);
  if (index < 0) return value;
  const nextView = { ...value.views[index], ...patch };
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof BitableView>) {
    if (patch[key] !== value.views[index][key]) changed = true;
  }
  if (!changed) return value;
  const views = value.views.slice();
  views[index] = nextView;
  return { ...value, views };
}

/** 当前视图（activeViewId 失效时回落第一个）。 */
export function activeViewOf(value: DataTableCardValue): BitableView | undefined {
  return value.views.find((view) => view.id === value.activeViewId) ?? value.views[0];
}

/** 视图的渲染分支：P1 只实现这三类，其余（表单/日历/未知）按表格安全回退。 */
export function renderKindOf(view: BitableView | undefined): "grid" | "kanban" | "gallery" {
  if (view?.type === "kanban") return "kanban";
  if (view?.type === "gallery") return "gallery";
  return "grid";
}

/** 看板分组字段（仅单选；未配置/失效 → null）。 */
export function kanbanFieldOf(view: BitableView | undefined, fields: readonly BitableField[]): BitableField | null {
  return kanbanGroupFieldOf(view, fields);
}

/** 有单选字段可用来做看板分组（切换下拉的候选）。 */
export function selectFieldsOf(fields: readonly BitableField[]): BitableField[] {
  return fields.filter((field) => field.type === "select");
}

export interface DataTableKanbanColumn {
  key: string;
  label: string;
  color?: string;
  optionId: string | null;
  records: BitableRecord[];
}

/** 看板列 = 单选字段的选项（按选项顺序）+ 非空「未分组」列。字段不可用时返回 null。 */
export function kanbanColumnsOf(
  value: DataTableCardValue,
  view: BitableView | undefined,
): { field: BitableField; columns: DataTableKanbanColumn[] } | null {
  const field = kanbanGroupFieldOf(view, value.fields);
  if (!field) return null;
  const options = field.options ?? [];
  const byOption = new Map<string, BitableRecord[]>(options.map((option) => [option.id, []]));
  const ungrouped: BitableRecord[] = [];
  for (const record of value.records) {
    const raw = record.values[field.id];
    const matched = options.find((option) => option.id === raw || option.name === raw);
    if (matched) byOption.get(matched.id)?.push(record);
    else ungrouped.push(record);
  }
  const columns: DataTableKanbanColumn[] = options.map((option) => ({
    key: option.id,
    label: option.name || "未命名选项",
    color: option.color,
    optionId: option.id,
    records: byOption.get(option.id) ?? [],
  }));
  if (ungrouped.length > 0 || columns.length === 0) {
    columns.push({ key: "", label: "未分组", optionId: null, records: ungrouped });
  }
  return { field, columns };
}

/** 单选字段的选项名（按 id 或旧数据里的 name 反查）。 */
export function optionLabelOf(field: BitableField, raw: unknown): string {
  if (typeof raw !== "string" || !raw) return "";
  const option = (field.options ?? []).find((item) => item.id === raw || item.name === raw);
  return option?.name ?? raw;
}

/** 单选字段的选项（用于单元格下拉 / 看板列头色点）。 */
export function optionsOf(field: BitableField): BitableFieldOption[] {
  return field.options ?? [];
}

/** 单选单元格的下拉值：新数据是 option id；旧数据里存选项名的也认（返回匹配的 id）。 */
export function optionValueOf(field: BitableField, raw: unknown): string {
  if (typeof raw !== "string" || !raw) return "";
  const options = optionsOf(field);
  return (options.find((option) => option.id === raw) ?? options.find((option) => option.name === raw))?.id ?? raw;
}

/**
 * 选项管理浮层的**保存草稿**：id = 已有选项（null = 本次新增），name 已由浮层校验去重/非空。
 * 保存由 applySelectOptionDrafts 组合 core 的三个不可变 op，一次落一份卡值（一次撤销事务）。
 */
export interface DataTableSelectOptionDraft {
  id: string | null;
  name: string;
}

/**
 * 把浮层草稿落成卡值（删除 → 改名 → 新增，全部走 core ops）：
 * - 先删草稿里已移除的选项（op 会清掉等于 option id / 旧选项名的单元格）；
 * - 改名按「目标名没被占用」的顺序应用；互相占名的环（A↔B）先改临时唯一名再改终名，
 *   避免逐条 rename 因中间态重名被拒而留下错误结果；
 * - 任一步触顶 / 失败 → 返回原引用（整批不保存，绝不落半份）。
 */
export function applySelectOptionDrafts(
  value: DataTableCardValue,
  fieldId: string,
  drafts: readonly DataTableSelectOptionDraft[],
): DataTableCardValue {
  const field = value.fields.find((item) => item.id === fieldId);
  if (!field || field.type !== "select") return value;
  // 空名 / 重名整批拒绝（浮层也会禁用保存；这里兜住直接调用，绝不落半份）。
  const trimmedDrafts = drafts.map((draft) => ({ id: draft.id, name: draft.name.trim() }));
  if (trimmedDrafts.some((draft) => !draft.name)) return value;
  if (new Set(trimmedDrafts.map((draft) => draft.name)).size !== trimmedDrafts.length) return value;
  const options = field.options ?? [];
  const keptIds = new Set(
    trimmedDrafts
      .map((draft) => draft.id)
      .filter((id): id is string => typeof id === "string" && id !== ""),
  );

  let next = value;
  for (const option of options) {
    if (keptIds.has(option.id)) continue;
    next = deleteSelectOption(next, fieldId, option.id);
  }

  const currentNameOf = new Map<string, string>();
  for (const option of options) {
    if (keptIds.has(option.id)) currentNameOf.set(option.id, option.name);
  }
  const usedNames = new Set(currentNameOf.values());
  const pending = trimmedDrafts
    .filter((draft): draft is { id: string; name: string } => typeof draft.id === "string" && draft.id !== "")
    .filter((draft) => currentNameOf.get(draft.id) !== draft.name);

  let tempSeq = 0;
  while (pending.length > 0) {
    const index = pending.findIndex((draft) => !usedNames.has(draft.name));
    if (index >= 0) {
      const [draft] = pending.splice(index, 1);
      const previousName = currentNameOf.get(draft.id) ?? "";
      const renamed = renameSelectOption(next, fieldId, draft.id, draft.name);
      if (renamed === next) return value;
      next = renamed;
      if (previousName) usedNames.delete(previousName);
      usedNames.add(draft.name);
      currentNameOf.set(draft.id, draft.name);
      continue;
    }
    // 环：先给第一项一个临时唯一名，让循环继续。
    const draft = pending[0];
    const previousName = currentNameOf.get(draft.id) ?? "";
    let temp = "__option_" + tempSeq;
    tempSeq += 1;
    while (usedNames.has(temp)) {
      temp = "__option_" + tempSeq;
      tempSeq += 1;
    }
    const renamed = renameSelectOption(next, fieldId, draft.id, temp);
    if (renamed === next) return value;
    next = renamed;
    if (previousName) usedNames.delete(previousName);
    usedNames.add(temp);
    currentNameOf.set(draft.id, temp);
  }

  for (const draft of trimmedDrafts) {
    if (draft.id) continue;
    const added = addSelectOption(next, fieldId, draft.name);
    if (added === next) return value;
    next = added;
  }
  return next;
}

/** 单元格展示文本（复制 / 导出 / 画册标题用；附件只列展示名）。 */
export function cellTextOf(record: BitableRecord, field: BitableField): string {
  if (field.type === "attachment" || field.type === "image") {
    return attachmentRefsOf(record.values[field.id]).map((ref) => ref.name).join(", ");
  }
  try {
    return bitableFieldText(record, field);
  } catch {
    const raw = record.values[field.id];
    return raw == null ? "" : String(raw);
  }
}

/** 主字段文本（行标题 / 看板卡片标题 / 画册卡片标题）。 */
export function recordTitleOf(value: DataTableCardValue, record: BitableRecord): string {
  const primary = value.fields[0];
  return primary ? cellTextOf(record, primary) : "";
}

// ---------------------------------------------------------------------------
// 附件 / 图片引用
// ---------------------------------------------------------------------------

function isAttachmentField(field: BitableField): boolean {
  return field.type === "attachment" || field.type === "image";
}

/** 宽容读取附件单元格：数组 / 单个对象 / 空值都归一成引用数组。 */
export function attachmentRefsOf(cell: unknown): DataTableAttachmentRef[] {
  const raw = Array.isArray(cell) ? cell : cell == null ? [] : [cell];
  const out: DataTableAttachmentRef[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const url = item.trim();
      if (!url) continue;
      const filename = url.split("?")[0].split("/").pop() || url;
      out.push({ filename, url, name: filename, size: 0 });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const filename = typeof record.filename === "string"
      ? record.filename
      : typeof record.file === "string" ? record.file : "";
    const url = typeof record.url === "string" ? record.url : "";
    if (!filename && !url) continue;
    const name = typeof record.name === "string" && record.name.trim() ? record.name : filename || "附件";
    const size = typeof record.size === "number" && Number.isFinite(record.size) && record.size >= 0 ? record.size : 0;
    const ref: DataTableAttachmentRef = { filename: filename || url, url, name, size };
    if (typeof record.mime === "string" && record.mime) ref.mime = record.mime;
    out.push(ref);
  }
  return out;
}

/** 该附件引用是否图片（走 dataTableAssets 的单一判据：磁盘名扩展名）。 */
export function isImageRef(ref: Pick<DataTableAttachmentRef, "filename">): boolean {
  return isDataTableImageRef(ref);
}

/** 一条记录里所有附件字段的引用（画册封面 / 预览画廊用）。 */
export function attachmentRefsOfRecord(record: BitableRecord, fields: readonly BitableField[]): DataTableAttachmentRef[] {
  const out: DataTableAttachmentRef[] = [];
  for (const field of fields) {
    if (!isAttachmentField(field)) continue;
    out.push(...attachmentRefsOf(record.values[field.id]));
  }
  return out;
}

/** 一条记录里的图片引用（按字段顺序 → 单元格内顺序）。 */
export function imageRefsOfRecord(record: BitableRecord, fields: readonly BitableField[]): DataTableAttachmentRef[] {
  return attachmentRefsOfRecord(record, fields).filter(isImageRef);
}

/** 画册封面（url 字符串，走 core 的 galleryCoverOf；配置失效时返回 null）。 */
export function galleryCoverUrl(
  view: BitableView | undefined,
  record: BitableRecord | undefined,
  fields: readonly BitableField[],
): string | null {
  return galleryCoverOf(view, record, fields);
}

/** 画册封面引用（用于缩略图 / 原图预览）；封面 url 匹配不到引用时返回 null。 */
export function galleryCoverRefOf(
  view: BitableView | undefined,
  record: BitableRecord | undefined,
  fields: readonly BitableField[],
): DataTableAttachmentRef | null {
  const url = galleryCoverUrl(view, record, fields);
  if (!url) return null;
  return attachmentRefsOfRecord(record as BitableRecord, fields).find((ref) => ref.url === url) ?? { filename: url, url, name: "封面", size: 0 };
}

/** 附件引用元数据的保守估计（字节上限预检用；实际上传后再按真实 ref 精算）。 */
export const DATA_TABLE_ATTACHMENT_REF_ESTIMATE_BYTES = 256;

// ---------------------------------------------------------------------------
// 上限（含内核 `$htmlStr`）
// ---------------------------------------------------------------------------

const utf8Encoder = new TextEncoder();

/**
 * 整份内核卡值的 JSON 字节数（含 `$name` + `$htmlStr`；不含 percent-encoding、不含附件字节）。
 * 与实测口径一致：卡值落盘 = JSON + `$htmlStr` + encoding。
 */
export function dataTableCardJsonBytes(value: DataTableCardValue): number {
  const html = dataTableWriteHtml(value);
  const full = JSON.stringify({
    $name: DATA_TABLE_CARD_NAME,
    $htmlStr: html,
    version: value.version,
    tableId: value.tableId,
    name: value.name,
    fields: value.fields,
    records: value.records,
    views: value.views,
    activeViewId: value.activeViewId,
  });
  return utf8Encoder.encode(full).length;
}

/** 字节上限检查（把 `$htmlStr` 的差额交给 core 的 checkDataTableCaps）。 */
export function dataTableCapsOf(value: DataTableCardValue): DataTableCapsResult {
  const extra = dataTableCardJsonBytes(value) - dataTableValueBytes(value);
  return checkDataTableCaps(value, extra);
}

// ---------------------------------------------------------------------------
// 模板（插入面板三个入口）
// ---------------------------------------------------------------------------
// 261209 P1：模板 initValue / createDataTableValue / isTemplateValue* 全部搬进**轻模块**
// ./initValues.ts（只依赖 core 的纯卡值，移动端 dock 静态引入它不背卡 UI）。这里只 re-export，
// 保证 model.ts 既有导出面不变（卡组件 / 测试仍可从这里取）。
export {
  createDataTableValue,
  DATA_TABLE_GALLERY_INITIAL_VALUE,
  DATA_TABLE_INITIAL_VALUE,
  DATA_TABLE_KANBAN_INITIAL_VALUE,
  DATA_TABLE_TEMPLATE_VALUE,
  isTemplateValue,
  isTemplateValueOf,
} from "./initValues.js";

// ---------------------------------------------------------------------------
// 复制 / 导出
// ---------------------------------------------------------------------------

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string);
}

/** 复制（text/plain）：制表符分隔；单元格内换行压平，粘贴到 Excel 不破列。 */
export function dataTableWriteText(value: unknown): string {
  const table = decodeForExport(value);
  if (!table) return "";
  const clean = (text: string) => text.replace(/\t/g, " ").replace(/\r?\n/g, " ");
  const lines = [table.fields.map((field) => clean(field.name)).join("\t")];
  for (const record of table.records) {
    lines.push(table.fields.map((field) => clean(cellTextOf(record, field))).join("\t"));
  }
  return lines.join("\n");
}

/** 复制（text/html）：最小只读 <table>，全部转义。 */
export function dataTableWriteHtml(value: unknown): string {
  const table = decodeForExport(value);
  if (!table) return "";
  const head = table.fields.map((field) => `<th>${escapeHtml(field.name)}</th>`).join("");
  const body = table.records
    .map((record) => `<tr>${table.fields.map((field) => `<td>${escapeHtml(cellTextOf(record, field))}</td>`).join("")}</tr>`)
    .join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function decodeForExport(value: unknown): DataTableCardValue | null {
  if (!value || typeof value !== "object") return null;
  try {
    const table = decodeDataTableValue(value);
    return table.fields.length > 0 ? table : null;
  } catch {
    return null;
  }
}
