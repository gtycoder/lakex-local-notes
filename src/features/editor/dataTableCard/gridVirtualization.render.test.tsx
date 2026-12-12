// @vitest-environment jsdom
/**
 * 大卡虚拟化（P2）render 护栏：200 行 × 20 列（列数只是渲染压力夹具，产品上限 10；直接构造卡值、不经解码）时 DOM 行数有界、滚动后窗口变化、
 * 聚焦行不被卸载（输入仍写进正确 record）、加行自动滚到新行、筛选后滚动位置夹取。
 *
 * jsdom 没有布局：视口高度 / scrollHeight 用 defineProperty 打桩；窗口几何本身由
 * ./gridWindow.test.ts 的纯函数测试兜住。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GridView } from "./GridView";
import { createDataTableValue } from "./initValues";
import type { DataTableCardValue } from "../../../core/dataTableCard/value";
import type { BitableField, BitableRecord } from "../../../core/bitable/types";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CARD_CSS = readFileSync(path.join(HERE, "..", "dataTableCard.css"), "utf8");

const FIELD_COUNT = 10;
const ROW_COUNT = 200;
const ROW_HEIGHT = 40;

/** 生成 200 行 × 20 文本字段（只测虚拟化渲染抗压；纯值不走 ops/解码，所以能超过产品上限 10）。 */
function bigValue(rowCount = ROW_COUNT): DataTableCardValue {
  const base = createDataTableValue("grid");
  const created = "2026-01-01T00:00:00.000Z";
  const fields: BitableField[] = [
    { ...base.fields[0], name: "标题" },
    ...Array.from({ length: FIELD_COUNT - 1 }, (_, index) => ({
      id: "f-" + (index + 1),
      name: "字段 " + (index + 2),
      type: "text" as const,
    })),
  ];
  const records: BitableRecord[] = Array.from({ length: rowCount }, (_, row) => ({
    id: "r-" + row,
    values: Object.fromEntries(fields.map((field, column) => [field.id, "R" + row + "C" + column])),
    createdAt: created,
    updatedAt: created,
  }));
  return { ...base, fields, records };
}

function stubBox(el: HTMLElement, metrics: { height: number; scrollHeight: () => number }): void {
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => metrics.height });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => metrics.scrollHeight() });
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const render = (node: JSX.Element): HTMLElement => {
  act(() => { root.render(node); });
  return host;
};

const rows = (el: ParentNode): HTMLTableRowElement[] => [...el.querySelectorAll<HTMLTableRowElement>("tbody tr[data-row-index]")];
const rowIndexes = (el: ParentNode): number[] => rows(el).map((row) => Number(row.dataset.rowIndex));
const tablewrap = (el: ParentNode): HTMLElement => el.querySelector<HTMLElement>(".lake-data-table__tablewrap")!;

const typeInto = (input: HTMLInputElement, text: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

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
  vi.unstubAllGlobals();
});

describe("表格大卡：DOM 行数有界", () => {
  it("200 行 × 10 字段：首帧只渲染窗口行（jsdom 视口 0 ⇒ fallback 10 行 + 6 overscan）", () => {
    const el = render(createElement(GridView, { value: bigValue(), mode: "edit" }));
    expect(el.querySelectorAll("tbody tr[data-record-id]")).toHaveLength(16);
    expect(el.querySelectorAll('tbody tr[data-record-id="r-0"]')).toHaveLength(1);
    expect(el.querySelectorAll('tbody tr[data-record-id="r-199"]')).toHaveLength(0);

    const tbody = el.querySelector("tbody")!;
    expect(tbody.getAttribute("data-record-count")).toBe("200");
    expect(tbody.getAttribute("data-virtual-row-count")).toBe("16");
    // 行号 = 结果集绝对索引（不是窗口内序号）。
    expect(rows(el)[0].querySelector(".lake-data-table__rownum-text")?.textContent).toBe("1");
    expect(rows(el)[15].querySelector(".lake-data-table__rownum-text")?.textContent).toBe("16");
  });

  it("滚动 4000px（视口 400）：窗口移动到 94..115，DOM 行数 = 视口行 + 2×overscan", () => {
    const el = render(createElement(GridView, { value: bigValue(), mode: "edit" }));
    const wrap = tablewrap(el);
    stubBox(wrap, { height: 400, scrollHeight: () => 200 * ROW_HEIGHT });
    act(() => {
      wrap.scrollTop = 4000;
      wrap.dispatchEvent(new Event("scroll"));
    });

    const indexes = rowIndexes(el);
    expect(indexes[0]).toBe(94);
    expect(indexes).toHaveLength(10 + 12);
    expect(indexes).not.toContain(0);
    expect(rows(el)[0].querySelector(".lake-data-table__rownum-text")?.textContent).toBe("95");
    expect(el.querySelectorAll("tbody tr.lake-data-table__grid-spacer")).toHaveLength(2);
    // 继续滚到 4020（仍在同一窗口内）不改变行集合。
    act(() => {
      wrap.scrollTop = 4020;
      wrap.dispatchEvent(new Event("scroll"));
    });
    expect(rowIndexes(el)).toEqual(indexes);
  });

  it("聚焦行滚出窗口后仍保留（pin），输入仍写进正确 record", () => {
    const onCellChange = vi.fn();
    const el = render(createElement(GridView, { value: bigValue(), mode: "edit", onCellChange }));
    const wrap = tablewrap(el);
    stubBox(wrap, { height: 400, scrollHeight: () => 200 * ROW_HEIGHT });

    const firstInput = el.querySelector<HTMLInputElement>('tr[data-record-id="r-0"] .lake-data-table__input')!;
    act(() => { firstInput.focus(); });

    act(() => {
      wrap.scrollTop = 7600;
      wrap.dispatchEvent(new Event("scroll"));
    });

    const indexes = rowIndexes(el);
    expect(indexes).toContain(0);
    expect(indexes).toContain(184);
    expect(firstInput.isConnected).toBe(true);
    expect(el.querySelector('tr[data-record-id="r-0"] .lake-data-table__input')).toBe(firstInput);

    typeInto(firstInput, "焦点行仍在");
    expect(onCellChange).toHaveBeenCalledTimes(1);
    expect(onCellChange).toHaveBeenCalledWith("r-0", expect.any(String), "焦点行仍在");
  });

  it("落盘后重渲染（同 record id）不换 input DOM，焦点不丢、值更新", () => {
    const initial = bigValue(3);
    const onCellChange = vi.fn();
    const el = render(createElement(GridView, { value: initial, mode: "edit", onCellChange }));
    const firstInput = el.querySelector<HTMLInputElement>('tr[data-record-id="r-0"] .lake-data-table__input')!;
    act(() => { firstInput.focus(); });
    typeInto(firstInput, "改后的值");
    expect(onCellChange).toHaveBeenCalledTimes(1);

    // 模拟 300ms 后父层把新值写回 records（同 id / 同 key）：行组件重渲染，但 input 必须是同一个 DOM。
    const fieldId = initial.fields[0].id;
    const next = {
      ...initial,
      records: initial.records.map((record, index) => (
        index === 0 ? { ...record, values: { ...record.values, [fieldId]: "改后的值" } } : record
      )),
    };
    render(createElement(GridView, { value: next, mode: "edit", onCellChange }));
    const after = el.querySelector<HTMLInputElement>('tr[data-record-id="r-0"] .lake-data-table__input')!;
    expect(after).toBe(firstInput);
    expect(after.isConnected).toBe(true);
    expect(document.activeElement).toBe(firstInput);
    expect(after.value).toBe("改后的值");
  });

  it("加行：结果集变长后自动滚到末尾（新行在窗口内）", () => {
    const initial = bigValue();
    const el = render(createElement(GridView, { value: initial, mode: "edit" }));
    const wrap = tablewrap(el);
    let scrollHeight = 200 * ROW_HEIGHT;
    stubBox(wrap, { height: 400, scrollHeight: () => scrollHeight });
    act(() => { wrap.dispatchEvent(new Event("scroll")); });

    scrollHeight = 201 * ROW_HEIGHT;
    render(createElement(GridView, { value: bigValue(201), mode: "edit" }));

    expect(wrap.scrollTop).toBe(scrollHeight - 400);
    const indexes = rowIndexes(el);
    expect(indexes).toContain(200);
    // 贴底时窗口被结果集截断，只渲染最后 16 行（201 - 185）。
    expect(indexes[0]).toBe(185);
    expect(indexes).toHaveLength(16);
  });

  it("筛选后结果集变短：scrollTop 夹回合法区间，窗口按新长度重算", () => {
    const el = render(createElement(GridView, { value: bigValue(), mode: "edit" }));
    const wrap = tablewrap(el);
    let scrollHeight = 200 * ROW_HEIGHT;
    stubBox(wrap, { height: 400, scrollHeight: () => scrollHeight });
    act(() => {
      wrap.scrollTop = 7600;
      wrap.dispatchEvent(new Event("scroll"));
    });
    expect(rowIndexes(el)[0]).toBe(184);

    scrollHeight = 20 * ROW_HEIGHT;
    render(createElement(GridView, { value: bigValue(20), mode: "edit" }));
    expect(wrap.scrollTop).toBe(scrollHeight - 400);
    const indexes = rowIndexes(el);
    expect(indexes[0]).toBe(4);
    expect(indexes[indexes.length - 1]).toBe(19);
    expect(el.querySelectorAll("tbody tr[data-record-id]").length).toBeLessThanOrEqual(20);
  });

  it("清除筛选（20 → 200，旧 id 是前缀）不误判成加行：不跳末尾，保持/夹取", () => {
    const el = render(createElement(GridView, { value: bigValue(20), mode: "edit" }));
    const wrap = tablewrap(el);
    let scrollHeight = 20 * ROW_HEIGHT;
    stubBox(wrap, { height: 400, scrollHeight: () => scrollHeight });
    act(() => {
      wrap.scrollTop = 400;
      wrap.dispatchEvent(new Event("scroll"));
    });
    expect(rowIndexes(el)[0]).toBe(4);

    scrollHeight = 200 * ROW_HEIGHT;
    render(createElement(GridView, { value: bigValue(200), mode: "edit" }));
    // 长度 +180 ⇒ 不是尾部追加：滚动位置保持 400（未跳到 7600）。
    expect(wrap.scrollTop).toBe(400);
    const indexes = rowIndexes(el);
    expect(indexes[0]).toBe(4);
    expect(indexes).not.toContain(199);
  });
});

describe("滚动容器几何：桌面 60vh / 移动端 50vh + 固定行高", () => {
  it("桌面 tablewrap 有 60vh 上限与行高变量（spacer 精确计算的前提）", () => {
    expect(CARD_CSS).toMatch(/\.lake-data-table__tablewrap \{[^}]*--lake-data-table-row-h: 40px;/);
    expect(CARD_CSS).toMatch(/\.lake-data-table__tablewrap \{[^}]*max-height: 60vh;/);
    expect(CARD_CSS).toMatch(/\.lake-data-table__tablewrap \{[^}]*overflow: auto;/);
    expect(CARD_CSS).toMatch(/\.lake-data-table__table thead th \{[^}]*position: sticky;/);
    expect(CARD_CSS).toMatch(/\.lake-data-table__table tbody tr\[data-row-index\] \{[^}]*height: var\(--lake-data-table-row-h\);/);
  });

  it("移动端沿用 50vh，并把行高抬到 44（触控控件同档）", () => {
    const mobileWrap = /body\.lake-mobile \.lake-data-table__tablewrap \{([^}]*)\}/.exec(CARD_CSS)?.[1] ?? "";
    expect(mobileWrap).toContain("--lake-data-table-row-h: 44px;");
    expect(mobileWrap).toContain("max-height: 50vh;");
    expect(mobileWrap).toContain("overflow-y: auto;");
  });
});
