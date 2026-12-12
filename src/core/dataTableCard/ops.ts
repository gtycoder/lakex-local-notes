/**
 * 内联数据表卡（core/dataTableCard）：**不可变写操作**（行 / 列 / 视图 / 附件）。
 *
 * 约定：
 * - 全部纯函数，返回新卡值；**输入与结果相同（含无效 id / 未变化 / 触顶）时返回原引用**，
 *   这样调用方可以用 `next === prev` 判断要不要落一次卡值（= 一次撤销事务）。
 * - 行 / 字段上限在这里按 `DATA_TABLE_MAX_RECORDS` / `DATA_TABLE_MAX_FIELDS` 直接拦住；
 *   上限的单一来源 = value.ts（261209 起只限行/字段，字节与非空单元不再拦），
 *   避免一次文字输入被静默丢弃。
 * - 主字段 = fields[0]（文本），删除主字段是 no-op。
 * - 删除字段时同步清掉记录值和视图里所有指向它的配置（与多维表文档层同一口径）。
 */
import type {
  BitableField,
  BitableFieldOption,
  BitableFieldType,
  BitableFillRule,
  BitableFilterGroup,
  BitableFilterNode,
  BitableRecord,
  BitableView,
  BitableViewType,
} from "../bitable/types.js";
import { BITABLE_OPTION_PALETTE, newBitableId, nowIso } from "../bitable/types.js";
import {
  DATA_TABLE_MAX_FIELDS,
  DATA_TABLE_MAX_RECORDS,
  checkDataTableCaps,
  createDataTableRecord,
  createDataTableTextField,
  createDataTableView,
  isNonEmptyDataTableCell,
  isPlainObject,
  nextDataTableFieldName,
  type DataTableAttachmentRef,
  type DataTableCardValue,
} from "./value.js";

/** 单元格值语义相等（支持附件数组 / 普通对象；对象键顺序不影响结果）。 */
function cellValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => cellValuesEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && cellValuesEqual(a[key], b[key]));
  }
  return false;
}

/** 写一个已知记录索引的单元格（内部用；调用方已做存在性检查）。 */
function writeCell(
  value: DataTableCardValue,
  recordIndex: number,
  fieldId: string,
  cellValue: unknown,
): DataTableCardValue {
  const record = value.records[recordIndex];
  const records = value.records.slice();
  records[recordIndex] = {
    ...record,
    values: { ...record.values, [fieldId]: cellValue },
    updatedAt: nowIso(),
  };
  return { ...value, records };
}

// ---------------------------------------------------------------------------
// 行
// ---------------------------------------------------------------------------

/** 追加一条空记录；到达 `DATA_TABLE_MAX_RECORDS` 上限返回原引用。 */
export function addRecord(value: DataTableCardValue): DataTableCardValue {
  if (value.records.length >= DATA_TABLE_MAX_RECORDS) return value;
  return { ...value, records: [...value.records, createDataTableRecord()] };
}

/** 删除一条记录；id 不存在返回原引用。 */
export function deleteRecord(value: DataTableCardValue, recordId: string): DataTableCardValue {
  const records = value.records.filter((record) => record.id !== recordId);
  if (records.length === value.records.length) return value;
  return { ...value, records };
}

/**
 * 写一个单元格；记录/字段不存在、或值语义未变化时返回原引用。
 * `undefined` = 清空该单元格（删 key，不写 `undefined`）。
 */
export function updateCell(
  value: DataTableCardValue,
  recordId: string,
  fieldId: string,
  cellValue: unknown,
): DataTableCardValue {
  const recordIndex = value.records.findIndex((record) => record.id === recordId);
  if (recordIndex < 0) return value;
  if (!value.fields.some((field) => field.id === fieldId)) return value;
  const record = value.records[recordIndex];
  const hasValue = Object.prototype.hasOwnProperty.call(record.values, fieldId);
  if (cellValue === undefined) {
    if (!hasValue) return value;
  } else if (hasValue && cellValuesEqual(record.values[fieldId], cellValue)) {
    return value;
  }
  const values = { ...record.values };
  if (cellValue === undefined) delete values[fieldId];
  else values[fieldId] = cellValue;
  const records = value.records.slice();
  records[recordIndex] = { ...record, values, updatedAt: nowIso() };
  return { ...value, records };
}

// ---------------------------------------------------------------------------
// 列
// ---------------------------------------------------------------------------

/** 追加一个文本字段（默认名「字段 N」自动避重）；到达 `DATA_TABLE_MAX_FIELDS` 上限返回原引用。 */
export function addTextField(value: DataTableCardValue, name?: string): DataTableCardValue {
  if (value.fields.length >= DATA_TABLE_MAX_FIELDS) return value;
  const clean = typeof name === "string" ? name.trim() : "";
  const field = createDataTableTextField(clean || nextDataTableFieldName(value.fields));
  return { ...value, fields: [...value.fields, field] };
}

/**
 * 删除一个字段：主字段（fields[0]）/ 不存在 / 只剩一个字段时返回原引用。
 * 同时清掉所有记录里的该列值，以及视图里指向它的配置。
 */
export function deleteField(value: DataTableCardValue, fieldId: string): DataTableCardValue {
  if (value.fields.length <= 1) return value;
  if (value.fields[0]?.id === fieldId) return value;
  const index = value.fields.findIndex((field) => field.id === fieldId);
  if (index < 0) return value;
  const fields = value.fields.filter((field) => field.id !== fieldId);

  let recordsChanged = false;
  const records = value.records.map((record) => {
    if (!Object.prototype.hasOwnProperty.call(record.values, fieldId)) return record;
    recordsChanged = true;
    const values = { ...record.values };
    delete values[fieldId];
    return { ...record, values };
  });

  let viewsChanged = false;
  const views = value.views.map((view) => {
    const stripped = stripFieldFromView(view, fieldId);
    if (stripped !== view) viewsChanged = true;
    return stripped;
  });

  return {
    ...value,
    fields,
    records: recordsChanged ? records : value.records,
    views: viewsChanged ? views : value.views,
  };
}

/** 重命名字段；空名 / 未变化 / 字段不存在返回原引用。 */
export function renameField(value: DataTableCardValue, fieldId: string, name: string): DataTableCardValue {
  const index = value.fields.findIndex((field) => field.id === fieldId);
  if (index < 0) return value;
  const clean = name.trim();
  if (!clean || clean === value.fields[index].name) return value;
  const fields = value.fields.slice();
  fields[index] = { ...value.fields[index], name: clean };
  return { ...value, fields };
}

// ---------------------------------------------------------------------------
// 字段类型 / 单选选项（P1）
// ---------------------------------------------------------------------------

/** 单选字段的选项数上限（改类型自动建选项 / 手动加选项共用；触顶 no-op）。 */
export const DATA_TABLE_MAX_SELECT_OPTIONS = 50;

/** 卡支持的 5 种字段类型（未知类型不改写，按文本展示）。 */
const DATA_TABLE_FIELD_TYPE_SET: ReadonlySet<string> = new Set(["text", "number", "select", "date", "attachment"]);

function isSupportedFieldType(type: string): type is BitableFieldType {
  return DATA_TABLE_FIELD_TYPE_SET.has(type);
}

/** 只要「可解析的十进制文本」，不猜（千分位 / 单位 / 十六进制一律清空）。 */
const NUMBER_TEXT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** 日期只保留恰好 10 位的 YYYY-MM-DD；带时间 / 不补零的旧值不猜。 */
const DATE_TEXT_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseNumberText(text: string): number | null {
  const clean = text.trim();
  if (!clean || !NUMBER_TEXT_RE.test(clean)) return null;
  const numeric = Number(clean);
  return Number.isFinite(numeric) ? numeric : null;
}

function parseDateText(text: string): string | null {
  const clean = text.trim();
  return DATE_TEXT_RE.test(clean) ? clean : null;
}

/** 改类型时把任意旧值读成展示文本（附件 = 文件名列表；单选 = 选项名）。 */
function cellTextForTypeChange(field: BitableField, raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (field.type === "attachment" || field.type === "image") {
    const names = attachmentItems(raw)
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (!isPlainObject(item)) return "";
        const name = typeof item.name === "string" ? item.name.trim() : "";
        return name || attachmentFilename(item);
      })
      .filter(Boolean);
    return names.join(", ");
  }
  if (field.type === "select") {
    if (typeof raw !== "string" || !raw) return typeof raw === "string" ? "" : String(raw);
    const option = (field.options ?? []).find((item) => item.id === raw) ?? (field.options ?? []).find((item) => item.name === raw);
    return option?.name ?? raw;
  }
  return typeof raw === "string" ? raw : String(raw);
}

/** 按记录顺序收集去重后的文本（→select 建选项用）；超过 50 的文本只计数不建。 */
function collectSelectOptionNames(field: BitableField, records: readonly BitableRecord[]): { names: string[]; truncated: number } {
  const names: string[] = [];
  const seen = new Set<string>();
  const overflow = new Set<string>();
  for (const record of records) {
    const name = cellTextForTypeChange(field, record.values[field.id]).trim();
    if (!name) continue;
    if (seen.has(name)) continue;
    if (names.length >= DATA_TABLE_MAX_SELECT_OPTIONS) {
      overflow.add(name);
      continue;
    }
    seen.add(name);
    names.push(name);
  }
  return { names, truncated: overflow.size };
}

function buildSelectOptions(names: readonly string[]): BitableFieldOption[] {
  return names.map((name, index) => ({
    id: newBitableId("opt"),
    name,
    color: BITABLE_OPTION_PALETTE[index % BITABLE_OPTION_PALETTE.length],
  }));
}

/**
 * 原值已超限时只允许缩减（与 UI 的 applyDraft 同口径）；
 * 增长或持平在触顶状态下都拒绝 —— 改类型 / 选项操作不能绕过 caps。
 * （261210：无历史数据，解码已按上限归一 ⇒ 正常只会「在限内」或「增长触顶」。）
 */
function growsBeyondCaps(current: DataTableCardValue, next: DataTableCardValue): boolean {
  const nextCaps = checkDataTableCaps(next);
  if (nextCaps.ok) return false;
  const currentCaps = checkDataTableCaps(current);
  return currentCaps.ok || nextCaps.actual >= currentCaps.actual;
}

/**
 * 改字段类型（5 种；主字段只允许 text）。
 *
 * 转换规则（写死，不猜）：
 * - →number：仅纯十进制文本转 number，其余清空；
 * - →select：按去重后的现有文本建选项（≤ 50，超出截断），单元格值写 option id；
 * - →date：仅保留 YYYY-MM-DD，其余清空；
 * - →attachment：清空单元格（无法凭空造引用）；
 * - →text：文本原样；number / date 转字符串；select 用选项名；附件用文件名列表。
 *
 * 视图配置里对该字段的引用**不动**（filters / sorts 后续做）；字段数 / 记录数不变，
 * 非空单元格数不会增长，字节增长触顶时返回原引用。
 */
export function changeFieldType(
  value: DataTableCardValue,
  fieldId: string,
  type: BitableFieldType,
): DataTableCardValue {
  const index = value.fields.findIndex((field) => field.id === fieldId);
  if (index < 0) return value;
  const field = value.fields[index];
  if (!isSupportedFieldType(type) || field.type === type) return value;
  if (index === 0 && type !== "text") return value;

  const selectInfo = type === "select" ? collectSelectOptionNames(field, value.records) : null;
  const options = selectInfo ? buildSelectOptions(selectInfo.names) : null;
  const optionIdByName = selectInfo
    ? new Map(selectInfo.names.map((name, optionIndex) => [name, options![optionIndex].id]))
    : null;

  let recordsChanged = false;
  const records = value.records.map((record) => {
    const hasValue = Object.prototype.hasOwnProperty.call(record.values, fieldId);
    const raw = record.values[fieldId];
    const text = cellTextForTypeChange(field, raw);
    let nextCell: unknown;
    if (type === "number") nextCell = parseNumberText(text) ?? undefined;
    else if (type === "date") nextCell = parseDateText(text) ?? undefined;
    else if (type === "select") {
      const name = text.trim();
      nextCell = name ? optionIdByName?.get(name) : undefined;
    } else if (type === "attachment") nextCell = undefined;
    else nextCell = text === "" ? undefined : text;

    if (nextCell === undefined) {
      if (!hasValue) return record;
      recordsChanged = true;
      const values = { ...record.values };
      delete values[fieldId];
      return { ...record, values, updatedAt: nowIso() };
    }
    if (hasValue && cellValuesEqual(raw, nextCell)) return record;
    recordsChanged = true;
    const values = { ...record.values, [fieldId]: nextCell };
    return { ...record, values, updatedAt: nowIso() };
  });

  const nextField: BitableField = { ...field, type };
  if (type === "select") nextField.options = options ?? [];
  else delete nextField.options;
  const fields = value.fields.slice();
  fields[index] = nextField;
  const next: DataTableCardValue = {
    ...value,
    fields,
    records: recordsChanged ? records : value.records,
  };
  return growsBeyondCaps(value, next) ? value : next;
}

/** 改类型的影响面（确认文案用）：会清空多少格、涉及多少行、→select 会建多少选项。 */
export interface DataTableTypeChangeImpact {
  /** 是否真的会改（同类型 / 非法类型 / 主字段改非 text → false）。 */
  changed: boolean;
  clearedCells: number;
  affectedRecords: number;
  totalRecords: number;
  createdOptions: number;
  /** →select 时因超过 50 个选项上限而被清空的去重文本数。 */
  truncatedValues: number;
}

export function typeChangeImpact(
  value: DataTableCardValue,
  fieldId: string,
  type: BitableFieldType,
): DataTableTypeChangeImpact {
  const empty: DataTableTypeChangeImpact = {
    changed: false,
    clearedCells: 0,
    affectedRecords: 0,
    totalRecords: value.records.length,
    createdOptions: 0,
    truncatedValues: 0,
  };
  const field = value.fields.find((item) => item.id === fieldId);
  if (!field) return empty;
  const next = changeFieldType(value, fieldId, type);
  if (next === value) return empty;

  let clearedCells = 0;
  let affectedRecords = 0;
  for (let recordIndex = 0; recordIndex < value.records.length; recordIndex += 1) {
    const before = value.records[recordIndex].values[fieldId];
    const after = next.records[recordIndex]?.values[fieldId];
    if (!isNonEmptyDataTableCell(before)) continue;
    if (isNonEmptyDataTableCell(after)) continue;
    clearedCells += 1;
    affectedRecords += 1;
  }
  const nextField = next.fields.find((item) => item.id === fieldId);
  const selectInfo = type === "select" ? collectSelectOptionNames(field, value.records) : null;
  return {
    changed: true,
    clearedCells,
    affectedRecords,
    totalRecords: value.records.length,
    createdOptions: nextField?.type === "select" ? nextField.options?.length ?? 0 : 0,
    truncatedValues: selectInfo?.truncated ?? 0,
  };
}

/** 追加一个单选选项（去空白、去重、≤ 50；字段不是 select / 触顶 → 原引用）。 */
export function addSelectOption(
  value: DataTableCardValue,
  fieldId: string,
  name: string,
  color?: string,
): DataTableCardValue {
  const index = value.fields.findIndex((field) => field.id === fieldId);
  if (index < 0) return value;
  const field = value.fields[index];
  if (field.type !== "select") return value;
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean) return value;
  const options = field.options ?? [];
  if (options.length >= DATA_TABLE_MAX_SELECT_OPTIONS) return value;
  if (options.some((option) => option.name.trim() === clean)) return value;
  const cleanColor = typeof color === "string" ? color.trim() : "";
  const option: BitableFieldOption = {
    id: newBitableId("opt"),
    name: clean,
    color: cleanColor || BITABLE_OPTION_PALETTE[options.length % BITABLE_OPTION_PALETTE.length],
  };
  const fields = value.fields.slice();
  fields[index] = { ...field, options: [...options, option] };
  const next: DataTableCardValue = { ...value, fields };
  return growsBeyondCaps(value, next) ? value : next;
}

/** 重命名单选选项（去空白、与其它选项去重；未变化 / 不存在 / 触顶 → 原引用）。 */
export function renameSelectOption(
  value: DataTableCardValue,
  fieldId: string,
  optionId: string,
  name: string,
): DataTableCardValue {
  const index = value.fields.findIndex((field) => field.id === fieldId);
  if (index < 0) return value;
  const field = value.fields[index];
  if (field.type !== "select") return value;
  const options = field.options ?? [];
  const optionIndex = options.findIndex((option) => option.id === optionId);
  if (optionIndex < 0) return value;
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean || clean === options[optionIndex].name) return value;
  if (options.some((option, currentIndex) => currentIndex !== optionIndex && option.name.trim() === clean)) return value;
  const nextOptions = options.slice();
  nextOptions[optionIndex] = { ...options[optionIndex], name: clean };
  const fields = value.fields.slice();
  fields[index] = { ...field, options: nextOptions };
  const next: DataTableCardValue = { ...value, fields };
  return growsBeyondCaps(value, next) ? value : next;
}

/**
 * 删除一个单选选项：同时清掉单元格里等于该 option id **或**旧数据选项名（name）的值。
 * 字段不是 select / 选项不存在 → 原引用。
 */
export function deleteSelectOption(
  value: DataTableCardValue,
  fieldId: string,
  optionId: string,
): DataTableCardValue {
  const index = value.fields.findIndex((field) => field.id === fieldId);
  if (index < 0) return value;
  const field = value.fields[index];
  if (field.type !== "select") return value;
  const options = field.options ?? [];
  const optionIndex = options.findIndex((option) => option.id === optionId);
  if (optionIndex < 0) return value;
  const option = options[optionIndex];

  let recordsChanged = false;
  const records = value.records.map((record) => {
    if (!Object.prototype.hasOwnProperty.call(record.values, fieldId)) return record;
    const raw = record.values[fieldId];
    if (raw !== option.id && raw !== option.name) return record;
    recordsChanged = true;
    const values = { ...record.values };
    delete values[fieldId];
    return { ...record, values, updatedAt: nowIso() };
  });

  const fields = value.fields.slice();
  fields[index] = { ...field, options: options.filter((item) => item.id !== optionId) };
  return {
    ...value,
    fields,
    records: recordsChanged ? records : value.records,
  };
}

// ---------------------------------------------------------------------------
// 视图
// ---------------------------------------------------------------------------

/** 追加一个视图并切到它（新建后立刻可见）；视图数没有硬上限。 */
export function addView(
  value: DataTableCardValue,
  type: BitableViewType,
  name?: string,
): DataTableCardValue {
  const view = createDataTableView(type, name);
  return { ...value, views: [...value.views, view], activeViewId: view.id };
}

/** 删除一个视图；只剩一个或 id 不存在时返回原引用（至少留一个视图）。 */
export function deleteView(value: DataTableCardValue, viewId: string): DataTableCardValue {
  if (value.views.length <= 1) return value;
  const index = value.views.findIndex((view) => view.id === viewId);
  if (index < 0) return value;
  const views = value.views.filter((view) => view.id !== viewId);
  const activeViewId = value.activeViewId === viewId
    ? (views[Math.min(index, views.length - 1)]?.id ?? views[0].id)
    : value.activeViewId;
  return { ...value, views, activeViewId };
}

/** 切换当前视图；id 不存在或已是当前视图时返回原引用。 */
export function setActiveView(value: DataTableCardValue, viewId: string): DataTableCardValue {
  if (value.activeViewId === viewId) return value;
  if (!value.views.some((view) => view.id === viewId)) return value;
  return { ...value, activeViewId: viewId };
}

/** 重命名视图；空名 / 未变化 / 视图不存在返回原引用。 */
export function renameView(value: DataTableCardValue, viewId: string, name: string): DataTableCardValue {
  const index = value.views.findIndex((view) => view.id === viewId);
  if (index < 0) return value;
  const clean = name.trim();
  if (!clean || clean === value.views[index].name) return value;
  const views = value.views.slice();
  views[index] = { ...value.views[index], name: clean };
  return { ...value, views };
}

// ---------------------------------------------------------------------------
// 附件 / 图片
// ---------------------------------------------------------------------------

function isAttachmentField(field: BitableField): boolean {
  return field.type === "attachment" || field.type === "image";
}

/** 宽容读取附件单元格：数组 / 单个对象 / 空值都归一成数组。 */
function attachmentItems(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw === undefined || raw === null) return [];
  return [raw];
}

/** 附件去重键：新形状用 filename，旧形状（file）也认。 */
function attachmentFilename(item: unknown): string {
  if (!isPlainObject(item)) return "";
  const raw = item.filename ?? item.file;
  return typeof raw === "string" ? raw : "";
}

/** 画册封面只接受可直接渲染的 url（没有 url 的历史附件不硬编成文件路径）。 */
function attachmentUrl(item: unknown): string | null {
  if (typeof item === "string") return item || null;
  if (!isPlainObject(item)) return null;
  return typeof item.url === "string" && item.url ? item.url : null;
}

function normalizeAttachmentRef(ref: DataTableAttachmentRef): DataTableAttachmentRef | null {
  if (!isPlainObject(ref)) return null;
  const filename = typeof ref.filename === "string" ? ref.filename.trim() : "";
  const url = typeof ref.url === "string" ? ref.url.trim() : "";
  if (!filename || !url) return null;
  const name = typeof ref.name === "string" && ref.name.trim() ? ref.name : filename;
  const size = typeof ref.size === "number" && Number.isFinite(ref.size) && ref.size >= 0 ? ref.size : 0;
  const normalized: DataTableAttachmentRef = { filename, url, name, size };
  if (typeof ref.mime === "string" && ref.mime.trim()) normalized.mime = ref.mime;
  return normalized;
}

/**
 * 往附件 / 图片字段追加一项；同一 filename 视为同一文件（替换而不是重复）。
 * 字段不存在 / 不是附件类 / 记录不存在 / ref 非法 / 内容未变化 → 原引用。
 */
export function addAttachment(
  value: DataTableCardValue,
  recordId: string,
  fieldId: string,
  ref: DataTableAttachmentRef,
): DataTableCardValue {
  if (!value.fields.some((field) => field.id === fieldId && isAttachmentField(field))) return value;
  const recordIndex = value.records.findIndex((record) => record.id === recordId);
  if (recordIndex < 0) return value;
  const normalized = normalizeAttachmentRef(ref);
  if (!normalized) return value;
  const record = value.records[recordIndex];
  const items = attachmentItems(record.values[fieldId]);
  const existingIndex = items.findIndex((item) => attachmentFilename(item) === normalized.filename);
  if (existingIndex >= 0 && cellValuesEqual(items[existingIndex], normalized)) return value;
  const nextItems = items.slice();
  if (existingIndex >= 0) nextItems[existingIndex] = normalized;
  else nextItems.push(normalized);
  return writeCell(value, recordIndex, fieldId, nextItems);
}

/** 按 filename 移除附件；字段/记录/filename 不存在或未命中返回原引用（最后一项移除后保留空数组）。 */
export function removeAttachment(
  value: DataTableCardValue,
  recordId: string,
  fieldId: string,
  filename: string,
): DataTableCardValue {
  if (!filename) return value;
  if (!value.fields.some((field) => field.id === fieldId && isAttachmentField(field))) return value;
  const recordIndex = value.records.findIndex((record) => record.id === recordId);
  if (recordIndex < 0) return value;
  const record = value.records[recordIndex];
  const items = attachmentItems(record.values[fieldId]);
  const nextItems = items.filter((item) => attachmentFilename(item) !== filename);
  if (nextItems.length === items.length) return value;
  return writeCell(value, recordIndex, fieldId, nextItems);
}

/**
 * 画册封面 url：
 * - 配置了 galleryCoverFieldId → 只认该字段（字段失效 / 类型不对 / 空 → null）；
 * - 未配置 → 按字段顺序取第一个有可用 url 的图片 / 附件字段。
 */
export function galleryCoverOf(
  view: BitableView | undefined,
  record: BitableRecord | undefined,
  fields: readonly BitableField[],
): string | null {
  if (!record) return null;
  const coverOf = (field: BitableField): string | null => {
    const items = attachmentItems(record.values[field.id]);
    return items.length > 0 ? attachmentUrl(items[0]) : null;
  };
  const configuredId = typeof view?.galleryCoverFieldId === "string" ? view.galleryCoverFieldId : "";
  if (configuredId) {
    const field = fields.find((candidate) => candidate.id === configuredId);
    if (!field || !isAttachmentField(field)) return null;
    return coverOf(field);
  }
  for (const field of fields) {
    if (!isAttachmentField(field)) continue;
    const url = coverOf(field);
    if (url) return url;
  }
  return null;
}

/** 看板分组字段 = 视图配置的单选字段；未配置 / 字段不存在 / 不是单选 → null（渲染层回退表格）。 */
export function kanbanGroupFieldOf(
  view: BitableView | undefined,
  fields: readonly BitableField[],
): BitableField | null {
  const fieldId = typeof view?.kanbanGroupFieldId === "string" ? view.kanbanGroupFieldId : "";
  if (!fieldId) return null;
  const field = fields.find((candidate) => candidate.id === fieldId);
  return field && field.type === "select" ? field : null;
}

// ---------------------------------------------------------------------------
// 删除字段时的视图清理（只依赖 bitable 类型；与多维表文档层同口径）
// ---------------------------------------------------------------------------

const VIEW_LIST_KEYS = [
  "hiddenFieldIds",
  "fieldOrder",
  "formFieldIds",
  "highlightDuplicateFieldIds",
  "kanbanFieldIds",
  "galleryFieldIds",
] as const;

const VIEW_MAP_KEYS = ["columnStats", "columnTextColors", "formDescriptions"] as const;

const VIEW_FIELD_ID_KEYS = [
  "kanbanGroupFieldId",
  "galleryCoverFieldId",
  "calendarStartFieldId",
  "calendarEndFieldId",
  "calendarTitleFieldId",
  "calendarColorFieldId",
] as const;

function stripStringId(list: unknown, fieldId: string): string[] | null {
  if (!Array.isArray(list) || !list.includes(fieldId)) return null;
  return list.filter((id): id is string => typeof id === "string" && id !== fieldId);
}

function isFilterGroup(node: BitableFilterNode): node is BitableFilterGroup {
  return isPlainObject(node) && Array.isArray(node.filters);
}

/** 递归清筛选树里指向该字段的规则；变空的分组一并移除。null = 无变化。 */
function stripFilterNodes(nodes: readonly BitableFilterNode[], fieldId: string): BitableFilterNode[] | null {
  let changed = false;
  const out: BitableFilterNode[] = [];
  for (const node of nodes) {
    if (isFilterGroup(node)) {
      const children = stripFilterNodes(node.filters, fieldId);
      if (children === null) {
        out.push(node);
        continue;
      }
      changed = true;
      if (children.length === 0) continue;
      out.push({ ...node, filters: children });
      continue;
    }
    if (isPlainObject(node) && node.fieldId === fieldId) {
      changed = true;
      continue;
    }
    out.push(node);
  }
  return changed ? out : null;
}

function fillRuleUsesField(rule: BitableFillRule, fieldId: string): boolean {
  if (!isPlainObject(rule)) return false;
  if (rule.mode === "column") return rule.fieldId === fieldId;
  return isPlainObject(rule.condition) && rule.condition.fieldId === fieldId;
}

/** 从单个视图里清掉指向 fieldId 的配置；未引用返回原引用。 */
function stripFieldFromView(view: BitableView, fieldId: string): BitableView {
  let changed = false;
  const next: BitableView = { ...view };
  const writable = next as Record<string, unknown>;

  for (const key of VIEW_LIST_KEYS) {
    const stripped = stripStringId(view[key], fieldId);
    if (stripped) {
      writable[key] = stripped;
      changed = true;
    }
  }

  for (const key of VIEW_MAP_KEYS) {
    const map = view[key];
    if (isPlainObject(map) && Object.prototype.hasOwnProperty.call(map, fieldId)) {
      const copy = { ...map };
      delete copy[fieldId];
      if (Object.keys(copy).length > 0) writable[key] = copy;
      else delete writable[key];
      changed = true;
    }
  }

  for (const key of VIEW_FIELD_ID_KEYS) {
    if (view[key] === fieldId) {
      delete writable[key];
      changed = true;
    }
  }

  const sorts = view.sorts;
  if (sorts?.some((rule) => isPlainObject(rule) && rule.fieldId === fieldId)) {
    next.sorts = sorts.filter((rule) => !(isPlainObject(rule) && rule.fieldId === fieldId));
    changed = true;
  }

  const groups = view.groups;
  if (groups?.some((rule) => isPlainObject(rule) && rule.fieldId === fieldId)) {
    next.groups = groups.filter((rule) => !(isPlainObject(rule) && rule.fieldId === fieldId));
    changed = true;
  }

  const fillRules = view.fillRules;
  if (fillRules?.length) {
    const kept = fillRules.filter((rule) => !fillRuleUsesField(rule, fieldId));
    if (kept.length !== fillRules.length) {
      if (kept.length > 0) next.fillRules = kept;
      else delete writable.fillRules;
      changed = true;
    }
  }

  const filters = view.filters;
  if (filters?.length) {
    const stripped = stripFilterNodes(filters, fieldId);
    if (stripped) {
      if (stripped.length > 0) next.filters = stripped;
      else delete writable.filters;
      changed = true;
    }
  }

  return changed ? next : view;
}
