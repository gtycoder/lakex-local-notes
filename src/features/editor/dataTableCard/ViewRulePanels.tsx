/**
 * 内联数据表卡的「筛选 / 排序」浮层内容（ViewBar 的入口面板）。
 *
 * 红线（AGENTS §3#19）：筛选条件树**直接复用**多维表文档的共享编辑器
 * `features/bitable/BitableFilterEditor`（它本身就是 props 驱动：fields / filters / operator /
 * onChange / onClear），不复制操作符表、空值语义或条件 UI。排序也只用 core/bitable 的
 * `sortModesForField` / `sortModeOf` / `applySortMode` / `changeSortField`。
 *
 * 交互：面板内只改**本地草稿**；点「保存」= 一次 `applyDraft`（父层 ViewBar → 卡组件）。
 * 保存失败（卡值触顶）= 不写、面板内报错；无改动 = 直接关闭、不产生一次撤销事务。
 */
import { useState } from "react";
import { BitableFilterEditor } from "../../bitable/BitableFilterEditor";
import { SortRuleList } from "../../bitable/SortRuleList";
import "../../bitable/bitableEditor.css";
import {
  type BitableField,
  type BitableFilterJoin,
  type BitableFilterNode,
  type BitableSortRule,
} from "../../../core/bitableDoc.js";
import { sanitizeFilterNodes, sanitizeSortRules } from "./viewData.js";

export interface FilterDraft {
  filters: BitableFilterNode[];
  operator: BitableFilterJoin;
}

export interface FilterPanelProps {
  fields: readonly BitableField[];
  /** 当前视图的已保存配置（打开面板时作为草稿初值）。 */
  saved: FilterDraft;
  /** 返回 true = 已写入卡值；false = 未写入（卡值触顶）。 */
  onSave: (filters: BitableFilterNode[], operator: BitableFilterJoin) => boolean;
  onClose: () => void;
}

export function FilterPanel({ fields, saved, onSave, onClose }: FilterPanelProps) {
  const [filters, setFilters] = useState<BitableFilterNode[]>(() => sanitizeFilterNodes(saved.filters));
  const [operator, setOperator] = useState<BitableFilterJoin>(saved.operator);
  const [error, setError] = useState("");

  const save = () => {
    const clean = sanitizeFilterNodes(filters);
    if (!onSave(clean, operator)) {
      setError("卡值已超上限，筛选没有保存（可先清空或删除记录）");
      return;
    }
    onClose();
  };

  return (
    <div className="lake-data-table__rulepanel lake-data-table__rulepanel--filter">
      <div className="lake-data-table__rulepanel-head">
        <h4 className="lake-data-table__rulepanel-title">筛选</h4>
        <span className="lake-data-table__rulepanel-note">只影响当前视图；值没填的规则不会过滤记录</span>
      </div>
      <div className="lake-data-table__rulepanel-body">
        <BitableFilterEditor
          fields={fields}
          filters={filters}
          operator={operator}
          onChange={(next, nextOperator) => { setFilters(next); setOperator(nextOperator); }}
          onClear={() => { setFilters([]); setOperator("and"); }}
        />
      </div>
      {error && <p className="lake-data-table__rulepanel-error" role="alert">{error}</p>}
      <div className="lake-data-table__rulepanel-actions">
        <button type="button" className="ln-btn ln-btn--ghost" onClick={onClose}>取消</button>
        <button type="button" className="ln-btn ln-btn--primary lake-data-table__rulepanel-save" onClick={save}>保存</button>
      </div>
    </div>
  );
}

export interface SortPanelProps {
  fields: readonly BitableField[];
  saved: readonly BitableSortRule[];
  /** 返回 true = 已写入卡值；false = 未写入（卡值触顶）。 */
  onSave: (sorts: BitableSortRule[]) => boolean;
  onClose: () => void;
}

export function SortPanel({ fields, saved, onSave, onClose }: SortPanelProps) {
  const [rules, setRules] = useState<BitableSortRule[]>(() => sanitizeSortRules(saved));
  const [error, setError] = useState("");

  const save = () => {
    if (!onSave(sanitizeSortRules(rules))) {
      setError("卡值已超上限，排序没有保存（可先清空或删除记录）");
      return;
    }
    onClose();
  };

  return (
    <div className="lake-data-table__rulepanel lake-data-table__rulepanel--sort">
      <div className="lake-data-table__rulepanel-head">
        <h4 className="lake-data-table__rulepanel-title">排序</h4>
        <span className="lake-data-table__rulepanel-note">按顺序比较；只影响当前视图</span>
      </div>
      <div className="lake-data-table__rulepanel-body">
        {/* 规则行 = 与多维表文档同一个组件（P1 收口）；这里只保留卡的「草稿 + 保存」外壳。 */}
        <SortRuleList fields={fields} sorts={rules} showTitle={false} onChange={setRules} />
      </div>
      {error && <p className="lake-data-table__rulepanel-error" role="alert">{error}</p>}
      <div className="lake-data-table__rulepanel-actions">
        <button type="button" className="ln-btn ln-btn--ghost" disabled={rules.length === 0} onClick={() => setRules([])}>清空</button>
        <button type="button" className="ln-btn ln-btn--ghost" onClick={onClose}>取消</button>
        <button type="button" className="ln-btn ln-btn--primary lake-data-table__rulepanel-save" onClick={save}>保存</button>
      </div>
    </div>
  );
}
