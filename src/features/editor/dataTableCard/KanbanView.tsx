/**
 * 看板视图：按**单选字段**分组（core 的 kanbanGroupFieldOf 唯一判据），列头 = 选项 + 计数，
 * 卡片 = 主字段文本 + 首个图片封面。P1 不做拖拽：编辑态在卡片上给一个「分组」下拉即可换列；
 * 卡头另给一个下拉切换「按哪个单选字段分组」（写 view.kanbanGroupFieldId）。
 *
 * 只读态不渲染任何 select / button。
 */
import type { BitableField, BitableRecord } from "../../../core/bitable/types.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { localAssetHttpUrl } from "../../../core/assetUrl.js";
import { resolvePreviewAssetUrl } from "../../preview/previewAsset.js";
import { openImagePreview } from "../imagePreview.js";
import {
  activeViewOf,
  imageRefsOfRecord,
  kanbanColumnsOf,
  optionLabelOf,
  optionValueOf,
  optionsOf,
  recordTitleOf,
  selectFieldsOf,
  type DataTableAttachmentRef,
} from "./model.js";

export interface KanbanViewProps {
  value: DataTableCardValue;
  mode: "edit" | "view";
  noteId?: string;
  /** 移动端只读：封面只展示，不打开桌面 Lightbox（默认 true = 桌面行为不变）。 */
  previewEnabled?: boolean;
  onPatchView?: (patch: { kanbanGroupFieldId?: string }) => void;
  onCellChange?: (recordId: string, fieldId: string, cellValue: unknown) => void;
  onFlush?: () => void;
  /** 编辑态：点卡片主体（非封面 / 非分组下拉）打开该记录面板；阅读态不传。 */
  onOpenRecord?: (recordId: string) => void;
}

function previewRefOf(src: string, ref: DataTableAttachmentRef, noteId: string | undefined) {
  return { src, noteId: noteId ?? "", filename: ref.filename };
}

function coverUrlOf(ref: DataTableAttachmentRef, noteId: string | undefined): string {
  const src = ref.url || (noteId && ref.filename ? localAssetHttpUrl(noteId, ref.filename) : "");
  return src ? resolvePreviewAssetUrl(previewRefOf(src, ref, noteId), "display") : "";
}

function openCover(ref: DataTableAttachmentRef, record: BitableRecord, fields: readonly BitableField[], noteId: string | undefined): void {
  const images = imageRefsOfRecord(record, fields);
  const index = Math.max(0, images.indexOf(ref));
  if (images.length === 0) return;
  openImagePreview(images.map((item) => {
    const src = item.url || (noteId && item.filename ? localAssetHttpUrl(noteId, item.filename) : "");
    return {
      src: src ? resolvePreviewAssetUrl(previewRefOf(src, item, noteId), "display") : "",
      originalSrc: src ? resolvePreviewAssetUrl(previewRefOf(src, item, noteId), "original") : "",
    };
  }), index);
}

export function KanbanView({ value, mode, noteId, previewEnabled = true, onPatchView, onCellChange, onFlush, onOpenRecord }: KanbanViewProps) {
  const readOnly = mode === "view";
  const coverInteractive = !readOnly || previewEnabled;
  /** 编辑态 + 有回调才把卡片主体变成面板入口；只读态保持零入口。 */
  const openable = !readOnly && typeof onOpenRecord === "function";
  const view = activeViewOf(value);
  const grouped = kanbanColumnsOf(value, view);
  const groupField = grouped?.field ?? null;
  const selectFields = selectFieldsOf(value.fields);

  return (
    <div className="lake-data-table__kanban">
      <div className="lake-data-table__kanban-config">
        {groupField
          ? (
            <>
              <span className="lake-data-table__kanban-config-label">分组</span>
              {readOnly
                ? <span className="lake-data-table__kanban-config-value">{groupField.name}</span>
                : (
                  <select
                    className="lake-data-table__select lake-data-table__select--config"
                    aria-label="看板分组字段"
                    value={groupField.id}
                    onChange={(event) => onPatchView?.({ kanbanGroupFieldId: event.target.value })}
                  >
                    {selectFields.map((field) => <option key={field.id} value={field.id}>{field.name}</option>)}
                  </select>
                )}
            </>
          )
          : (
            <span className="lake-data-table__kanban-empty-hint">
              {readOnly
                ? "未配置分组字段"
                : selectFields.length === 0
                  ? "先在表格视图添加「单选」字段，再选择分组"
                  : (
                    <select
                      className="lake-data-table__select lake-data-table__select--config"
                      aria-label="选择看板分组字段"
                      value=""
                      onChange={(event) => onPatchView?.({ kanbanGroupFieldId: event.target.value })}
                    >
                      <option value="">选择分组字段…</option>
                      {selectFields.map((field) => <option key={field.id} value={field.id}>{field.name}</option>)}
                    </select>
                  )}
            </span>
          )}
      </div>

      {!grouped || !groupField
        ? <p className="lake-data-table__empty-note">看板按单选字段分组；当前视图还没有可用的分组字段。</p>
        : (
          <div className="lake-data-table__kanban-columns">
            {grouped.columns.map((column) => (
              <section key={column.key || "ungrouped"} className="lake-data-table__kanban-col" aria-label={column.label}>
                <header className="lake-data-table__kanban-head">
                  <span className="lake-data-table__kanban-dot" aria-hidden="true" />
                  <span className="lake-data-table__kanban-colname">{column.label}</span>
                  <span className="lake-data-table__kanban-count">{column.records.length}</span>
                </header>
                <div className="lake-data-table__kanban-cards">
                  {column.records.map((record) => {
                    const cover = imageRefsOfRecord(record, value.fields)[0];
                    const raw = record.values[groupField.id];
                    return (
                      <article
                        key={record.id}
                        className={"lake-data-table__kanban-card" + (openable ? " is-openable" : "")}
                        data-record-id={record.id}
                        role={openable ? "button" : undefined}
                        tabIndex={openable ? 0 : undefined}
                        aria-label={openable ? "打开记录：" + (recordTitleOf(value, record) || "未命名记录") : undefined}
                        onClick={openable ? () => onOpenRecord?.(record.id) : undefined}
                        onKeyDown={openable
                          ? (event) => {
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            onOpenRecord?.(record.id);
                          }
                          : undefined}
                      >
                        {cover && (
                          <img
                            className="lake-data-table__kanban-cover"
                            src={coverUrlOf(cover, noteId)}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            tabIndex={coverInteractive ? 0 : undefined}
                            onClick={coverInteractive
                              ? (event) => { event.stopPropagation(); openCover(cover, record, value.fields, noteId); }
                              : undefined}
                            onKeyDown={coverInteractive
                              ? (event) => {
                                if (event.key !== "Enter" && event.key !== " ") return;
                                event.preventDefault();
                                event.stopPropagation();
                                openCover(cover, record, value.fields, noteId);
                              }
                              : undefined}
                          />
                        )}
                        <div className="lake-data-table__kanban-body">
                          <span className="lake-data-table__kanban-title">{recordTitleOf(value, record) || "未命名记录"}</span>
                          {!readOnly && onCellChange && (
                            <select
                              className="lake-data-table__select lake-data-table__select--card"
                              aria-label={"设置 " + groupField.name}
                              title={"设置 " + groupField.name}
                              value={optionValueOf(groupField, raw)}
                              onClick={(event) => event.stopPropagation()}
                              onKeyDown={(event) => event.stopPropagation()}
                              onChange={(event) => {
                                onCellChange(record.id, groupField.id, event.target.value || undefined);
                                onFlush?.();
                              }}
                            >
                              <option value="">未分组</option>
                              {optionsOf(groupField).map((option) => (
                                <option key={option.id} value={option.id}>{option.name}</option>
                              ))}
                            </select>
                          )}
                          {readOnly && optionLabelOf(groupField, raw) && (
                            <span className="lake-data-table__kanban-status">{optionLabelOf(groupField, raw)}</span>
                          )}
                        </div>
                      </article>
                    );
                  })}
                  {column.records.length === 0 && <p className="lake-data-table__kanban-empty">暂无卡片</p>}
                </div>
              </section>
            ))}
          </div>
        )}
    </div>
  );
}
