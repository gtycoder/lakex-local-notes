/**
 * 单元格渲染（P1 五种：文本 / 数字 / 单选 / 日期 / 图片附件）。
 *
 * 编辑态与只读态是两套 DOM：只读态**不渲染 input / button / select**（卡壳只允许静态内容；
 * 附件预览用 <img> / <span role=link>，不是按钮）。图片预览走全仓单一入口：
 * `resolvePreviewAssetUrl` 决定 ?w= 缩略档、`openImagePreview` 决定 Lightbox；
 * 非图片走 `openAssetEntry`（与多维表附件、正文附件同一套打开方式）。
 */
import { useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent } from "react";
import { FileKindIcon } from "../../bitable/FileKindIcon";
import type { BitableField, BitableRecord } from "../../../core/bitable/types.js";
import { localAssetHttpUrl } from "../../../core/assetUrl.js";
import { normalizeLocalAssetUrl } from "../../../lib/assetPort";
import { resolvePreviewAssetUrl } from "../../preview/previewAsset.js";
import { openAssetEntry } from "../../attachment/openAssetEntry.js";
import { openImagePreview } from "../imagePreview.js";
import { collectClipboardFiles, collectDropFiles } from "../dataTableAssets.js";
import {
  attachmentRefsOf,
  isImageRef,
  optionLabelOf,
  optionValueOf,
  optionsOf,
  type DataTableAttachmentRef,
} from "./model.js";

export interface CellHandlers {
  onCellChange?: (value: unknown) => void;
  onFlush?: () => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onAddFiles?: (files: File[]) => void;
  /** 打开系统文件选择框（「+ 添加」按钮；与拖入/粘贴共用同一条上传路径）。 */
  onPickFiles?: () => void;
  onRemoveAttachment?: (filename: string) => void;
}

/** 附件引用 → 可直接给 <img> / openAssetEntry 的 URL（本机端口归一到当前实例，跨端口同步不裂图）。 */
export function attachmentSourceUrl(ref: DataTableAttachmentRef, noteId: string | undefined): string {
  const raw = ref.url || (noteId && ref.filename ? localAssetHttpUrl(noteId, ref.filename) : "");
  return raw ? normalizeLocalAssetUrl(raw) : "";
}

function previewRefOf(src: string, ref: DataTableAttachmentRef, noteId: string | undefined) {
  return { src, noteId: noteId ?? "", filename: ref.filename };
}

/** 显示用（缩略）URL：图片统一走 preview 层的 `?w=` 档位。 */
export function attachmentDisplayUrl(ref: DataTableAttachmentRef, noteId: string | undefined): string {
  const src = attachmentSourceUrl(ref, noteId);
  return src ? resolvePreviewAssetUrl(previewRefOf(src, ref, noteId), "display") : "";
}

/** 打开一条引用：图片 → 内置 Lightbox（范围 = 同单元格内的图片）；其它 → openAssetEntry（系统应用）。 */
export function openAttachmentRef(ref: DataTableAttachmentRef, siblings: readonly DataTableAttachmentRef[], noteId: string | undefined): void {
  const src = attachmentSourceUrl(ref, noteId);
  if (!src) return;
  const original = resolvePreviewAssetUrl(previewRefOf(src, ref, noteId), "original");
  if (isImageRef(ref)) {
    const images = siblings.filter(isImageRef);
    const index = Math.max(0, images.indexOf(ref));
    openImagePreview(images.map((item) => {
      const itemSrc = attachmentSourceUrl(item, noteId);
      return {
        src: attachmentDisplayUrl(item, noteId),
        originalSrc: itemSrc ? resolvePreviewAssetUrl(previewRefOf(itemSrc, item, noteId), "original") : "",
      };
    }), index);
    return;
  }
  openAssetEntry(original, ref.name, ref.size, { kindFrom: ref.filename });
}

function fileNameOfRef(ref: DataTableAttachmentRef): string {
  return ref.name || ref.filename || "附件";
}

/**
 * 附件格（编辑 / 只读共用；编辑态多「+ 添加」与单个移除，只读态只有预览）。
 * `previewEnabled=false`（移动端只读）时图片/文件 chip 只展示：不挂 onClick/tabIndex，
 * 不改桌面 preview / openAssetEntry 的既有行为（默认 true）。
 */
export function AttachmentCell({ refs, noteId, readOnly, handlers, label, previewEnabled = true }: {
  refs: DataTableAttachmentRef[];
  noteId?: string;
  readOnly: boolean;
  handlers?: CellHandlers;
  label: string;
  previewEnabled?: boolean;
}) {
  const [dropActive, setDropActive] = useState(false);
  const images = refs.filter(isImageRef);
  const canPreview = readOnly ? previewEnabled : true;

  const takeFiles = (files: File[]) => {
    if (readOnly || files.length === 0 || !handlers?.onAddFiles) return;
    handlers.onAddFiles(files);
  };

  return (
    <div
      className={"lake-data-table__attachments" + (dropActive ? " is-drop-active" : "")}
      tabIndex={readOnly ? undefined : 0}
      role={readOnly ? undefined : "group"}
      aria-label={readOnly ? undefined : label + "（可拖入或粘贴文件）"}
      onDragOver={readOnly ? undefined : (event: ReactDragEvent<HTMLDivElement>) => {
        if (!event.dataTransfer?.types?.includes("Files")) return;
        event.preventDefault();
        setDropActive(true);
      }}
      onDragLeave={readOnly ? undefined : () => setDropActive(false)}
      onDrop={readOnly ? undefined : (event: ReactDragEvent<HTMLDivElement>) => {
        const files = collectDropFiles(event.nativeEvent as DragEvent);
        setDropActive(false);
        if (files.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        takeFiles(files);
      }}
      onPaste={readOnly ? undefined : (event: ReactClipboardEvent<HTMLDivElement>) => {
        const files = collectClipboardFiles(event.nativeEvent as ClipboardEvent);
        if (files.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        takeFiles(files);
      }}
    >
      {refs.map((ref, index) => {
        const name = fileNameOfRef(ref);
        const open = canPreview ? () => openAttachmentRef(ref, refs, noteId) : undefined;
        const image = isImageRef(ref);
        return (
          <span key={ref.filename + ":" + index} className="lake-data-table__attachment">
            {image
              ? (
                <img
                  className="lake-data-table__thumb"
                  src={attachmentDisplayUrl(ref, noteId)}
                  alt={name}
                  title={name}
                  loading="lazy"
                  decoding="async"
                  tabIndex={open ? 0 : undefined}
                  onClick={open}
                  onKeyDown={open ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } } : undefined}
                />
              )
              : (
                <span
                  className="lake-data-table__filechip"
                  role={open ? "link" : undefined}
                  tabIndex={open ? 0 : undefined}
                  title={name}
                  onClick={open}
                  onKeyDown={open ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } } : undefined}
                >
                  <FileKindIcon name={ref.filename || ref.name} size={15} />
                  <span className="lake-data-table__filename">{name}</span>
                </span>
              )}
            {!readOnly && handlers?.onRemoveAttachment && (
              <button
                type="button"
                className="lake-data-table__attach-remove"
                aria-label={"移除 " + name}
                title={"移除 " + name}
                onClick={(event) => { event.stopPropagation(); handlers.onRemoveAttachment?.(ref.filename); }}
              >
                ×
              </button>
            )}
          </span>
        );
      })}
      {!readOnly && handlers?.onPickFiles && (
        <button
          type="button"
          className="lake-data-table__attach-add"
          aria-label={label + "：添加文件"}
          onClick={() => handlers.onPickFiles?.()}
        >
          + 添加
        </button>
      )}
      {readOnly && images.length > 0 && <span className="a11y-visually-hidden">{label}：{images.length} 张图片</span>}
    </div>
  );
}

/** 编辑态单元格（受控；所有写入走调用方的不可变 ops）。 */
export function EditableCell({ field, record, handlers, noteId }: {
  field: BitableField;
  record: BitableRecord;
  handlers: CellHandlers;
  noteId?: string;
}) {
  const raw = record.values[field.id];
  const onChange = handlers.onCellChange ?? (() => {});
  const common = {
    className: "lake-data-table__input",
    "data-record-id": record.id,
    "data-field-id": field.id,
    autoComplete: "off" as const,
    spellCheck: false,
    onBlur: handlers.onFlush,
  };

  if (field.type === "attachment" || field.type === "image") {
    return (
      <AttachmentCell
        refs={attachmentRefsOf(raw)}
        noteId={noteId}
        readOnly={false}
        handlers={handlers}
        label={field.name}
      />
    );
  }

  if (field.type === "select") {
    return (
      <select
        className="lake-data-table__select"
        value={optionValueOf(field, raw)}
        data-record-id={record.id}
        data-field-id={field.id}
        aria-label={field.name}
        onChange={(event) => onChange(event.target.value || undefined)}
        onBlur={handlers.onFlush}
      >
        <option value="">—</option>
        {optionsOf(field).map((option) => (
          <option key={option.id} value={option.id}>{option.name}</option>
        ))}
      </select>
    );
  }

  if (field.type === "date") {
    return (
      <input
        {...common}
        type="date"
        value={typeof raw === "string" ? raw.slice(0, 10) : ""}
        aria-label={field.name}
        onChange={(event) => onChange(event.target.value || undefined)}
      />
    );
  }

  if (field.type === "number") {
    return (
      <input
        {...common}
        type="text"
        inputMode="decimal"
        value={raw == null ? "" : String(raw)}
        aria-label={field.name}
        onChange={(event) => {
          const text = event.target.value;
          if (text === "") { onChange(undefined); return; }
          const numeric = Number(text);
          onChange(Number.isFinite(numeric) ? numeric : text);
        }}
        onCompositionStart={handlers.onCompositionStart}
        onCompositionEnd={handlers.onCompositionEnd}
      />
    );
  }

  return (
    <input
      {...common}
      type="text"
      value={raw == null ? "" : String(raw)}
      aria-label={field.name}
      onChange={(event) => onChange(event.target.value)}
      onCompositionStart={handlers.onCompositionStart}
      onCompositionEnd={handlers.onCompositionEnd}
    />
  );
}

/** 只读单元格（无 input / button / select）。 */
export function ReadOnlyCell({ field, record, noteId, previewEnabled = true }: {
  field: BitableField;
  record: BitableRecord;
  noteId?: string;
  previewEnabled?: boolean;
}) {
  const raw = record.values[field.id];
  if (field.type === "attachment" || field.type === "image") {
    const refs = attachmentRefsOf(raw);
    return refs.length === 0
      ? <span className="lake-data-table__celltext" />
      : <AttachmentCell refs={refs} noteId={noteId} readOnly label={field.name} previewEnabled={previewEnabled} />;
  }
  if (field.type === "select") {
    const label = optionLabelOf(field, raw);
    if (!label) return <span className="lake-data-table__celltext" />;
    return (
      <span className="lake-data-table__celltext">
        <span className="lake-data-table__option">{label}</span>
      </span>
    );
  }
  const text = raw == null ? "" : String(raw);
  // 行高固定（大卡虚拟化）⇒ 只读文本单行显示，完整值放 title；否则多行内容会把行撑高、spacer 失准。
  return (
    <span className="lake-data-table__celltext" title={text || undefined}>
      <span className="lake-data-table__cellvalue">{text}</span>
    </span>
  );
}
