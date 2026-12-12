/**
 * 表头字段菜单（P1）：改字段类型 + 单选选项管理。
 *
 * - 浮层统一走 components/ui/Overlay（菜单 + 原生对话框），不手写 portal；
 * - 选项 / 类型写入全部经 core/dataTableCard/ops（父层一次 applyDraft = 一次撤销事务）；
 * - 改类型前必须确认：文案用 typeChangeImpact 算出的**真实**清空格数与涉及行数；
 * - 只读态不渲染本组件（GridView 直接给静态类型文本）。
 */
import { useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Plus, Trash2 } from "lucide-react";
import type { BitableField, BitableFieldType } from "../../../core/bitable/types.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import {
  DATA_TABLE_MAX_SELECT_OPTIONS,
  typeChangeImpact,
  type DataTableTypeChangeImpact,
} from "../../../core/dataTableCard/ops.js";
import { Menu, NativeDialog } from "../../../components/ui/Overlay";
import { usePopoverPosition } from "../../../hooks/usePopoverPosition";
import {
  DATA_TABLE_FIELD_TYPES,
  DATA_TABLE_FIELD_TYPE_LABEL,
  type DataTableSelectOptionDraft,
} from "./model.js";

export interface FieldMenuProps {
  value: DataTableCardValue;
  field: BitableField;
  isPrimary: boolean;
  /** 返回 true = 已写卡值（父层 applyDraft 成功）；false = no-op / 触顶。 */
  onChangeType: (type: BitableFieldType) => boolean;
  onSaveOptions: (options: DataTableSelectOptionDraft[]) => boolean;
}

function typeLabelOf(type: string): string {
  return DATA_TABLE_FIELD_TYPE_LABEL[type as BitableFieldType] ?? type;
}

/** 改类型确认：一次确认 + 影响面（清空格数 / 行数 / 自动建选项数）。 */
function TypeChangeConfirm({
  field,
  targetType,
  impact,
  onCancel,
  onConfirm,
}: {
  field: BitableField;
  targetType: BitableFieldType;
  impact: DataTableTypeChangeImpact;
  onCancel: () => void;
  onConfirm: () => boolean;
}) {
  const [error, setError] = useState("");
  const lines: string[] = [];
  if (impact.clearedCells > 0) {
    lines.push("会清空 " + impact.clearedCells + " 个单元格（涉及 " + impact.affectedRecords + " 行，共 " + impact.totalRecords + " 行），无法转换的值不会保留。");
  } else {
    lines.push("现有 " + impact.totalRecords + " 行数据都能转换，不会清空单元格。");
  }
  if (targetType === "number") lines.push("只保留能解析的数字；其它值清空。");
  if (targetType === "date") lines.push("只保留 YYYY-MM-DD 形式的日期；其它值清空。");
  if (targetType === "select") {
    lines.push("按现有文本新建 " + impact.createdOptions + " 个选项。");
    if (impact.truncatedValues > 0) {
      lines.push("超过 " + DATA_TABLE_MAX_SELECT_OPTIONS + " 个选项上限的文本会被清空。");
    }
  }
  if (targetType === "attachment") lines.push("图片/附件列无法从现有值生成引用，转换后该列单元格会清空。");
  lines.push("转换会作为一次撤销事务，可用撤销恢复。");

  return (
    <NativeDialog
      open
      onDismiss={onCancel}
      label={"改字段类型：" + field.name}
      className="confirm-dialog lake-data-table__typeconfirm"
    >
      <div className="ln-dialog__head lake-data-table__dlg-head">
        <span className="ln-dialog__title lake-data-table__dlg-title">把「{field.name}」改为{typeLabelOf(targetType)}？</span>
      </div>
      <div className="ln-dialog__body lake-data-table__dlg-body">
        <p className="lake-data-table__dialog-note">{lines.join(" ")}</p>
        {error && <p className="lake-data-table__dialog-error" role="alert">{error}</p>}
      </div>
      <div className="ln-dialog__actions lake-data-table__dlg-actions">
        <button type="button" className="ln-btn ln-btn--ghost" onClick={onCancel}>取消</button>
        <button
          type="button"
          className="ln-btn ln-btn--primary lake-data-table__typeconfirm-ok lake-data-table__dlg-primary"
          onClick={() => { if (!onConfirm()) setError("转换没有应用（可能已达上限）；卡值未改动"); }}
        >
          转换
        </button>
      </div>
    </NativeDialog>
  );
}

interface OptionRow {
  key: string;
  id: string | null;
  name: string;
}

/** 选项管理浮层：列出 / 改名 / 删除 / 添加；空名、重名禁用保存；保存走 ops 组合。 */
function SelectOptionsDialog({
  field,
  onDismiss,
  onSave,
}: {
  field: BitableField;
  onDismiss: () => void;
  onSave: (options: DataTableSelectOptionDraft[]) => boolean;
}) {
  const [rows, setRows] = useState<OptionRow[]>(() => (field.options ?? []).map((option) => ({
    key: option.id,
    id: option.id,
    name: option.name,
  })));
  const newRowSeq = useRef(0);
  const [error, setError] = useState("");

  const trimmedNames = rows.map((row) => row.name.trim());
  const hasBlank = trimmedNames.some((name) => !name);
  const hasDuplicate = trimmedNames.some((name, index) => name !== "" && trimmedNames.indexOf(name) !== index);
  const invalidReason = hasBlank ? "选项名不能为空" : hasDuplicate ? "选项名不能重复" : "";
  const atCap = rows.length >= DATA_TABLE_MAX_SELECT_OPTIONS;

  const addRow = () => {
    if (atCap) return;
    const key = "new-" + newRowSeq.current;
    newRowSeq.current += 1;
    setRows((prev) => [...prev, { key, id: null, name: "" }]);
  };

  const save = () => {
    if (invalidReason) return;
    const applied = onSave(rows.map((row) => ({ id: row.id, name: row.name.trim() })));
    if (!applied) {
      setError("卡值已达上限，选项没有保存");
      return;
    }
    onDismiss();
  };

  return (
    <NativeDialog
      open
      onDismiss={onDismiss}
      label={"管理单选选项：" + field.name}
      className="lake-data-table__options-dialog"
    >
      <div className="ln-dialog__head lake-data-table__dlg-head">
        <span className="ln-dialog__title lake-data-table__dlg-title">「{field.name}」的选项</span>
      </div>
      <div className="ln-dialog__body lake-data-table__dlg-body">
        <p className="lake-data-table__dialog-note">删除选项会清空引用它的单元格；选项名不能为空或重复。</p>
        <div className="lake-data-table__option-list">
          {rows.map((row, index) => (
            <div key={row.key} className="lake-data-table__option-row">
              <label className="ln-input lake-data-table__option-input">
                <span className="a11y-visually-hidden">选项名</span>
                <input
                  className="ln-input__field"
                  value={row.name}
                  placeholder="选项名"
                  aria-label={"选项 " + (index + 1) + " 名称"}
                  aria-invalid={!row.name.trim()}
                  onChange={(event) => {
                    const name = event.target.value;
                    setRows((prev) => prev.map((item) => (item.key === row.key ? { ...item, name } : item)));
                  }}
                />
              </label>
              <button
                type="button"
                className="ln-iconbtn ln-iconbtn--compact lake-data-table__option-del"
                aria-label={"删除选项 " + (row.name.trim() || index + 1)}
                title="删除选项"
                onClick={() => setRows((prev) => prev.filter((item) => item.key !== row.key))}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </div>
          ))}
          {rows.length === 0 && <p className="lake-data-table__option-empty">还没有选项；添加一个后即可在单元格里选择。</p>}
        </div>
        <div className="lake-data-table__option-addrow">
          <button
            type="button"
            className="ln-btn ln-btn--ghost ln-btn--compact lake-data-table__option-add"
            disabled={atCap}
            onClick={addRow}
          >
            <Plus size={14} aria-hidden="true" /> 添加选项
          </button>
          {atCap && <span className="lake-data-table__option-hint">最多 {DATA_TABLE_MAX_SELECT_OPTIONS} 个选项</span>}
        </div>
        {invalidReason && <p className="lake-data-table__dialog-error" role="alert">{invalidReason}</p>}
        {error && <p className="lake-data-table__dialog-error" role="alert">{error}</p>}
      </div>
      <div className="ln-dialog__actions lake-data-table__dlg-actions">
        <button type="button" className="ln-btn ln-btn--ghost" onClick={onDismiss}>取消</button>
        <button
          type="button"
          className="ln-btn ln-btn--primary lake-data-table__option-save lake-data-table__dlg-primary"
          disabled={Boolean(invalidReason)}
          onClick={save}
        >
          保存
        </button>
      </div>
    </NativeDialog>
  );
}

export function FieldMenu({ value, field, isPrimary, onChangeType, onSaveOptions }: FieldMenuProps) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingType, setPendingType] = useState<BitableFieldType | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const { surfaceRef, style } = usePopoverPosition({ open: menuOpen, anchor: anchorRef.current, gap: 4, margin: 8 });

  const impact = useMemo(
    () => (pendingType ? typeChangeImpact(value, field.id, pendingType) : null),
    [value, field.id, pendingType],
  );

  const openOptions = () => {
    setMenuOpen(false);
    setOptionsOpen(true);
  };

  return (
    <>
      <button
        type="button"
        ref={anchorRef}
        className="lake-data-table__headtype-trigger"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={"字段设置：" + field.name}
        title="字段类型与选项"
        onClick={() => setMenuOpen((open) => !open)}
      >
        <span className="lake-data-table__headtype">{typeLabelOf(field.type)}</span>
        <ChevronDown className="lake-data-table__headtype-chevron" size={11} aria-hidden="true" />
      </button>

      {menuOpen && (
        <Menu
          open
          onDismiss={() => setMenuOpen(false)}
          ignoreOutside={(target) => Boolean(anchorRef.current?.contains(target))}
          label={"字段设置：" + field.name}
          surfaceRef={surfaceRef}
          style={style ?? undefined}
          className="lake-data-table__fieldmenu"
        >
          <p className="lake-data-table__fieldmenu-title">改类型</p>
          {DATA_TABLE_FIELD_TYPES.map((type) => {
            const disabled = isPrimary && type !== "text";
            const selected = field.type === type;
            return (
              <button
                key={type}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={disabled}
                className={"ln-menu__item" + (disabled ? " is-disabled" : "") + (selected ? " is-selected" : "")}
                title={disabled ? "主字段只能是文本" : "改为" + typeLabelOf(type)}
                onClick={() => {
                  if (disabled) return;
                  setMenuOpen(false);
                  if (!selected) setPendingType(type);
                }}
              >
                <span className="ln-menu__label">{typeLabelOf(type)}</span>
                {selected && <Check className="ln-menu__check" size={14} aria-hidden="true" />}
              </button>
            );
          })}
          {field.type === "select" && (
            <>
              <div className="ln-menu__sep lake-data-table__fieldmenu-sep" role="separator" />
              <button type="button" role="menuitem" className="ln-menu__item lake-data-table__fieldmenu-options" onClick={openOptions}>
                <span className="ln-menu__label">选项…</span>
              </button>
            </>
          )}
        </Menu>
      )}

      {pendingType && impact && (
        <TypeChangeConfirm
          field={field}
          targetType={pendingType}
          impact={impact}
          onCancel={() => setPendingType(null)}
          onConfirm={() => {
            const applied = onChangeType(pendingType);
            if (applied) setPendingType(null);
            return applied;
          }}
        />
      )}

      {optionsOpen && (
        <SelectOptionsDialog
          field={field}
          onDismiss={() => setOptionsOpen(false)}
          onSave={onSaveOptions}
        />
      )}
    </>
  );
}
