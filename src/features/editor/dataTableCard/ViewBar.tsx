/**
 * 卡头 ViewBar：**已有视图**的页签 + 筛选/排序入口。
 *
 * 261210 用户点单（插入哪个就是哪个）：页签 = `value.views` 里的**真实视图**，不再把
 * 表格/看板/画册三个类型按钮常驻在卡头（此前点一下就会新建一个视图，看起来像"一下建了三个"）。
 * 新增视图 = 右侧「＋」菜单里显式选类型（已有该类型就置灰）；切换 = 点已有页签，**绝不隐式新建**。
 * 只读态（桌面阅读 / 移动端只读）仍是静态展示：当前类型 + 视图名。
 *
 * 筛选 / 排序入口**只在编辑态渲染**：桌面阅读态与移动端只读都不给编辑面，但视图里已保存的
 * 筛选/排序仍由 ViewBody 统一应用（纯展示）。
 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowUpDown, Columns3, LayoutGrid, ListFilter, Plus, Table2, TableProperties } from "lucide-react";
import type {
  BitableField,
  BitableFilterJoin,
  BitableFilterNode,
  BitableSortRule,
  BitableViewType,
} from "../../../core/bitable/types.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { activeViewOf, renderKindOf } from "./model.js";
import { Menu, Popover } from "../../../components/ui/Overlay";
import { usePopoverPosition } from "../../../hooks/usePopoverPosition";
// 面板按需加载：BitableFilterEditor 会带进 bitableCells（关系选择器/日历/色板），
// 静态 import 会把它们塞进移动端入口的 modulepreload 图（预算 12，实测 13）。
// 只在编辑态打开面板时加载，移动端只读永远不下载。
const FilterPanel = lazy(() => import("./ViewRulePanels.js").then((m) => ({ default: m.FilterPanel })));
const SortPanel = lazy(() => import("./ViewRulePanels.js").then((m) => ({ default: m.SortPanel })));
import { sanitizeFilterNodes, sanitizeSortRules, viewConfigCountsOf } from "./viewData.js";

export interface ViewBarProps {
  value: DataTableCardValue;
  mode: "edit" | "view";
  /** 编辑态：切到**已有**视图（只改 activeViewId，绝不新建）。 */
  onSwitchView?: (viewId: string) => void;
  /** 编辑态：「＋」菜单里显式新增一个该类型的视图（core ops.addView 同时切 active）。 */
  onCreateView?: (type: BitableViewType) => void;
  /** 编辑态：把筛选/排序写回**当前视图**（父层一次 applyDraft）；返回 false = 卡值触顶未写。 */
  onPatchViewConfig?: (patch: { filters?: BitableFilterNode[]; filterOperator?: BitableFilterJoin; sorts?: BitableSortRule[] }) => boolean;
  /** 编辑态：「转为多维表文档」入口（父层负责确认框与执行）；只读态不传 = 不渲染。 */
  onConvertToBitable?: () => void;
}

const VIEW_TABS: ReadonlyArray<{ type: BitableViewType; label: string; Icon: typeof Table2 }> = [
  { type: "grid", label: "表格", Icon: Table2 },
  { type: "kanban", label: "看板", Icon: Columns3 },
  { type: "gallery", label: "画册", Icon: LayoutGrid },
];

type PanelKind = "filter" | "sort";

export function ViewBar({ value, mode, onSwitchView, onCreateView, onPatchViewConfig, onConvertToBitable }: ViewBarProps) {
  const view = activeViewOf(value);
  const activeKind = renderKindOf(view);
  const views = value.views ?? [];
  const viewName = view?.name || "表格";
  const readOnly = mode === "view";
  /** 只读态没有回调 = 纯静态展示（桌面阅读态 / 移动端只读）。 */
  const canSwitch = !readOnly && typeof onSwitchView === "function";
  const canCreate = !readOnly && typeof onCreateView === "function";
  const canEditRules = !readOnly && typeof onPatchViewConfig === "function";
  const canConvert = !readOnly && typeof onConvertToBitable === "function";

  const [panel, setPanel] = useState<PanelKind | null>(null);
  const [addViewOpen, setAddViewOpen] = useState(false);
  const addViewAnchor = useRef<HTMLButtonElement | null>(null);
  const filterAnchor = useRef<HTMLButtonElement | null>(null);
  const addViewPosition = usePopoverPosition({ open: addViewOpen, anchor: addViewAnchor.current, width: 168, gap: 4, margin: 8 });
  const sortAnchor = useRef<HTMLButtonElement | null>(null);
  const filterPosition = usePopoverPosition({ open: panel === "filter", anchor: filterAnchor.current, width: 620, gap: 4, margin: 8 });
  const sortPosition = usePopoverPosition({ open: panel === "sort", anchor: sortAnchor.current, width: 380, gap: 4, margin: 8 });

  const counts = viewConfigCountsOf(view);
  const fields: readonly BitableField[] = value.fields;

  // 视图被切换 / 外部改写时，草稿面板与「＋」菜单必须关掉（下次打开从新配置重新起稿）。
  const viewId = view?.id;
  useEffect(() => { setPanel(null); setAddViewOpen(false); }, [viewId]);

  /** 保存筛选：无改动 = 成功关闭（不产生一次无意义撤销事务）；有改动 = 一次 patchView。 */
  const saveFilters = (filters: BitableFilterNode[], operator: BitableFilterJoin): boolean => {
    if (!view) return false;
    const current = sanitizeFilterNodes(view.filters);
    const currentOperator = view.filterOperator ?? "and";
    // 清空 = 连「结构性脏数据」一起清（原始数组非空但全被归一掉时也算改动），否则脏规则永远清不掉。
    const unchanged = filters.length === 0
      ? (!view.filters || view.filters.length === 0) && !view.filterOperator
      : JSON.stringify(filters) === JSON.stringify(current) && operator === currentOperator;
    if (unchanged) return true;
    return onPatchViewConfig?.(filters.length > 0
      ? { filters, filterOperator: operator }
      : { filters: undefined, filterOperator: undefined }) ?? false;
  };

  /** 保存排序：无改动 = 成功关闭；有改动 = 一次 patchView。 */
  const saveSorts = (sorts: BitableSortRule[]): boolean => {
    if (!view) return false;
    if (sorts.length === 0 && (!view.sorts || view.sorts.length === 0)) return true;
    if (JSON.stringify(sorts) === JSON.stringify(sanitizeSortRules(view.sorts))) return true;
    return onPatchViewConfig?.({ sorts: sorts.length > 0 ? sorts : undefined }) ?? false;
  };

  return (
    <div className="lake-data-table__viewbar" data-mode={mode}>
      {canSwitch
        ? views.map((item) => {
          const tab = VIEW_TABS.find((entry) => entry.type === item.type);
          const Icon = tab?.Icon ?? Table2;
          const active = item.id === value.activeViewId;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={"lake-data-table__viewtab" + (active ? " is-active" : "")}
              title={item.name || tab?.label}
              onClick={() => onSwitchView?.(item.id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{item.name || tab?.label || "视图"}</span>
            </button>
          );
        })
        : (
          <>
            <span className="lake-data-table__viewtab is-active">{VIEW_TABS.find((tab) => tab.type === activeKind)?.label ?? "表格"}</span>
            <span className="lake-data-table__viewname" title="当前视图名">{viewName}</span>
          </>
        )}
      {canCreate && (
        <>
          <button
            ref={addViewAnchor}
            type="button"
            className="lake-data-table__viewadd"
            aria-haspopup="menu"
            aria-expanded={addViewOpen}
            aria-label="新增视图"
            title="新增视图"
            onClick={() => setAddViewOpen((open) => !open)}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
          {addViewOpen && (
            <Menu
              open
              onDismiss={() => setAddViewOpen(false)}
              ignoreOutside={(target) => Boolean(addViewAnchor.current?.contains(target))}
              label="新增视图"
              surfaceRef={addViewPosition.surfaceRef}
              style={addViewPosition.style ?? undefined}
              className="lake-data-table__viewadd-menu"
            >
              {VIEW_TABS.map(({ type, label, Icon }) => {
                const exists = views.some((item) => item.type === type);
                return (
                  <button
                    key={type}
                    type="button"
                    role="menuitem"
                    className={"ln-menu__item" + (exists ? " is-disabled" : "")}
                    disabled={exists}
                    title={exists ? "已有该类型视图" : "新建" + label + "视图"}
                    onClick={() => { setAddViewOpen(false); onCreateView?.(type); }}
                  >
                    <Icon size={14} aria-hidden="true" />
                    <span className="ln-menu__label">{label}</span>
                    {exists && <span className="lake-data-table__viewadd-hint">已有</span>}
                  </button>
                );
              })}
            </Menu>
          )}
        </>
      )}

      {(canEditRules || canConvert) && (
        /* 工具组靠右（261210 用户点单）：页签在左，筛选/排序/转为多维表在右，按钮之间只留 2px。 */
        <span className="lake-data-table__viewtools">
          {canEditRules && (
            <>
              <button
                ref={filterAnchor}
                type="button"
                className={"ln-btn ln-btn--ghost ln-btn--compact lake-data-table__viewtool" + (panel === "filter" ? " is-selected" : "")}
                aria-haspopup="dialog"
                aria-expanded={panel === "filter"}
                aria-label={counts.filters > 0 ? "筛选（" + counts.filters + " 条）" : "筛选"}
                title="筛选当前视图"
                onClick={() => setPanel((open) => (open === "filter" ? null : "filter"))}
              >
                <ListFilter size={14} aria-hidden="true" />
                <span>筛选</span>
                {counts.filters > 0 && <span className="lake-data-table__viewtool-count" aria-hidden="true">{counts.filters}</span>}
              </button>
              <button
                ref={sortAnchor}
                type="button"
                className={"ln-btn ln-btn--ghost ln-btn--compact lake-data-table__viewtool" + (panel === "sort" ? " is-selected" : "")}
                aria-haspopup="dialog"
                aria-expanded={panel === "sort"}
                aria-label={counts.sorts > 0 ? "排序（" + counts.sorts + " 条）" : "排序"}
                title="排序当前视图"
                onClick={() => setPanel((open) => (open === "sort" ? null : "sort"))}
              >
                <ArrowUpDown size={14} aria-hidden="true" />
                <span>排序</span>
                {counts.sorts > 0 && <span className="lake-data-table__viewtool-count" aria-hidden="true">{counts.sorts}</span>}
              </button>
            </>
          )}
          {canConvert && (
            <button
              type="button"
              className="ln-btn ln-btn--ghost ln-btn--compact"
              title="转为多维表文档（独立文档，不再受卡值上限约束）"
              onClick={() => onConvertToBitable?.()}
            >
              <TableProperties size={14} aria-hidden="true" />
              <span>转为多维表</span>
            </button>
          )}
        </span>
      )}

      {canEditRules && panel === "filter" && view && (
        <Popover
          open
          onDismiss={() => setPanel(null)}
          label="筛选"
          surfaceRef={filterPosition.surfaceRef}
          style={filterPosition.style ?? { visibility: "hidden" }}
          ignoreOutside={(target) => Boolean(filterAnchor.current?.contains(target))}
        >
          <Suspense fallback={null}>
            <FilterPanel
              fields={fields}
              saved={{ filters: sanitizeFilterNodes(view.filters), operator: view.filterOperator ?? "and" }}
              onSave={saveFilters}
              onClose={() => setPanel(null)}
            />
          </Suspense>
        </Popover>
      )}

      {canEditRules && panel === "sort" && view && (
        <Popover
          open
          onDismiss={() => setPanel(null)}
          label="排序"
          surfaceRef={sortPosition.surfaceRef}
          style={sortPosition.style ?? { visibility: "hidden" }}
          ignoreOutside={(target) => Boolean(sortAnchor.current?.contains(target))}
        >
          <Suspense fallback={null}>
            <SortPanel
              fields={fields}
              saved={sanitizeSortRules(view.sorts)}
              onSave={saveSorts}
              onClose={() => setPanel(null)}
            />
          </Suspense>
        </Popover>
      )}
    </div>
  );
}
