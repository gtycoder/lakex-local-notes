/**
 * 排序规则行（**单一实现**）：多维表文档的排序面板与内联数据表卡的排序面板共用。
 *
 * 商品口径（261210 P1）：视图壳不重复造轮子 —— 字段下拉 / 排序方式 / 删除 / 添加排序
 * 只有这一份；宿主各自决定「什么时候保存」（多维表即时写文档，卡用草稿 + 一次 applyDraft）。
 */
import { Plus, Trash2 } from "lucide-react";
import { Tooltip } from "../../components/ui/Tooltip";
import {
  applySortMode,
  changeSortField,
  sortModeLabel,
  sortModeOf,
  sortModesForField,
  type BitableField,
  type BitableSortMode,
  type BitableSortRule,
} from "../../core/bitableDoc.js";
import { SelectMenu } from "./bitableCells.js";

export interface SortRuleListProps {
  fields: readonly BitableField[];
  sorts: readonly BitableSortRule[];
  readOnly?: boolean;
  onChange: (next: BitableSortRule[]) => void;
  /** 是否渲染顶部标题（宿主自己已经有标题时传 false）。 */
  showTitle?: boolean;
}

export function SortRuleList({ fields, sorts, readOnly = false, onChange, showTitle = true }: SortRuleListProps) {
  const update = (index: number, next: BitableSortRule) => {
    onChange(sorts.map((rule, current) => (current === index ? next : rule)));
  };
  return (
    <div className="bt-panel">
      {showTitle && <h4>排序</h4>}
      {sorts.map((rule, index) => {
        const field = fields.find((item) => item.id === rule.fieldId) ?? fields[0];
        return (
          <div key={index} className="bt-rule-row">
            <SelectMenu
              value={rule.fieldId}
              disabled={readOnly}
              onChange={(fieldId) => update(index, changeSortField(fields, rule, fieldId))}
              options={fields.map((item) => ({ value: item.id, label: item.name }))}
            />
            {field && (
              <SelectMenu
                value={sortModeOf(rule)}
                disabled={readOnly}
                onChange={(mode) => update(index, applySortMode(rule, mode as BitableSortMode))}
                options={sortModesForField(field).map((mode) => ({ value: mode, label: sortModeLabel(field, mode) }))}
              />
            )}
            <Tooltip label="删除排序">
              <button
                type="button"
                className="bt-icon-btn"
                aria-label={"删除排序 " + (index + 1)}
                disabled={readOnly}
                onClick={() => onChange(sorts.filter((_, current) => current !== index))}
              >
                <Trash2 size={13} />
              </button>
            </Tooltip>
          </div>
        );
      })}
      <button
        type="button"
        className="bt-panel-add"
        disabled={readOnly || fields.length === 0}
        onClick={() => onChange([...sorts, { fieldId: fields[0].id, desc: false }])}
      >
        <Plus size={14} />添加排序
      </button>
    </div>
  );
}
