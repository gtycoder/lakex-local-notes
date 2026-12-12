// @vitest-environment jsdom
/**
 * 内联数据表卡：视图筛选 + 排序（编辑态 UI / 只读 / 移动端只读 / 触顶）。
 *
 * 钉：
 *  · 编辑态「筛选 / 排序」入口 + 计数角标；浮层内改草稿，保存 = 一次 applyDraft；
 *  · 保存后三视图统一生效（同一个 visibleRecordsOf）；reload 后仍在；清空恢复；
 *  · 只读态（桌面阅读 + 移动端强制 viewer）应用筛选/排序但**无编辑入口**、不写卡值；
 *  · 卡值触顶时保存被拒、给出提示、不写。
 */
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDataTableValue,
  dataTableCardConfig,
  dataTableGalleryCardConfig,
  dataTableKanbanCardConfig,
} from "./dataTableCard";
import { addFieldOfType } from "./dataTableCard/model";
import type { DataTableCardValue } from "../../core/dataTableCard/value";
import { addRecord, updateCell } from "../../core/dataTableCard/ops";
import { patchView } from "./dataTableCard/model";

vi.mock("./dataTableAssets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dataTableAssets")>();
  return { ...actual, pickDataTableFiles: vi.fn(), uploadDataTableFiles: vi.fn() };
});

type CardProps = { editor?: unknown; cardValue?: unknown; updateCardValue?: (value: DataTableCardValue) => void };
const Editor = dataTableCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const Viewer = dataTableCardConfig.viewerComponent as unknown as ComponentType<CardProps>;
const GalleryEditor = dataTableGalleryCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const KanbanEditor = dataTableKanbanCardConfig.editorComponent as unknown as ComponentType<CardProps>;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const render = (node: JSX.Element): HTMLElement => {
  act(() => { root.render(node); });
  return host;
};

const click = (el: Element | null): void => {
  if (!el) throw new Error("未找到可点元素");
  act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};

const clickButtonIn = (container: ParentNode, selector: string, label: string): void => {
  const button = [...container.querySelectorAll<HTMLButtonElement>(selector)].find((node) => node.textContent?.includes(label));
  if (!button) throw new Error("未找到按钮：" + label + " in " + selector);
  click(button);
};

/** 261210：新增视图从「＋」菜单显式选类型（页签只列已有视图）。 */
const createViewVia = (el: HTMLElement, label: string): void => {
  click(el.querySelector<HTMLButtonElement>(".lake-data-table__viewadd"));
  const menu = document.querySelector<HTMLElement>(".lake-data-table__viewadd-menu");
  if (!menu) throw new Error("未打开「＋ 新增视图」菜单");
  const item = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.includes(label));
  if (!item) throw new Error("菜单里没有：" + label);
  click(item);
};

const typeInto = (input: HTMLInputElement, text: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const rowIds = (el: HTMLElement): string[] =>
  [...el.querySelectorAll<HTMLTableRowElement>("tr[data-record-id]")].map((row) => row.dataset.recordId ?? "");

const activeViewOfValue = (value: DataTableCardValue) => value.views.find((view) => view.id === value.activeViewId) ?? value.views[0];

/** 三行文本：Alpha X / Beta / Alpha Y；筛选 startsWith "Alpha" → 2 行（三个模板统一造三行）。 */
function textValue(template: "grid" | "kanban" | "gallery" = "grid"): DataTableCardValue {
  let value = createDataTableValue(template);
  while (value.records.length < 3) value = addRecord(value);
  const text = value.fields[0];
  value = updateCell(value, value.records[0].id, text.id, "Alpha X");
  value = updateCell(value, value.records[1].id, text.id, "Beta");
  value = updateCell(value, value.records[2].id, text.id, "Alpha Y");
  return value;
}

/** 筛选/排序面板是按需加载的（避免把 bitableCells 拉进移动端入口 preload）：点开后轮询等 lazy 落地。 */
async function waitForPanel(selector: string): Promise<HTMLElement> {
  for (let i = 0; i < 100; i++) {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) return el;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
  throw new Error("panel not found: " + selector);
}

/** 打开「筛选」浮层：点工具栏入口 + 点「添加筛选规则」菜单项。 */
async function openFilterPanelWithRule(el: HTMLElement): Promise<HTMLElement> {
  clickButtonIn(el, ".lake-data-table__viewtool", "筛选");
  const panel = await waitForPanel(".lake-data-table__rulepanel--filter");
  click(panel.querySelector(".bt-filter-add"));
  // 「添加筛选规则」是 Overlay 里的菜单项（portal 到 body）。
  click([...document.querySelectorAll<HTMLButtonElement>(".bt-menu-item")].find((node) => node.textContent?.includes("添加筛选规则")) ?? null);
  return panel;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  document.body.classList.remove("lake-mobile");
  vi.unstubAllGlobals();
});

describe("数据表卡：编辑态筛选", () => {
  it("加一条筛选规则 → 一次保存 → 角标 1；reload 后只剩匹配行；清空后恢复全部", async () => {
    const value = textValue();
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    expect(el.querySelectorAll(".lake-data-table__viewtool")).toHaveLength(2);
    expect(el.querySelector(".lake-data-table__viewtool-count")).toBeNull();

    const panel = await openFilterPanelWithRule(el);
    const input = panel.querySelector<HTMLInputElement>(".bt-filter-input")!;
    expect(input).not.toBeNull();
    typeInto(input, "Alpha");
    expect(onUpdate).not.toHaveBeenCalled(); // 草稿阶段不写卡值

    click(panel.querySelector(".lake-data-table__rulepanel-save"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    const view = activeViewOfValue(next);
    expect(view.filters).toHaveLength(1);
    expect(view.filters![0]).toMatchObject({ fieldId: value.fields[0].id, operator: "startsWith", value: "Alpha" });
    expect(view.filterOperator).toBe("and");
    expect(document.querySelector(".lake-data-table__rulepanel--filter")).toBeNull();

    // reload（重新挂载）后筛选仍生效：只剩 Alpha X / Alpha Y
    const onReload = vi.fn();
    const reloaded = render(createElement(Editor, { cardValue: next, updateCardValue: onReload }));
    expect(rowIds(reloaded)).toEqual([value.records[0].id, value.records[2].id]);
    expect(reloaded.querySelector(".lake-data-table__viewtool-count")?.textContent).toBe("1");
    expect(onReload).not.toHaveBeenCalled();

    // 清空：删除筛选 → 保存 → filters/filterOperator 清掉、全部行回来
    clickButtonIn(reloaded, ".lake-data-table__viewtool", "筛选");
    const clearPanel = await waitForPanel(".lake-data-table__rulepanel--filter");
    click(clearPanel.querySelector(".bt-filter-delete"));
    click(clearPanel.querySelector(".lake-data-table__rulepanel-save"));
    expect(onReload).toHaveBeenCalledTimes(1);
    const cleared = onReload.mock.calls[0][0] as DataTableCardValue;
    expect(activeViewOfValue(cleared).filters).toBeUndefined();
    expect(activeViewOfValue(cleared).filterOperator).toBeUndefined();

    const afterClear = render(createElement(Editor, { cardValue: cleared }));
    expect(rowIds(afterClear)).toHaveLength(3);
    expect(afterClear.querySelector(".lake-data-table__viewtool-count")).toBeNull();
  });

  it("保存不改其它视图的筛选配置", async () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    createViewVia(el, "看板"); // 从「＋」菜单新建并切到看板视图
    const withKanban = onUpdate.mock.calls[0][0] as DataTableCardValue;
    const kanbanViewId = withKanban.activeViewId;

    const el2 = render(createElement(Editor, { cardValue: withKanban, updateCardValue: onUpdate }));
    clickButtonIn(el2, ".lake-data-table__viewtab", "表格"); // 切回原表格视图
    const gridViewId = (onUpdate.mock.calls[1][0] as DataTableCardValue).activeViewId;
    expect(gridViewId).not.toBe(kanbanViewId);

    const el3 = render(createElement(Editor, { cardValue: onUpdate.mock.calls[1][0] as DataTableCardValue, updateCardValue: onUpdate }));
    const panel = await openFilterPanelWithRule(el3);
    typeInto(panel.querySelector<HTMLInputElement>(".bt-filter-input")!, "Alpha");
    click(panel.querySelector(".lake-data-table__rulepanel-save"));
    const saved = onUpdate.mock.calls[2][0] as DataTableCardValue;
    expect(saved.views.find((view) => view.id === gridViewId)?.filters).toHaveLength(1);
    expect(saved.views.find((view) => view.id === kanbanViewId)?.filters).toBeUndefined();
  });
});

describe("数据表卡：编辑态排序", () => {
  it("加一条排序（字段 + 降序）→ 一次保存 → reload 后行顺序按数量降序", async () => {
    let value = textValue();
    value = addFieldOfType(value, "number");
    const number = value.fields[value.fields.length - 1];
    value = updateCell(value, value.records[0].id, number.id, 2);
    value = updateCell(value, value.records[1].id, number.id, 20);
    value = updateCell(value, value.records[2].id, number.id, 10);

    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    clickButtonIn(el, ".lake-data-table__viewtool", "排序");
    const panel = await waitForPanel(".lake-data-table__rulepanel--sort");
    click(panel.querySelector(".bt-panel-add"));

    // 字段下拉：选数量列；排序方式：降序（规则行 = 多维表共享 SortRuleList）
    const selects = panel.querySelectorAll<HTMLElement>(".bt-select-trigger");
    expect(selects).toHaveLength(2);
    click(selects[0]);
    click([...document.querySelectorAll<HTMLButtonElement>(".bt-menu-item")].find((node) => node.textContent?.includes(number.name)) ?? null);
    click(panel.querySelectorAll<HTMLElement>(".bt-select-trigger")[1]);
    click([...document.querySelectorAll<HTMLButtonElement>(".bt-menu-item")].find((node) => node.textContent?.includes("降序")) ?? null);

    click(panel.querySelector(".lake-data-table__rulepanel-save"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(activeViewOfValue(next).sorts).toEqual([{ fieldId: number.id, desc: true }]);

    const reloaded = render(createElement(Editor, { cardValue: next }));
    expect(rowIds(reloaded)).toEqual([value.records[1].id, value.records[2].id, value.records[0].id]);
    expect(reloaded.querySelector(".lake-data-table__viewtool-count")?.textContent).toBe("1");
  });

  it("排序清空后恢复原顺序（无 sorts 键）", async () => {
    const value = textValue();
    const view = activeViewOfValue(value);
    const sorted = patchView(value, view.id, { sorts: [{ fieldId: value.fields[0].id, desc: true }] });
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: sorted, updateCardValue: onUpdate }));
    clickButtonIn(el, ".lake-data-table__viewtool", "排序");
    const panel = await waitForPanel(".lake-data-table__rulepanel--sort");
    click([...panel.querySelectorAll<HTMLButtonElement>(".ln-btn")].find((node) => node.textContent === "清空") ?? null);
    click(panel.querySelector(".lake-data-table__rulepanel-save"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(activeViewOfValue(onUpdate.mock.calls[0][0] as DataTableCardValue).sorts).toBeUndefined();
  });
});

describe("数据表卡：三视图 / 只读 / 移动端统一应用筛选", () => {
  const filteredView = (value: DataTableCardValue) => {
    const view = activeViewOfValue(value);
    return patchView(value, view.id, {
      filters: [{ fieldId: value.fields[0].id, operator: "startsWith", value: "Alpha" }],
      filterOperator: "and",
    });
  };

  it("表格 / 看板 / 画册三视图都走同一份 visibleRecordsOf（结果一致）", () => {
    const grid = filteredView(textValue("grid"));
    const gridEl = render(createElement(Editor, { cardValue: grid }));
    expect(rowIds(gridEl)).toHaveLength(2);

    let kanban = textValue("kanban");
    const select = kanban.fields[1];
    kanban = updateCell(kanban, kanban.records[0].id, select.id, select.options![0].id);
    kanban = updateCell(kanban, kanban.records[1].id, select.id, select.options![0].id);
    kanban = updateCell(kanban, kanban.records[2].id, select.id, select.options![1].id);
    kanban = filteredView(kanban);
    const kanbanEl = render(createElement(KanbanEditor, { cardValue: kanban }));
    const counts = [...kanbanEl.querySelectorAll(".lake-data-table__kanban-count")].map((node) => node.textContent);
    expect(counts).toEqual(["1", "1", "0"]); // 待办 1（Alpha X）/ 进行中 1（Alpha Y）/ 已完成 0；Beta 被筛掉

    let gallery = filteredView(textValue("gallery"));
    const galleryEl = render(createElement(GalleryEditor, { cardValue: gallery }));
    expect(galleryEl.querySelectorAll(".lake-data-table__gallery-card")).toHaveLength(2);
    expect(galleryEl.textContent).not.toContain("Beta");
  });

  it("桌面阅读态：应用筛选/排序、无筛选/排序按钮、零 input/button/select、不写卡值", () => {
    const value = filteredView(textValue());
    const onUpdate = vi.fn();
    const el = render(createElement(Viewer, { cardValue: value, updateCardValue: onUpdate }));
    expect(rowIds(el)).toHaveLength(2);
    expect(el.querySelectorAll(".lake-data-table__viewtool")).toHaveLength(0);
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.querySelectorAll("input, select, textarea")).toHaveLength(0);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("移动端阅读态 viewer：按当前视图配置筛选 + 排序，零按钮/输入，不写卡值", () => {
    document.body.classList.add("lake-mobile");
    let value = filteredView(textValue());
    const mobileView = activeViewOfValue(value);
    // 文本降序：Alpha Y 在前、Alpha X 在后（筛选之外的排序也要生效）
    value = patchView(value, mobileView.id, { sorts: [{ fieldId: value.fields[0].id, desc: true }] });
    const onUpdate = vi.fn();
    const el = render(createElement(Viewer, { cardValue: value, updateCardValue: onUpdate }));
    expect(rowIds(el)).toEqual([value.records[2].id, value.records[0].id]);
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.querySelector(".lake-data-table__viewtool")).toBeNull();
    expect(el.querySelectorAll("input, select, textarea")).toHaveLength(0);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("移动端编辑态：筛选/排序（桌面专属面板）不渲染，但筛选后的记录仍生效、单元格可编辑", () => {
    document.body.classList.add("lake-mobile");
    const value = filteredView(textValue());
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    expect(rowIds(el)).toHaveLength(2);
    // 移动端不提供筛选 / 排序 / 转为多维表入口（桌面 ln-* 面板在移动端样式层不存在）。
    expect(el.querySelector(".lake-data-table__viewtool")).toBeNull();
    expect(el.textContent).not.toContain("转为多维表");
    // 仍可编辑：单元格 input + 加行/加字段按钮。
    expect(el.querySelectorAll(".lake-data-table__input").length).toBeGreaterThan(0);
    expect(el.querySelectorAll(".lake-data-table__actions > button")).toHaveLength(2);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("筛选把记录全过滤掉 ≠ 空表：表格/画册给「没有符合筛选条件的记录」", () => {
    const value = textValue();
    const view = activeViewOfValue(value);
    const none = patchView(value, view.id, { filters: [{ fieldId: value.fields[0].id, operator: "startsWith", value: "zzz" }] });
    const el = render(createElement(Viewer, { cardValue: none }));
    expect(el.textContent).toContain("没有符合筛选条件的记录");
  });
});

describe("数据表卡：旧字节上限放宽后仍可保存筛选", () => {
  it("卡值超过旧的 64KiB 口径时保存筛选照常写值（261209 只限行/字段）", async () => {
    let value = createDataTableValue("grid");
    const text = value.fields[0];
    value = updateCell(value, value.records[0].id, text.id, "x".repeat(70 * 1024));
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    expect(el.textContent).not.toContain("卡值已超上限");

    const panel = await openFilterPanelWithRule(el);
    typeInto(panel.querySelector<HTMLInputElement>(".bt-filter-input")!, "Alpha");
    click(panel.querySelector(".lake-data-table__rulepanel-save"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(activeViewOfValue(next).filters).toHaveLength(1);
  });
});
