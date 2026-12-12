/**
 * 跨文档粘贴补全 · **纯数据层**（261209 P2a）。
 *
 * 卡值里的附件引用只存 `{ filename, url, name, size, mime }`，url 形如
 * `http://127.0.0.1:<port>/<noteId>/<file>`。把卡复制到另一篇文档时，filename 仍属于
 * **源文档**的 note-assets；本模块只负责「找出来」与「按结果改卡值」两件纯事，IPC 调用留在
 * 组件层（`dataTableAssetCopy.copyDataTableAssetsToDocument`）。
 *
 * 判据（唯一）：`parseLocalAssetUrl(ref.url)` 解析出的 `noteId` ≠ 宿主 noteId，且属于
 * `note` 空间（小记 `quick-notes` 前缀不归这里管）。解析不出来的（data:/外链）原样保留——
 * 它们不指向本文档资产，也不该被「复制到本文档」。
 *
 * 去重口径：同一次检测内按 `(sourceNoteId, filename)` 去重、保持首次出现顺序；返回的
 * `CrossDocumentAssetRef` 可直接交给 `copyDataTableAssetsToDocument`（它再按 filename 去重，
 * 返回顺序 = 入参顺序且剔除失败项）。
 *
 * 回写：不可变替换，**保持单元格内原有顺序**；成功项就地换 filename/url（name/size/mime 沿用
 * 原引用），失败项整条丢弃。没有命中时返回**原引用**（调用方据此判 no-op）。
 *
 * 边界（不做什么）：不读写磁盘、不调 IPC、不做 UI 提示。
 */
import { parseLocalAssetUrl } from "../../../core/assetUrl.js";
import type { BitableField } from "../../../core/bitable/types.js";
import type { DataTableAttachmentRef, DataTableCardValue } from "../../../core/dataTableCard/value.js";

/** 一处跨文档引用：key = sourceNoteId + filename（同一次检测内去重）。 */
export interface CrossDocumentAssetRef {
  /** `crossDocumentAssetKey(sourceNoteId, filename)`，成功/失败缓存都用它。 */
  key: string;
  /** 引用里的 noteId（= 附件字节当前所在的源文档）。 */
  sourceNoteId: string;
  /** **规范化后**的引用：filename 可能由 url 末段补齐（旧数据没有 filename 字段时）。 */
  ref: DataTableAttachmentRef;
}

/** 缓存键：源文档 + 源磁盘名（同一份字节的稳定身份，不随目标文档变化）。 */
export function crossDocumentAssetKey(sourceNoteId: string, filename: string): string {
  return sourceNoteId + "\u0000" + filename;
}

function isAttachmentField(field: BitableField): boolean {
  return field.type === "attachment" || field.type === "image";
}

/**
 * 宽容读取单个附件单元格项（数组 / 单个对象 / 旧 `file` 字段 / 纯 url 字符串都认）。
 * 跨文档粘贴与「转为多维表文档」共用这一份归一，避免两处对旧数据的解释分叉。
 */
export function normalizeDataTableAttachmentRef(item: unknown): DataTableAttachmentRef | null {
  if (typeof item === "string") {
    const url = item.trim();
    if (!url) return null;
    const filename = url.split("?")[0].split("/").pop() || url;
    return { filename, url, name: filename, size: 0 };
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const record = item as Record<string, unknown>;
  const filename = typeof record.filename === "string"
    ? record.filename
    : typeof record.file === "string" ? record.file : "";
  const url = typeof record.url === "string" ? record.url : "";
  if (!filename && !url) return null;
  // 旧数据可能没有 filename：从 url 末段补（不要拿整条 url 当磁盘名）。
  const diskName = filename || parseLocalAssetUrl(url)?.filename || url;
  const name = typeof record.name === "string" && record.name.trim() ? record.name : diskName || "附件";
  const size = typeof record.size === "number" && Number.isFinite(record.size) && record.size >= 0 ? record.size : 0;
  const ref: DataTableAttachmentRef = { filename: diskName, url, name, size };
  if (typeof record.mime === "string" && record.mime) ref.mime = record.mime;
  return ref;
}

function itemsOfCell(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw === undefined || raw === null) return [];
  return [raw];
}

/**
 * 收集卡值里「指向别的文档」的附件引用（按 sourceNoteId + filename 去重，保持首次出现顺序）。
 * 解析不出本地资产地址的（外链 / data:）与已指向宿主文档的引用都不返回。
 */
export function collectCrossDocumentAssetRefs(
  value: DataTableCardValue,
  hostNoteId: string | undefined,
): CrossDocumentAssetRef[] {
  const host = typeof hostNoteId === "string" ? hostNoteId.trim() : "";
  if (!host) return [];
  const out: CrossDocumentAssetRef[] = [];
  const seen = new Set<string>();
  for (const field of value.fields) {
    if (!isAttachmentField(field)) continue;
    for (const record of value.records) {
      for (const item of itemsOfCell(record.values[field.id])) {
        const ref = normalizeDataTableAttachmentRef(item);
        if (!ref) continue;
        const local = parseLocalAssetUrl(ref.url);
        if (!local || local.space !== "note") continue;
        if (!local.noteId || local.noteId === host) continue;
        const filename = ref.filename || local.filename;
        if (!filename) continue;
        const key = crossDocumentAssetKey(local.noteId, filename);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ key, sourceNoteId: local.noteId, ref: { ...ref, filename } });
      }
    }
  }
  return out;
}

/**
 * 把一批「旧引用 → 新引用」的改写与「丢弃」不可变地应用到卡值。
 * - 成功项：就地换 filename/url，**单元格内顺序不变**；
 * - 失败项：从单元格里移除；
 * - 没有命中 / 未变化：返回原引用。
 */
export function applyAttachmentCopyOutcome(
  value: DataTableCardValue,
  rewrites: ReadonlyMap<string, DataTableAttachmentRef>,
  drops: ReadonlySet<string>,
): DataTableCardValue {
  if (rewrites.size === 0 && drops.size === 0) return value;
  const attachmentFields = value.fields.filter(isAttachmentField);
  if (attachmentFields.length === 0) return value;
  let changed = false;
  const records = value.records.map((record) => {
    let values: Record<string, unknown> | null = null;
    for (const field of attachmentFields) {
      const next = rewriteCell(record.values[field.id], rewrites, drops);
      if (!next) continue;
      if (!values) values = { ...record.values };
      values[field.id] = next;
      changed = true;
    }
    return values ? { ...record, values } : record;
  });
  return changed ? { ...value, records } : value;
}

/** 处理一个附件单元格；无变化返回 null（调用方据此避免无谓的新对象）。 */
function rewriteCell(
  raw: unknown,
  rewrites: ReadonlyMap<string, DataTableAttachmentRef>,
  drops: ReadonlySet<string>,
): unknown[] | null {
  const items = itemsOfCell(raw);
  if (items.length === 0) return null;
  let changed = false;
  const next: unknown[] = [];
  for (const item of items) {
    const ref = normalizeDataTableAttachmentRef(item);
    if (!ref) {
      next.push(item);
      continue;
    }
    const local = parseLocalAssetUrl(ref.url);
    if (!local || local.space !== "note" || !local.noteId) {
      next.push(item);
      continue;
    }
    const filename = ref.filename || local.filename;
    const key = crossDocumentAssetKey(local.noteId, filename);
    if (drops.has(key)) {
      changed = true;
      continue;
    }
    const rewritten = rewrites.get(key);
    if (rewritten) {
      next.push({ ...ref, filename: rewritten.filename, url: rewritten.url });
      changed = true;
      continue;
    }
    next.push(item);
  }
  return changed ? next : null;
}
