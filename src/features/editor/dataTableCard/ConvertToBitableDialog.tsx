/**
 * 「转为多维表文档」确认框（数据表卡内动作）。
 *
 * 只负责把**将要发生什么**说清楚，并把不可迁移附件挡在创建之前：
 * - 行 / 字段 / 视图 / 附件数、目标文档标题；
 * - 卡值触顶（软/硬）时强调「转换后不再受卡值上限约束」；
 * - 附件：本地资产会复制进新文档；外链 / data: / 旧数据无法迁移 ⇒ **确认按钮停用**，
 *   原卡与引用保持原样（不静默丢引用）；
 * - 执行失败时错误就地展示，重试按钮仍在（除非 replace 阶段已保留新文档，避免重复创建）。
 *
 * 表面 / 按钮 / 列表全部复用 Overlay + kit 原语，不新增样式声明。
 */
import { useMemo } from "react";
import { NativeDialog } from "../../../components/ui/Overlay";
import type { DataTableCardValue, DataTableCapsResult } from "../../../core/dataTableCard/value.js";
import { dataTableCapsOf } from "./model.js";
import {
  collectDataTableAttachmentPlan,
  dataTableConversionInfo,
} from "./convertToBitable.js";

export interface ConvertToBitableDialogProps {
  value: DataTableCardValue;
  hostTitle?: string;
  /** 正在执行（创建/复制/保存/替换）。 */
  busy: boolean;
  /** 执行失败的可读原因；null = 无错误。 */
  error: string | null;
  /** replace 阶段失败后已保留的新文档：禁用确认，避免重复创建。 */
  keptNoteId?: string | null;
  keptTitle?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

function capNotice(caps: DataTableCapsResult): string {
  if (caps.ok) return "";
  if (caps.reason === "fields") {
    return "字段数已达 " + caps.limit + " 个上限；转换后不再受卡值上限约束。";
  }
  return "行数已达 " + caps.limit + " 行上限；转换后不再受卡值上限约束。";
}

export function ConvertToBitableDialog({
  value,
  hostTitle,
  busy,
  error,
  keptNoteId,
  keptTitle,
  onCancel,
  onConfirm,
}: ConvertToBitableDialogProps) {
  const plan = useMemo(() => collectDataTableAttachmentPlan(value), [value]);
  const info = useMemo(() => dataTableConversionInfo(value, hostTitle, plan), [hostTitle, plan, value]);
  const caps = useMemo(() => dataTableCapsOf(value), [value]);
  const notice = capNotice(caps);
  const blockedByAttachments = plan.unsupported.length > 0;
  const blockedByKept = Boolean(keptNoteId);
  const disabled = busy || blockedByAttachments || blockedByKept;

  return (
    <NativeDialog open onDismiss={onCancel} label="转为多维表文档" className="lake-data-table__convert-dialog">
      <header className="ln-dialog__head">
        <h3 className="ln-dialog__title">转为多维表文档</h3>
      </header>
      <div className="ln-dialog__body">
        <p>
          将当前数据表转为一篇独立的多维表文档，并把原卡替换成一张指向它的文档引用卡。
        </p>
        <ul className="ln-list">
          <li>数据：<strong>{info.rows}</strong> 行 / <strong>{info.fields}</strong> 个字段 / <strong>{info.views}</strong> 个视图</li>
          <li>新文档标题：《{info.title}》</li>
          {hostTitle && <li>创建位置：与《{hostTitle}》同一目录（同一笔记本）</li>}
        </ul>

        {notice && (
          <p><span className="ln-tag ln-tag--pending">{notice}</span></p>
        )}

        {plan.unsupported.length === 0 ? (
          <p>
            附件：{info.attachmentCount > 0
              ? "将把 " + info.attachmentCount + " 个附件复制到新文档（原文档中的附件保留）。"
              : "没有附件。"}
          </p>
        ) : (
          <div role="alert">
            <p>
              <span className="ln-tag ln-tag--error">
                有 {plan.unsupported.length} 个附件不是本地资产，无法随转换迁移
              </span>
            </p>
            <p>
              为避免丢引用，本次转换已停用；原卡与附件引用保持原样。请在原卡里重新上传这些附件后再试。
            </p>
            <ul className="ln-list">
              {plan.unsupported.slice(0, 5).map((item, index) => (
                <li key={item.url || item.name + index}>{item.name}：{item.reason}</li>
              ))}
              {plan.unsupported.length > 5 && <li>另有 {plan.unsupported.length - 5} 个未列出</li>}
            </ul>
          </div>
        )}

        {blockedByKept && (
          <p role="status">
            《{keptTitle || info.title}》已创建并写入数据，但不能重复转换；请从文档树打开它。
          </p>
        )}

        {error && (
          <p role="alert"><span className="ln-tag ln-tag--error">{error}</span></p>
        )}
      </div>
      <div className="ln-dialog__actions">
        <button type="button" className="ln-btn ln-btn--secondary" onClick={onCancel} disabled={busy}>
          {blockedByKept ? "关闭" : "取消"}
        </button>
        <button type="button" className="ln-btn ln-btn--primary" onClick={onConfirm} disabled={disabled}>
          {busy ? "正在转换…" : "转换"}
        </button>
      </div>
    </NativeDialog>
  );
}
