/**
 * 内联数据表卡：视图筛选 + 排序的**唯一求值入口**（三个视图共用）。
 *
 * 语义单一来源（AGENTS §3#19）：
 * - 过滤 = core/bitable 的 `evaluateFilterGroup` / `evaluateFilterNode`（经 `applyViewToRecords`）；
 * - 排序 = core/bitable 的 `applyViewToRecords`（含选项语义序 `optionOrder`）；
 * - 字段取值 = core/bitable 的 `bitableFieldValue`（同样在 `applyViewToRecords` 内）。
 * 本文件**不做**任何操作符 / 空值 / 日期语义的判断，也不改规则值；它只做两件事：
 *  ① 把卡值投影成 `BitableTable`（唯一需要的桥接）；
 *  ② 挡掉结构性脏数据（不是对象 / 不是数组的规则）——卡值解码是宽容的（value.ts），
 *     而 `evaluateFilterNode` 假定传入的是规则对象。**未知字段 / 非法操作符 /
 *     不完整的值一律原样交给求值器**，由它按多维表现有语义处理（未知字段规则视为「不拦截」）。
 *
 * 返回原 `records` 引用 = 没有筛选也没有排序（调用方据此避免派生新卡值）。
 */
import type {
  BitableFilterNode,
  BitableRecord,
  BitableSortRule,
  BitableTable,
  BitableView,
} from "../../../core/bitable/types.js";
import { applyViewToRecords, bitableFilterRuleCount } from "../../../core/bitableDoc.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";

export interface VisibleRecordsOptions {
  /** 动态日期筛选（今天/本周…）的「今天」；测试注入固定时钟，UI 缺省 new Date()。 */
  now?: Date;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 结构性归一筛选树：只保留「对象规则」与「非空分组」。
 * 值的形状（string / string[] / boolean）与原操作符**不做白名单**——那是 evaluateFilter 的职责。
 */
export function sanitizeFilterNodes(raw: unknown): BitableFilterNode[] {
  if (!Array.isArray(raw)) return [];
  const out: BitableFilterNode[] = [];
  for (const node of raw) {
    if (!isPlainRecord(node)) continue;
    if (Array.isArray(node.filters)) {
      const filters = sanitizeFilterNodes(node.filters);
      if (filters.length === 0) continue;
      out.push({
        ...(typeof node.id === "string" ? { id: node.id } : {}),
        operator: node.operator === "or" ? "or" : "and",
        filters,
      });
      continue;
    }
    if (typeof node.fieldId !== "string" || !node.fieldId) continue;
    if (typeof node.operator !== "string" || !node.operator) continue;
    out.push(node as unknown as BitableFilterNode);
  }
  return out;
}

/**
 * 卡内附件引用 → 多维表附件形状（只为**求值**投影，不写回卡值）。
 *
 * 卡值里的附件是正文资产引用 `{ filename, url, name, size }`（见 core/dataTableCard/value），
 * 而 core/bitable 的 `bitableAttachments` 按磁盘名 `file` 识别附件；不投影的话
 * 「附件为空 / 非空」筛选与附件列排序会把**每个**单元格都当成空（静默错判）。
 * 这里只补 `file = filename`，其余引用字段原样保留；没有附件的卡值不做任何拷贝。
 */
function projectAttachmentCell(cell: unknown): unknown {
  if (!Array.isArray(cell)) return cell;
  let changed = false;
  const out = cell.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const ref = item as Record<string, unknown>;
    if (typeof ref.file === "string" && ref.file) return item;
    if (typeof ref.filename !== "string" || !ref.filename) return item;
    changed = true;
    return { ...ref, file: ref.filename };
  });
  return changed ? out : cell;
}

function recordsForEvaluation(value: DataTableCardValue): BitableRecord[] {
  const attachmentFieldIds = value.fields
    .filter((field) => field.type === "attachment" || field.type === "image")
    .map((field) => field.id);
  if (attachmentFieldIds.length === 0 || value.records.length === 0) return value.records;
  let changed = false;
  const projected = value.records.map((record) => {
    let values = record.values;
    let recordChanged = false;
    for (const fieldId of attachmentFieldIds) {
      const cell = values[fieldId];
      const next = projectAttachmentCell(cell);
      if (next === cell) continue;
      if (!recordChanged) {
        values = { ...values };
        recordChanged = true;
        changed = true;
      }
      values[fieldId] = next;
    }
    return recordChanged ? { ...record, values } : record;
  });
  return changed ? projected : value.records;
}

/** 结构性归一排序规则：只留 fieldId 字符串的对象；未知字段保留（applyViewToRecords 会跳过它）。 */
export function sanitizeSortRules(raw: unknown): BitableSortRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((rule): rule is BitableSortRule =>
    isPlainRecord(rule) && typeof rule.fieldId === "string" && rule.fieldId !== "");
}

/**
 * 当前视图里**可见**的记录（筛选 + 排序；不改原数组、不改卡值）。
 * 无筛选且无排序时返回原 `records` 引用。
 */
export function visibleRecordsOf(
  value: DataTableCardValue,
  view: BitableView | undefined,
  options?: VisibleRecordsOptions,
): BitableRecord[] {
  const filters = sanitizeFilterNodes(view?.filters);
  const sorts = sanitizeSortRules(view?.sorts);
  if (filters.length === 0 && sorts.length === 0) return value.records;
  const evaluationRecords = recordsForEvaluation(value);
  const table: BitableTable = {
    id: value.tableId,
    name: value.name,
    fields: value.fields,
    records: evaluationRecords,
    views: value.views,
    activeViewId: value.activeViewId,
  };
  const effectiveView: BitableView = {
    ...(view ?? { id: "local", name: "", type: "grid" }),
    ...(filters.length > 0
      ? { filters, filterOperator: view?.filterOperator === "or" ? "or" : "and" }
      : { filters: undefined, filterOperator: undefined }),
    ...(sorts.length > 0 ? { sorts } : { sorts: undefined }),
  };
  const visible = applyViewToRecords(table, effectiveView, options?.now ? { now: options.now } : undefined);
  if (evaluationRecords === value.records) return visible;
  // 求值用的是投影副本；渲染必须回到卡值里的原记录对象（按 id 映射，顺序/筛选结果不变）。
  const byId = new Map(value.records.map((record) => [record.id, record] as const));
  return visible.map((record) => byId.get(record.id) ?? record);
}

/** 视图配置条数（UI 角标与空态提示共用）。筛选按**规则数**计（分组不计），单一来源 bitableFilterRuleCount。 */
export function viewConfigCountsOf(view: BitableView | undefined): { filters: number; sorts: number } {
  return {
    filters: bitableFilterRuleCount(sanitizeFilterNodes(view?.filters)),
    sorts: sanitizeSortRules(view?.sorts).length,
  };
}
