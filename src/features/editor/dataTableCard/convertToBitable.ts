/**
 * 内联数据表卡 → 多维表文档：**纯映射层**（无 React / 无 IPC / 无 DOM）。
 *
 * 卡值与多维表文档共用 `core/bitable/types`：字段 / 记录 / 视图原样映射，只有两处必须适配：
 * - 表名 = 卡名（空名回落「数据表」）；
 * - 附件单元格：卡值存的是**正文资产引用** `{ filename, url, name, size }`，而多维表只认
 *   `BitableAttachment { file, name, size }`（file = 目标文档 note-assets 下的磁盘名）。字节复制
 *   由执行层走 `copy_note_assets`，这里只负责「找出要复制哪些」与「按复制结果改写 file」。
 *
 * 附件口径（单一来源）：
 * - 只有 `parseLocalAssetUrl(url)` 解析出的 **note 空间本地资产**可自动迁移；字节仍指向宿主
 *   note-assets（或卡被粘贴后已复制到的当前宿主），执行前必须复制进新文档；
 * - 外链 / data: / 解析不出的引用 = **不可迁移**。本模块把它们如实列进 `unsupported`，**绝不静默丢弃**；
 *   执行层在创建文档之前就会拒绝，原卡与引用保持原样。
 *
 * 所有函数都是纯函数：不改入参，不对输入做格式化以外的写操作。
 */
import type { BitableAttachment, BitableField, BitableTable } from "../../../core/bitable/types.js";
import { bitablesToBody } from "../../../core/bitableDoc.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { parseLocalAssetUrl } from "../../../core/assetUrl.js";
import { normalizeDataTableAttachmentRef } from "./assetCopyPlan.js";

/** 附件在「源文档 + 源磁盘名」上的稳定身份（复制与改写共用）。 */
export function dataTableAttachmentKey(sourceNoteId: string, filename: string): string {
  return sourceNoteId + "\u0000" + filename;
}

/** 可自动迁移的一个附件（同一文件只出现一次，保持卡内首次出现顺序）。 */
export interface DataTableAttachmentSource {
  /** `dataTableAttachmentKey(sourceNoteId, filename)`。 */
  key: string;
  /** 附件字节当前所属文档（宿主文档，或跨文档粘贴后仍指向的源文档）。 */
  sourceNoteId: string;
  /** 源文档 note-assets 下的磁盘名（复制通道只认它）。 */
  filename: string;
  /** 原始 URL（复制通道不需要，但失败提示/去重诊断要能定位）。 */
  url: string;
  /** 展示名（用户上传时的原始文件名）。 */
  name: string;
  /** 展示用字节数；复制成功后以目标文件实际大小为准。 */
  size: number;
}

/** 无法自动迁移的附件引用：保留原样说明，绝不静默丢。 */
export interface DataTableAttachmentUnsupported {
  name: string;
  url: string;
  /** 已可直接展示的中文原因。 */
  reason: string;
}

export interface DataTableAttachmentPlan {
  /** 可复制项（按 sourceNoteId + filename 去重）。 */
  items: DataTableAttachmentSource[];
  /** 不可复制项（外链 / data: / 缺磁盘名）。 */
  unsupported: DataTableAttachmentUnsupported[];
}

/** 附件单元格只可能出现在这两类字段上。 */
function isAttachmentField(field: BitableField): boolean {
  return field.type === "attachment" || field.type === "image";
}

function itemsOfCell(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw === undefined || raw === null) return [];
  return [raw];
}

function displayNameOf(ref: { name?: string; filename?: string }, fallback: string): string {
  const name = typeof ref.name === "string" ? ref.name.trim() : "";
  if (name) return name;
  const filename = typeof ref.filename === "string" ? ref.filename.trim() : "";
  return filename || fallback;
}

/**
 * 收集卡值里的全部附件：可复制的本地 note 资产 + 不可复制项（按文件去重）。
 * 空单元格 / 坏数据里的空项不算附件，也不产生 unsupported（不是用户可见的引用）。
 */
export function collectDataTableAttachmentPlan(value: DataTableCardValue): DataTableAttachmentPlan {
  const items: DataTableAttachmentSource[] = [];
  const unsupported: DataTableAttachmentUnsupported[] = [];
  const seen = new Set<string>();
  const seenUnsupported = new Set<string>();

  for (const field of value.fields) {
    if (!isAttachmentField(field)) continue;
    for (const record of value.records) {
      for (const item of itemsOfCell(record.values[field.id])) {
        const ref = normalizeDataTableAttachmentRef(item);
        if (!ref) continue;
        const local = parseLocalAssetUrl(ref.url);
        if (!local || local.space !== "note" || !local.noteId || !local.filename) {
          // 外链 / data: / 解析不出的地址：多维表附件格没有存 URL 的位置，只能如实报告。
          const key = (ref.url || ref.filename) + "\u0000" + displayNameOf(ref, "附件");
          if (!seenUnsupported.has(key)) {
            seenUnsupported.add(key);
            unsupported.push({
              name: displayNameOf(ref, "附件"),
              url: ref.url,
              reason: ref.url
                ? "不是本地资产地址（外链 / data: / 旧数据），无法复制进多维表"
                : "引用里没有可定位的资产地址",
            });
          }
          continue;
        }
        const key = dataTableAttachmentKey(local.noteId, local.filename);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          key,
          sourceNoteId: local.noteId,
          filename: local.filename,
          url: ref.url,
          name: displayNameOf(ref, local.filename),
          size: typeof ref.size === "number" && Number.isFinite(ref.size) && ref.size >= 0 ? ref.size : 0,
        });
      }
    }
  }
  return { items, unsupported };
}

/** 复制成功后写回的一份文件身份（file = 目标文档磁盘名）。 */
export interface DataTableAttachmentFile {
  file: string;
  size?: number;
}

/** key = `dataTableAttachmentKey(sourceNoteId, filename)`。 */
export type DataTableAttachmentFileMap = ReadonlyMap<string, DataTableAttachmentFile>;

export interface DataTableValueToBitableOptions {
  /** 表名覆盖（默认 = 卡名）。 */
  tableName?: string;
  /** 复制结果：key → 目标文档磁盘名/实际大小；缺省 = 仍用源磁盘名（仅用于纯测试/预演）。 */
  attachmentFiles?: DataTableAttachmentFileMap;
}

/**
 * 卡值 → 多维表文档的单表结构。
 *
 * - fields / records / views 原样映射（字段顺序、记录值、视图配置、activeViewId 全保留）；
 * - 附件字段改成 `BitableAttachment[]`；`file` 优先取 `attachmentFiles` 的目标磁盘名；
 * - 没有 `attachmentFiles` 时保留源磁盘名（供纯映射测试；执行层必须传完整复制结果）。
 */
export function dataTableValueToBitable(
  value: DataTableCardValue,
  options: DataTableValueToBitableOptions = {},
): BitableTable {
  const attachmentFiles = options.attachmentFiles;
  const fields = value.fields.map((field) => ({ ...field }));
  const records = value.records.map((record) => {
    const values: Record<string, unknown> = {};
    for (const [fieldId, cell] of Object.entries(record.values)) {
      const field = fields.find((candidate) => candidate.id === fieldId);
      if (!field || !isAttachmentField(field)) {
        values[fieldId] = cell;
        continue;
      }
      values[fieldId] = mapAttachmentCell(cell, attachmentFiles);
    }
    return { ...record, values };
  });
  const views = value.views.map((view) => ({ ...view }));
  const activeViewId = views.some((view) => view.id === value.activeViewId)
    ? value.activeViewId
    : views[0]?.id ?? "";
  return {
    id: value.tableId,
    name: dataTableTableName(value.name, options.tableName),
    fields,
    records,
    views,
    activeViewId,
  };
}

/** 表名：卡名优先（去空白），空名回落「数据表」。 */
export function dataTableTableName(cardName: string, override?: string): string {
  const explicit = typeof override === "string" ? override.trim() : "";
  if (explicit) return explicit;
  const name = typeof cardName === "string" ? cardName.trim() : "";
  return name || "数据表";
}

/**
 * 附件单元格 → `BitableAttachment[]`。
 * 本地 note 引用换成目标磁盘名；不可迁移的引用在这里**不会出现**（执行前已拒绝）；
 * 解析不出的坏项直接跳过（它本来也没有可渲染的文件）。
 */
function mapAttachmentCell(raw: unknown, attachmentFiles?: DataTableAttachmentFileMap): BitableAttachment[] {
  const out: BitableAttachment[] = [];
  for (const item of itemsOfCell(raw)) {
    const ref = normalizeDataTableAttachmentRef(item);
    if (!ref) continue;
    const local = parseLocalAssetUrl(ref.url);
    if (!local || local.space !== "note" || !local.noteId || !local.filename) {
      // 兜底防线：执行层已用 plan 拒绝；这里再抛一次，避免未来绕过 plan 的调用静默丢引用。
      throw new Error("附件 " + displayNameOf(ref, "附件") + " 不是本地资产，无法写入多维表");
    }
    const copied = attachmentFiles?.get(dataTableAttachmentKey(local.noteId, local.filename));
    const file = copied?.file || local.filename;
    const size = typeof copied?.size === "number" && Number.isFinite(copied.size) && copied.size >= 0
      ? copied.size
      : typeof ref.size === "number" && Number.isFinite(ref.size) && ref.size >= 0 ? ref.size : 0;
    out.push({ file, name: displayNameOf(ref, local.filename), size });
  }
  return out;
}

/** 转换后的文档正文（单表；可直接交给 `saveNote`）。 */
export function dataTableConvertedBody(value: DataTableCardValue, attachmentFiles?: DataTableAttachmentFileMap): string {
  const table = dataTableValueToBitable(value, { attachmentFiles });
  if (!table.id) table.id = "tbl";
  return bitablesToBody([table], table.id);
}

/** 新文档标题：卡名有辨识度就用卡名，否则「数据表 - 宿主文档标题」，再否则「数据表」。 */
export function dataTableBitableTitle(value: Pick<DataTableCardValue, "name">, hostTitle?: string): string {
  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (name && name !== "数据表") return clampTitle(name);
  const host = typeof hostTitle === "string" ? hostTitle.trim() : "";
  if (host) return clampTitle("数据表 - " + host);
  return "数据表";
}

/** 标题上限与 IPC 的 500 字留出余量（不把超长卡名直接交给创建通道）。 */
const TITLE_MAX = 200;

function clampTitle(title: string): string {
  return title.length > TITLE_MAX ? title.slice(0, TITLE_MAX) : title;
}

/** 转换前展示信息（对话框与测试共用；不产生任何 IPC）。 */
export interface DataTableConversionInfo {
  rows: number;
  fields: number;
  views: number;
  attachmentCount: number;
  unsupportedCount: number;
  title: string;
}

export function dataTableConversionInfo(
  value: DataTableCardValue,
  hostTitle?: string,
  plan: DataTableAttachmentPlan = collectDataTableAttachmentPlan(value),
): DataTableConversionInfo {
  return {
    rows: value.records.length,
    fields: value.fields.length,
    views: value.views.length,
    attachmentCount: plan.items.length,
    unsupportedCount: plan.unsupported.length,
    title: dataTableBitableTitle(value, hostTitle),
  };
}
