/**
 * 「转为多维表文档」的执行层：创建独立 bitable 文档 → 复制附件字节 → 保存转换后的表 →
 * 把原卡替换成一张指向新文档的「文档引用」卡 → 打开新文档。
 *
 * 事务边界（本模块唯一口径）：
 * - 创建 / 复制 / 保存任一失败：**原卡一个字节不动**，并把刚建的空文档移入回收站（再尽力 purge）；
 * - 替换失败：新文档已包含完整数据，**保留**并明确回报（不静默丢数据、也不再动原卡）；
 * - 替换本身 = 一次内核 `insertCard`（`focusCard` 后选中整卡 ⇒ 内核语义为「替换选区」）⇒ 原文档侧
 *   是一个撤销事务；新文档创建不参与内核撤销（如实写进报告/剩余风险）。
 *
 * 依赖全部可注入：纯路径（plan mapping）在 convertToBitable.ts，这里只做编排，测试用假 deps。
 */
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { native } from "../../../lib/native.js";
import { copyDataTableAssetsToDocument, type DataTableAssetCopyResult } from "../dataTableAssetCopy.js";
import { NOTE_REF_CARD_NAME, noteRefHost } from "../noteRef.js";
import {
  collectDataTableAttachmentPlan,
  dataTableAttachmentKey,
  dataTableBitableTitle,
  dataTableConvertedBody,
  type DataTableAttachmentPlan,
  type DataTableAttachmentSource,
} from "./convertToBitable.js";

export interface DataTableConvertInput {
  value: DataTableCardValue;
  /** 当前宿主文档 id（附件字节默认属于它）。 */
  hostNoteId: string;
  /** 宿主文档标题（标题回落「数据表 - 宿主标题」用）。 */
  hostTitle?: string;
  /** 新文档父级（与宿主同一目录/笔记本）；调用方负责保证位置已知（null 仅在明确要落默认位置时传）。 */
  parentId: string | null;
  editor?: unknown;
  /** 数据表卡的 DOM（`ne-card`；id 就是内核模型节点 id）。 */
  cardElement?: HTMLElement | null;
}

export type DataTableConvertFailureStage = "plan" | "create" | "assets" | "save" | "replace";

export type DataTableConvertResult =
  | {
    ok: true;
    noteId: string;
    title: string;
    attachmentCount: number;
  }
  | {
    ok: false;
    stage: DataTableConvertFailureStage;
    /** 已可直接展示的中文错误（含"原卡未改动"或"新文档已保留"）。 */
    error: string;
    /** replace 阶段失败且新文档已保留时给出 id/title。 */
    noteId?: string;
    title?: string;
    /** replace 阶段失败 = 新文档已保留（不是回滚）。 */
    keptDocument?: boolean;
    /** 附件复制失败的可读原因（stage=assets）。 */
    failures?: string[];
  };

/** 执行依赖（生产 = 真实 IPC/内核；测试 = 假实现）。 */
export interface DataTableConvertDeps {
  createBitable(parentId: string | null, title: string): Promise<{ id: string; title: string }>;
  copyAssets(sourceNoteId: string, targetNoteId: string, refs: DataTableAttachmentSource[]): Promise<DataTableAssetCopyResult>;
  saveNote(noteId: string, title: string, body: string): Promise<unknown>;
  /** 失败回滚：把刚创建的文档移入回收站（再尽力彻底删）。失败不抛给用户。 */
  discardDocument(noteId: string): Promise<void>;
  /** 把数据表卡替换成文档引用卡；返回是否成功。 */
  replaceCard(editor: unknown, cardElement: HTMLElement | null | undefined, noteId: string, title: string): boolean;
  openNote(noteId: string): void;
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "未知错误";
}

async function discardSafely(deps: DataTableConvertDeps, noteId: string): Promise<void> {
  try { await deps.discardDocument(noteId); } catch { /* 回滚是 best-effort，绝不覆盖原始错误 */ }
}

/**
 * 复制全部可迁移附件。返回 key → 目标文件；失败项聚合为可读字符串。
 * 按源文档分组，一个源只调一次 IPC（与跨文档粘贴同一通道）。
 */
async function copyAttachments(
  deps: DataTableConvertDeps,
  items: readonly DataTableAttachmentSource[],
  targetNoteId: string,
): Promise<{ files: Map<string, { file: string; size: number }>; failures: string[] }> {
  const files = new Map<string, { file: string; size: number }>();
  const failures: string[] = [];
  const groups = new Map<string, DataTableAttachmentSource[]>();
  for (const item of items) {
    const group = groups.get(item.sourceNoteId);
    if (group) group.push(item);
    else groups.set(item.sourceNoteId, [item]);
  }

  for (const [sourceNoteId, group] of groups) {
    const refs = group.map((item) => ({ filename: item.filename, url: item.url, name: item.name, size: item.size }));
    let result: DataTableAssetCopyResult;
    try {
      result = await deps.copyAssets(sourceNoteId, targetNoteId, group);
    } catch (error) {
      const reason = messageOf(error) || "附件复制失败";
      for (const item of group) failures.push(item.name + "：" + reason);
      continue;
    }

    const failedNames = new Set(result.failures.map((failure) => failure.filename).filter(Boolean));
    const nameByFilename = new Map(group.map((item) => [item.filename, item.name] as const));
    for (const failure of result.failures) {
      const displayName = failure.name || nameByFilename.get(failure.filename) || failure.filename || "附件";
      failures.push(displayName + "：" + (failure.reason || "复制失败"));
    }
    // 返回 refs 顺序 = 入参（去重后、剔除失败项）的同序数组（见 dataTableAssetCopy 文件头）。
    const passed = refs.filter((ref) => !failedNames.has(ref.filename));
    passed.forEach((ref, index) => {
      const copied = result.refs[index];
      if (!copied || !copied.filename) {
        failures.push((ref.name || ref.filename) + "：主进程未返回该附件的复制结果");
        return;
      }
      files.set(dataTableAttachmentKey(sourceNoteId, ref.filename), { file: copied.filename, size: copied.size });
    });
  }

  return { files, failures };
}

/** 预检：不可迁移附件在创建文档之前就拒绝（原卡不动）。 */
export function dataTableConvertPlanFailure(plan: DataTableAttachmentPlan): string {
  const names = [...new Set(plan.unsupported.map((item) => item.name))].slice(0, 3).join("、");
  const more = plan.unsupported.length > 3 ? " 等 " + plan.unsupported.length + " 个" : "";
  return "有 " + plan.unsupported.length + " 个附件不是本地资产，无法随转换迁移，已取消转换；原卡与附件引用保持原样"
    + (names ? "（" + names + more + "）" : "");
}

/**
 * 执行一次转换。调用方负责 UI 状态（busy/error/dialog），这里只做编排和回滚。
 */
export async function executeDataTableConversion(
  input: DataTableConvertInput,
  deps: DataTableConvertDeps,
): Promise<DataTableConvertResult> {
  const plan = collectDataTableAttachmentPlan(input.value);
  if (plan.unsupported.length > 0) {
    return { ok: false, stage: "plan", error: dataTableConvertPlanFailure(plan) };
  }

  const title = dataTableBitableTitle(input.value, input.hostTitle);
  let created: { id: string; title: string };
  try {
    created = await deps.createBitable(input.parentId, title);
  } catch (error) {
    return { ok: false, stage: "create", error: "创建多维表文档失败：" + messageOf(error) + "；原卡未改动" };
  }
  if (!created?.id) {
    return { ok: false, stage: "create", error: "创建多维表文档失败：主进程未返回文档 id；原卡未改动" };
  }
  const noteId = created.id;
  const finalTitle = created.title || title;

  const copied = await copyAttachments(deps, plan.items, noteId);
  if (copied.failures.length > 0 || copied.files.size < plan.items.length) {
    await discardSafely(deps, noteId);
    const missing = plan.items.length - copied.files.size;
    const detail = copied.failures.length > 0
      ? "：" + copied.failures.slice(0, 4).join("；") + (copied.failures.length > 4 ? "；…" : "")
      : missing > 0
        ? "：部分附件没有返回复制结果"
        : "";
    return {
      ok: false,
      stage: "assets",
      error: "有附件复制失败，已取消转换；原卡未改动" + detail,
      failures: copied.failures,
    };
  }

  let body: string;
  try {
    body = dataTableConvertedBody(input.value, copied.files);
  } catch (error) {
    await discardSafely(deps, noteId);
    return { ok: false, stage: "save", error: "生成多维表正文失败：" + messageOf(error) + "；原卡未改动" };
  }

  try {
    await deps.saveNote(noteId, finalTitle, body);
  } catch (error) {
    await discardSafely(deps, noteId);
    return { ok: false, stage: "save", error: "写入多维表文档失败：" + messageOf(error) + "；原卡未改动" };
  }

  let replaced = false;
  try {
    replaced = deps.replaceCard(input.editor, input.cardElement, noteId, finalTitle);
  } catch {
    replaced = false;
  }
  if (!replaced) {
    return {
      ok: false,
      stage: "replace",
      error: "多维表文档已创建并写入数据（《" + finalTitle + "》），但原卡未能替换；原卡保留，可从文档树打开新文档",
      noteId,
      title: finalTitle,
      keptDocument: true,
    };
  }

  try { deps.openNote(noteId); } catch { /* 打开失败不影响已完成的转换 */ }
  return { ok: true, noteId, title: finalTitle, attachmentCount: plan.items.length };
}

/**
 * 生产依赖：创建走现有 `createBitableIn`（同目录/笔记本；IPC 会广播 library-changed 刷新目录树），
 * 复制走 `copy_note_assets`（桌面专属），保存走 `saveNote`，替换走内核 `insertCard`。
 */
export function createDataTableConvertDeps(): DataTableConvertDeps {
  return {
    async createBitable(parentId, title) {
      const note = await native.createBitableIn(parentId, title);
      return { id: note.id, title: note.title };
    },
    copyAssets(sourceNoteId, targetNoteId, refs) {
      return copyDataTableAssetsToDocument(
        sourceNoteId,
        targetNoteId,
        refs.map((item) => ({ filename: item.filename, url: item.url, name: item.name, size: item.size })),
      );
    },
    saveNote(noteId, title, body) {
      return native.saveNote(noteId, title, body);
    },
    async discardDocument(noteId) {
      await native.deleteTreeNode(noteId);
      try { await native.purgeTrash(noteId); } catch { /* 已在回收站即可；不因清理失败覆盖原始错误 */ }
    },
    replaceCard(editor, cardElement, noteId, title) {
      const cardId = cardElement?.id;
      const ed = editor as { execCommand?: (name: string, ...args: unknown[]) => unknown } | undefined;
      if (!cardId || typeof ed?.execCommand !== "function") return false;
      try {
        // focusCard = 内核自己的「把选区落到这张卡上」；随后 insertCard 走官方「非折叠选区 = 替换」语义。
        ed.execCommand("focusCard", cardId);
        const result = ed.execCommand("insertCard", "customBlock", {
          $name: NOTE_REF_CARD_NAME,
          $htmlStr: "",
          noteId,
          title,
        }, true);
        if (typeof result === "string" && result) return true;
        // 返回值口径随内核版本变化：旧卡已脱离 DOM 同样说明替换已发生。
        return !cardElement?.isConnected;
      } catch {
        return false;
      }
    },
    openNote(noteId) {
      noteRefHost()?.openNote(noteId);
    },
  };
}
