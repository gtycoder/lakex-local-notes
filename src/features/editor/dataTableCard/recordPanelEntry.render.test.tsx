// @vitest-environment jsdom
/**
 * 画册 / 看板「记录面板」入口护栏（261209）：
 * - 编辑态点卡片主体 = onOpenRecord；封面（预览）/ 看板分组下拉（改分组）各自 stopPropagation；
 * - 阅读态（桌面 viewer / 移动端只读）不渲染任何可点入口，点卡片不打开面板。
 *
 * 表格视图没有该入口（仍是内联编辑），由 GridView 自身测试与"只传回调也不渲染"保证。
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataTableCardValue } from "../../../core/dataTableCard/value";
import { GalleryView } from "./GalleryView";
import { KanbanView } from "./KanbanView";

const HOST = "note-host";
const FILE = "1700000000000_abcdef12.png";

function fixture(): DataTableCardValue {
  return {
    version: 1,
    tableId: "tbl-entry",
    name: "项目数据",
    fields: [
      { id: "f-name", name: "任务", type: "text" },
      { id: "f-status", name: "状态", type: "select", options: [{ id: "o1", name: "进行中" }, { id: "o2", name: "已完成" }] },
      { id: "f-file", name: "封面", type: "attachment" },
    ],
    records: [
      {
        id: "r1",
        values: {
          "f-name": "写方案",
          "f-status": "o1",
          "f-file": [{ filename: FILE, url: "http://127.0.0.1:19877/" + HOST + "/" + FILE, name: "方案.png", size: 10 }],
        },
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
      { id: "r2", values: { "f-name": "复盘" }, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" },
    ],
    views: [{ id: "v-gallery", name: "画册", type: "gallery", galleryCoverFieldId: "f-file" }],
    activeViewId: "v-gallery",
  };
}

function kanbanValue(): DataTableCardValue {
  const base = fixture();
  return {
    ...base,
    views: [{ id: "v-kanban", name: "看板", type: "kanban", kanbanGroupFieldId: "f-status" }],
    activeViewId: "v-kanban",
  };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const render = (node: JSX.Element): HTMLElement => {
  act(() => { root.render(node); });
  return host;
};

const galleryCard = (recordId: string): HTMLElement =>
  host.querySelector<HTMLElement>('article[data-record-id="' + recordId + '"]')!;
const kanbanCard = (recordId: string): HTMLElement =>
  host.querySelector<HTMLElement>('article[data-record-id="' + recordId + '"]')!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  document.body.classList.remove("lake-mobile");
});

describe("画册：编辑态卡片主体打开记录面板", () => {
  it("点卡片主体 → onOpenRecord(recordId)；有 button 语义与可聚焦", () => {
    const onOpenRecord = vi.fn();
    render(createElement(GalleryView, { value: fixture(), mode: "edit", noteId: HOST, onOpenRecord }));
    const card = galleryCard("r1");
    expect(card.getAttribute("role")).toBe("button");
    expect(card.tabIndex).toBe(0);
    act(() => { card.click(); });
    expect(onOpenRecord).toHaveBeenCalledWith("r1");
  });

  it("点封面 = 只预览原图，不打开记录面板（封面按钮仍单独）", () => {
    const onOpenRecord = vi.fn();
    render(createElement(GalleryView, { value: fixture(), mode: "edit", noteId: HOST, onOpenRecord }));
    const cover = galleryCard("r1").querySelector<HTMLImageElement>(".lake-data-table__gallery-cover")!;
    act(() => { cover.click(); });
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("键盘 Enter / Space 打开（封面按键不冒泡到卡片）", () => {
    const onOpenRecord = vi.fn();
    render(createElement(GalleryView, { value: fixture(), mode: "edit", noteId: HOST, onOpenRecord }));
    act(() => {
      galleryCard("r2").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onOpenRecord).toHaveBeenCalledWith("r2");

    onOpenRecord.mockClear();
    const cover = galleryCard("r1").querySelector<HTMLImageElement>(".lake-data-table__gallery-cover")!;
    act(() => {
      cover.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("阅读态不渲染面板入口：卡片没有 button 语义、点击不打开面板", () => {
    const onOpenRecord = vi.fn();
    render(createElement(GalleryView, { value: fixture(), mode: "view", noteId: HOST, onOpenRecord }));
    const card = galleryCard("r1");
    expect(card.getAttribute("role")).not.toBe("button");
    expect(card.tabIndex).toBe(-1);
    act(() => { card.click(); });
    expect(onOpenRecord).not.toHaveBeenCalled();
  });
});

describe("看板：编辑态卡片主体打开记录面板，分组下拉仍改分组", () => {
  it("点卡片主体 → onOpenRecord；点分组下拉不打开面板", () => {
    const onOpenRecord = vi.fn();
    const onCellChange = vi.fn();
    const onFlush = vi.fn();
    render(createElement(KanbanView, {
      value: kanbanValue(),
      mode: "edit",
      noteId: HOST,
      onOpenRecord,
      onCellChange,
      onFlush,
    }));
    const card = kanbanCard("r2");
    expect(card.getAttribute("role")).toBe("button");
    act(() => { card.querySelector<HTMLElement>(".lake-data-table__kanban-title")!.click(); });
    expect(onOpenRecord).toHaveBeenCalledWith("r2");

    onOpenRecord.mockClear();
    const card2 = kanbanCard("r1");
    const select = card2.querySelector<HTMLSelectElement>("select")!;
    act(() => { select.click(); });
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("改分组仍写 onCellChange + onFlush（不因面板入口丢原行为）", () => {
    const onOpenRecord = vi.fn();
    const onCellChange = vi.fn();
    const onFlush = vi.fn();
    render(createElement(KanbanView, {
      value: kanbanValue(),
      mode: "edit",
      noteId: HOST,
      onOpenRecord,
      onCellChange,
      onFlush,
    }));
    const select = kanbanCard("r1").querySelector<HTMLSelectElement>("select")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    act(() => {
      setter.call(select, "o2");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onCellChange).toHaveBeenCalledWith("r1", "f-status", "o2");
    expect(onFlush).toHaveBeenCalledTimes(1);
  });

  it("封面点击只预览，不打开记录面板", () => {
    const onOpenRecord = vi.fn();
    render(createElement(KanbanView, { value: kanbanValue(), mode: "edit", noteId: HOST, onOpenRecord }));
    const cover = kanbanCard("r1").querySelector<HTMLImageElement>(".lake-data-table__kanban-cover")!;
    act(() => { cover.click(); });
    expect(onOpenRecord).not.toHaveBeenCalled();
  });

  it("阅读态不渲染面板入口：没有 button 语义、点击不打开", () => {
    const onOpenRecord = vi.fn();
    render(createElement(KanbanView, { value: kanbanValue(), mode: "view", noteId: HOST, onOpenRecord }));
    const card = kanbanCard("r1");
    expect(card.getAttribute("role")).not.toBe("button");
    expect(card.tabIndex).toBe(-1);
    act(() => { card.click(); });
    expect(onOpenRecord).not.toHaveBeenCalled();
  });
});
