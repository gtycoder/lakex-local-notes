/**
 * 记录面板的「图片/附件」字段（桌面）—— **直接复用多维表**的 {@link AttachmentCell}。
 *
 * 为什么不自己写一套：图 1 里只有一个「+ 添加」，而多维表的图片字段已经把这些做齐了
 * （261210 用户点单「直接复用多维表里的图片字段的独特逻辑」）：
 * 选文件 / 拖入 / 粘贴 → 同一条上传路径；空态提示；chip 悬停全名；点图预览（Lightbox 范围 = 本单元格）；
 * 「⤢」展开面板（卡片网格、拖拽排序、改名、下载、删除）；图片字段拒收非图片。
 *
 * 卡值形状差异只在本文件里抹平：卡的引用是 `{filename,url,name,size,mime}`，多维表是 `{file,name,size}`。
 * - 进入组件：filename → file（url/mime 不进多维表模型，预览 URL 走 `urlOf` 自己拼）；
 * - 写回卡值：按 filename 找回原引用（**保留 url/mime**），只应用顺序 / 名称 / 删除。
 *
 * 这里必须是**独立懒加载模块**：它带进 bitableCells（关系选择器 / 日历 / 色板等），
 * 静态进 dataTableCard 会把它们塞进内核 chunk（见 ViewBar 的 FilterPanel 注释）。
 */
import type { BitableAttachment } from "../../../core/bitable/types.js";
import { AttachmentCell } from "../../bitable/bitableCells";
import "../../bitable/bitableEditor.css";
import { attachmentDisplayUrl, openAttachmentRef } from "./cells.js";
import { attachmentRefsOf, type DataTableAttachmentRef } from "./model.js";

export interface RecordAttachmentFieldProps {
  /** 卡值里的原始单元格值（宽容解析成引用数组）。 */
  value: unknown;
  noteId?: string;
  /** 上传：走父层 addFiles（宿主资产目录 + 单文件限额 + 300ms 防抖/一次撤销事务）。 */
  onAddFiles: (files: File[]) => void;
  /** 写回引用（删除 / 排序 / 改名）；父层一次 applyDraft。 */
  onChangeRefs: (refs: DataTableAttachmentRef[]) => void;
}

export default function RecordAttachmentField({ value, noteId, onAddFiles, onChangeRefs }: RecordAttachmentFieldProps) {
  const refs = attachmentRefsOf(value);
  const byFile = new Map(refs.map((ref) => [ref.filename, ref]));
  const attachments: BitableAttachment[] = refs.map((ref) => ({ file: ref.filename, name: ref.name, size: ref.size }));
  const urlOf = (file: string) => {
    const ref = byFile.get(file);
    return ref ? attachmentDisplayUrl(ref, noteId) : "";
  };
  const refsOfFiles = (files: readonly string[]): DataTableAttachmentRef[] => {
    const ordered = files.map((file) => byFile.get(file)).filter((ref): ref is DataTableAttachmentRef => Boolean(ref));
    // 未出现在顺序里的引用按原序补回 —— 绝不因一次拖拽丢附件（与 bitable 同口径）。
    const seen = new Set(ordered.map((ref) => ref.filename));
    return [...ordered, ...refs.filter((ref) => !seen.has(ref.filename))];
  };

  return (
    <AttachmentCell
      noteId={noteId ?? ""}
      value={attachments}
      readOnly={false}
      alwaysActive
      mixedMedia
      urlOf={urlOf}
      popoverClassName="lake-data-table__attach-expand"
      onUpload={(files) => onAddFiles(files)}
      onRemove={(file) => onChangeRefs(refs.filter((ref) => ref.filename !== file))}
      onReorder={(files) => onChangeRefs(refsOfFiles(files))}
      onRename={(file, name) => {
        const clean = name.trim();
        if (!clean) return;
        onChangeRefs(refs.map((ref) => (ref.filename === file ? { ...ref, name: clean } : ref)));
      }}
      onOpen={(attachment) => {
        const ref = byFile.get(attachment.file);
        if (ref) openAttachmentRef(ref, refs, noteId);
      }}
      onOpenImages={(images, index) => {
        const imageRefs = images
          .map((image) => byFile.get(image.file))
          .filter((ref): ref is DataTableAttachmentRef => Boolean(ref));
        const target = imageRefs[index];
        if (target) openAttachmentRef(target, imageRefs, noteId);
      }}
    />
  );
}
