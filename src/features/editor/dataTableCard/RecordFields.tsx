/**
 * 记录面板的字段行（桌面，P1）：**直接复用多维表的 CellEditor**。
 *
 * 261210 P0/P1 的能力复用路线：字段编辑弹窗已换成多维表的 FieldEditorModal，
 * 记录详情也不再自写 input/select/date，而是把 bitableCells 的 CellEditor 搬进来：
 * - 文本：输入 + 「展开」浮窗；数字：数字输入；
 * - 单选：可搜索、可新建选项的 OptionPicker（新建选项即选中）；
 * - 日期：共享 CalendarPanel 的日期选择；
 * - 图片/附件：仍走 RecordAttachmentField（AttachmentCell 适配层，261210 已接）。
 *
 * 放在独立模块里懒加载：CellEditor 会带进 bitableCells（关系选择器/日历/色板/Markdown），
 * 静态进卡 chunk 会推高内核首屏；只有真的打开记录面板时才加载。
 *
 * 卡与多维表的差异仍留在适配层：
 * - 卡只有一张表、没有关联字段 ⇒ ctx 不传；未知类型不出现（卡只有 5 类）；
 * - 值形状/写回仍走卡自己的 RecordPanelCallbacks（onCellChange 一次 applyDraft）。
 */
import { CellEditor } from "../../bitable/bitableCells";
import { FieldTypeIcon } from "../../bitable/fieldTypeIcon.js";
import "../../bitable/bitableEditor.css";
import type { BitableField, BitableRecord } from "../../../core/bitable/types.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import RecordAttachmentField from "./RecordAttachmentField.js";

export interface RecordFieldsCallbacks {
  onCellChange: (recordId: string, fieldId: string, next: unknown) => void;
  onAddFiles: (recordId: string, fieldId: string, files: File[]) => void;
  onAddOption?: (recordId: string, fieldId: string, name: string) => void;
  /** 点字段名 = 打开字段编辑器（画册/看板没有表头，字段设置要从这里进）。 */
  onOpenFieldEditor?: (fieldId: string) => void;
}

export interface RecordFieldsProps {
  value: DataTableCardValue;
  record: BitableRecord;
  noteId?: string;
  callbacks: RecordFieldsCallbacks;
}

export default function RecordFields({ value, record, noteId, callbacks }: RecordFieldsProps) {
  return (
    <>
      {value.fields.map((field) => {
        const cellValue = record.values[field.id];
        const isAttachment = field.type === "attachment" || field.type === "image";
        const labelBody = (
          <>
            <FieldTypeIcon type={field.type} size={13} />
            <span className="lake-data-table__record-label-text">{field.name}</span>
          </>
        );
        return (
          <div key={field.id} className="lake-data-table__record-row" data-field-id={field.id}>
            {callbacks.onOpenFieldEditor ? (
              <button
                type="button"
                className="lake-data-table__record-label is-button"
                title={"字段设置：" + field.name}
                aria-label={"字段设置：" + field.name}
                onClick={() => callbacks.onOpenFieldEditor?.(field.id)}
              >
                {labelBody}
              </button>
            ) : (
              <span className="lake-data-table__record-label" title={field.name}>{labelBody}</span>
            )}
            <div className="lake-data-table__record-control">
              {isAttachment ? (
                <RecordAttachmentField
                  value={cellValue}
                  noteId={noteId}
                  onAddFiles={(files) => callbacks.onAddFiles(record.id, field.id, files)}
                  onChangeRefs={(refs) => callbacks.onCellChange(record.id, field.id, refs)}
                />
              ) : (
                <CellEditor
                  field={field as BitableField}
                  value={cellValue}
                  record={record}
                  noteId={noteId}
                  readOnly={false}
                  onChange={(next) => callbacks.onCellChange(record.id, field.id, next)}
                  onAddOption={(name) => callbacks.onAddOption?.(record.id, field.id, name)}
                />
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}
