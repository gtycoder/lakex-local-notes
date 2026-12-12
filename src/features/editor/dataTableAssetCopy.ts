/**
 * 内联数据表卡 · 跨文档粘贴的**引用重写**（P2 基础，261209）。
 *
 * 卡片值只存引用 `{ filename, url, name, size, mime }`；把一张卡粘到**另一篇文档**时，引用里
 * 的文件名属于源文档，必须在目标文档的 note-assets 下有一份字节并换成新磁盘名。字节复制走
 * 主进程通道 `copy_note_assets`（electron/dataTableAssetCopy.ts）：渲染层 fetch 会经
 * `?base64=1` 转码，webp/avif 不再原样，所以绝不能在渲染层自己搬运。
 *
 * 本模块只做两件事：① 去重后调一次 IPC；② 把主进程返回的新 filename/url 写回引用。
 * **name / size / mime 保留原引用**（它们是用户可见的展示元数据，复制不改变语义）。
 *
 * 失败策略：**聚合不抛** —— 单文件失败只进 `failures`（失败项不写引用），绝不阻断同批其它文件；
 * 只有调用参数本身非法（源/目标文档 id 为空）才同步抛 `Error`（调用方编程错误）。
 *
 * 去重口径：同一次调用里相同的 `filename`（源磁盘名）只请求/返回一次，保持首次出现顺序。
 * 返回的 refs 顺序 = 入参首次出现顺序且已剔除失败项；调用方对「入参去重后过滤失败项」的同序数组
 * 按下标对齐即可建立「旧磁盘名 → 新引用」映射（不需要额外字段，返回形状仍是卡值的引用类型）。
 *
 * 边界（不做什么）：不改卡值/正文、不碰 UI、不处理移动端（该 IPC 通道是桌面专属）。
 */
import type { DataTableAttachmentRef } from "../../core/dataTableCard/value";
import { native, type CopyNoteAssetsResult } from "../../lib/native";

/** 单个失败项：sourceFilename 是源磁盘名，name 让 UI 能显示用户认识的名字。 */
export interface DataTableAssetCopyFailure {
  /** 源文档里的磁盘名（与入参引用的 filename 一致）。 */
  filename: string;
  /** 展示名（取原引用 name；缺失时回落磁盘名）。 */
  name: string;
  /** 可直接展示的中文原因。 */
  reason: string;
}

/** 一批复制的聚合结果：refs 与 failures 互斥完备（每个唯一源文件名恰好进其中一个）。 */
export interface DataTableAssetCopyResult {
  /**
   * 重写后的引用（filename/url 指向目标文档；name/size/mime 保留原值）。
   * **顺序 = 入参里首次出现的顺序，且已剔除失败项** ⇒ 调用方用「入参去重后过滤掉失败项」的
   * 同序数组按下标对齐即可建「旧磁盘名 → 新引用」映射（见文件头去重口径）。
   */
  refs: DataTableAttachmentRef[];
  failures: DataTableAssetCopyFailure[];
}

/**
 * 把一批卡值引用对应的资产复制到目标文档，返回重写后的引用。
 *
 * @param sourceNoteId 卡当前所属文档 id（引用里的文件名属于它）
 * @param targetNoteId 粘贴目标的文档 id（字节会复制到 `note-assets/{targetNoteId}/`）
 * @param refs 卡值里的附件引用（同一次调用内按 `filename` 去重）
 * @throws 仅当文档 id 为空/非字符串时抛错（调用方编程错误，不是单文件失败）
 */
export async function copyDataTableAssetsToDocument(
  sourceNoteId: string,
  targetNoteId: string,
  refs: readonly DataTableAttachmentRef[],
): Promise<DataTableAssetCopyResult> {
  if (typeof sourceNoteId !== "string" || sourceNoteId.trim() === "") {
    throw new Error("跨文档复制资产缺少源文档 id（sourceNoteId）");
  }
  if (typeof targetNoteId !== "string" || targetNoteId.trim() === "") {
    throw new Error("跨文档复制资产缺少目标文档 id（targetNoteId）");
  }

  const unique: DataTableAttachmentRef[] = [];
  const seen = new Set<string>();
  const failures: DataTableAssetCopyFailure[] = [];
  for (const ref of refs) {
    const filename = typeof ref?.filename === "string" ? ref.filename : "";
    if (!filename) {
      failures.push({
        filename: "",
        name: typeof ref?.name === "string" && ref.name ? ref.name : "附件",
        reason: "引用缺少磁盘文件名，无法复制",
      });
      continue;
    }
    if (seen.has(filename)) continue;
    seen.add(filename);
    unique.push(ref);
  }
  if (unique.length === 0) return { refs: [], failures };

  let response: CopyNoteAssetsResult;
  try {
    response = await native.copyNoteAssets({
      sourceNoteId,
      targetNoteId,
      filenames: unique.map((ref) => ref.filename),
    });
  } catch (error) {
    // IPC 整条失败（通道缺失/主进程拒绝）：把本次请求的每一项都标成失败，不抛给 UI。
    const reason = messageOf(error) || "主进程资产复制失败";
    return { refs: [], failures: [...failures, ...unique.map((ref) => failureOf(ref, reason))] };
  }

  const bySource = new Map(unique.map((ref) => [ref.filename, ref] as const));
  const copied = new Map<string, CopyNoteAssetsResult["refs"][number]>();
  for (const item of response?.refs ?? []) {
    if (!item || typeof item.sourceFilename !== "string") continue;
    if (typeof item.filename !== "string" || !item.filename || typeof item.url !== "string" || !item.url) {
      failures.push(failureOf(bySource.get(item.sourceFilename), "主进程返回的资产引用无效"));
      continue;
    }
    copied.set(item.sourceFilename, item);
  }

  const failed = new Set(failures.map((item) => item.filename).filter(Boolean));
  for (const item of response?.failures ?? []) {
    if (!item || typeof item.filename !== "string") continue;
    const source = bySource.get(item.filename);
    if (!source || failed.has(item.filename)) continue;
    failed.add(item.filename);
    failures.push(failureOf(source, typeof item.reason === "string" && item.reason ? item.reason : "资产复制失败"));
  }

  const rewritten: DataTableAttachmentRef[] = [];
  for (const source of unique) {
    if (failed.has(source.filename)) continue;
    const item = copied.get(source.filename);
    if (!item) {
      // 防御：既没成功也没报失败（旧主进程/异常返回）⇒ 不能静默写回原引用（会指向源文档）。
      failed.add(source.filename);
      failures.push(failureOf(source, "主进程未返回该资产的复制结果"));
      continue;
    }
    rewritten.push({ ...source, filename: item.filename, url: item.url });
  }

  return { refs: rewritten, failures };
}

function failureOf(ref: Pick<DataTableAttachmentRef, "filename" | "name"> | undefined, reason: string): DataTableAssetCopyFailure {
  const filename = typeof ref?.filename === "string" ? ref.filename : "";
  const name = typeof ref?.name === "string" && ref.name ? ref.name : filename || "附件";
  return { filename, name, reason };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}
