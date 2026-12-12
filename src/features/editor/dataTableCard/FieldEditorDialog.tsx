/**
 * 内联数据表卡：字段编辑弹窗适配层（P0：直接复用多维表的 FieldEditorModal）。
 *
 * 为什么单独成模块：FieldEditorModal 会带进 bitableCells（字段类型图标/选择器/色板/日期）
 * 与 bitableEditor.css。卡 UI 在内核 chunk 里，**不能**静态 import（会推高首屏与包体预算）；
 * 只有用户点「字段设置 / 新增字段」时才动态加载本模块。
 *
 * 卡与多维表的差异只在这一层抹平：
 * - 卡只有一张表 ⇒ tables = [table]（关联字段因此不可用，类型列表也不放开）；
 * - 卡只支持 5 种字段类型 ⇒ allowedTypes 裁掉关联/AI/Markdown/时间等；
 * - 卡没有「必填 / 默认值 / 显示格式」语义 ⇒ compact 隐藏这些块，只留名称/类型/选项。
 */
import { FieldEditorModal, type FieldEditorAddPatch, type FieldEditorSavePatch } from "../../bitable/FieldEditorModal";
import "../../bitable/bitableEditor.css";
import type { BitableField, BitableTable } from "../../../core/bitableDoc.js";
import { DATA_TABLE_FIELD_TYPES } from "./model.js";

export type { FieldEditorAddPatch, FieldEditorSavePatch };

export interface FieldEditorDialogProps {
  /** 卡值组出来的单表（字段/记录/视图/activeViewId）。 */
  table: BitableTable;
  /** null = 新增字段；否则是编辑该字段。 */
  field: BitableField | null;
  onClose: () => void;
  onAdd: (patch: FieldEditorAddPatch) => void;
  onSave: (patch: FieldEditorSavePatch, options?: BitableField["options"]) => void;
  onDelete: (fieldId: string) => void;
}

export default function FieldEditorDialog({ table, field, onClose, onAdd, onSave, onDelete }: FieldEditorDialogProps) {
  // 主字段只能是文本（卡里的 ops 同口径）：编辑器里也不放开其它类型。
  const isPrimary = Boolean(field && table.fields[0]?.id === field.id);
  return (
    <FieldEditorModal
      field={field}
      readOnly={false}
      tables={[table]}
      tableId={table.id}
      allowedTypes={isPrimary ? ["text"] : DATA_TABLE_FIELD_TYPES}
      compact
      canDelete={Boolean(field && table.fields[0]?.id !== field.id)}
      onClose={onClose}
      onAddField={onAdd}
      onSave={onSave}
      onDelete={() => { if (field) onDelete(field.id); }}
    />
  );
}
