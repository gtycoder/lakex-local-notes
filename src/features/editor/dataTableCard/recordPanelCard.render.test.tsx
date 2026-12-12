// @vitest-environment jsdom
/**
 * 画册卡「记录面板」接线护栏（261209）：
 * 通过内核真正的编辑入口（dataTableGalleryCardConfig.editorComponent）验证 ——
 * 打开面板不写值、面板内改字段走父层 applyDraft 的 300ms 防抖、关闭（按钮 / Esc / 点外）
 * 先把防抖窗口 flush 成一次 updateCardValue；移动端（body.lake-mobile）同样走这条路径。
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataTableCardValue } from "../../../core/dataTableCard/value";
import { dataTableGalleryCardConfig, DATA_TABLE_COMMIT_DEBOUNCE_MS } from "../dataTableCard";

const HOST = "note-host";
const FILE = "1700000000000_abcdef12.png";

function fixture(): DataTableCardValue {
  return {
    version: 1,
    tableId: "tbl-card-integration",
    name: "项目数据",
    fields: [
      { id: "f-name", name: "任务", type: "text" },
      { id: "f-num", name: "工时", type: "number" },
      { id: "f-file", name: "封面", type: "attachment" },
    ],
    records: [
      {
        id: "r1",
        values: {
          "f-name": "写方案",
          "f-num": 3,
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

const GalleryEditor = dataTableGalleryCardConfig.editorComponent as unknown as (props: {
  cardValue: unknown;
  updateCardValue: (value: DataTableCardValue) => void;
}) => JSX.Element;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const render = (updateCardValue: (value: DataTableCardValue) => void): HTMLElement => {
  act(() => {
    root.render(createElement(GalleryEditor, { cardValue: fixture(), updateCardValue }));
  });
  return host;
};

const card = (recordId: string): HTMLElement =>
  host.querySelector<HTMLElement>('article[data-record-id="' + recordId + '"]')!;
const panel = (): HTMLElement => document.querySelector<HTMLElement>(".lake-data-table__record-panel")!;
const titleInput = (): HTMLInputElement => panel().querySelector<HTMLInputElement>('input[aria-label="任务"]')!;

const openPanel = (recordId = "r1") => {
  act(() => { card(recordId).click(); });
  expect(panel()).toBeTruthy();
};

const typeInto = (input: HTMLInputElement, text: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const lastWritten = (updateCardValue: ReturnType<typeof vi.fn>): DataTableCardValue =>
  updateCardValue.mock.calls[updateCardValue.mock.calls.length - 1][0] as DataTableCardValue;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  document.body.classList.remove("lake-mobile");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("画册卡：打开记录面板", () => {
  it("点卡片打开面板不写卡值；同一时刻只有一个面板", () => {
    const updateCardValue = vi.fn();
    render(updateCardValue);
    openPanel("r1");
    expect(document.querySelectorAll(".lake-data-table__record-panel")).toHaveLength(1);
    expect(updateCardValue).not.toHaveBeenCalled();

    // 点另一张卡 = 换记录（仍只有一个面板，输入框显示新记录）
    act(() => { card("r2").click(); });
    expect(document.querySelectorAll(".lake-data-table__record-panel")).toHaveLength(1);
    expect(titleInput().value).toBe("复盘");
  });

  it("面板内改文本：300ms 防抖后写成一次 updateCardValue（正确 record）", () => {
    const updateCardValue = vi.fn();
    render(updateCardValue);
    openPanel("r1");
    typeInto(titleInput(), "写方案 v2");
    expect(updateCardValue).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(DATA_TABLE_COMMIT_DEBOUNCE_MS); });
    expect(updateCardValue).toHaveBeenCalledTimes(1);
    const record = lastWritten(updateCardValue).records.find((item) => item.id === "r1")!;
    expect(record.values["f-name"]).toBe("写方案 v2");
    // 另一条记录不受影响。
    expect(lastWritten(updateCardValue).records.find((item) => item.id === "r2")!.values["f-name"]).toBe("复盘");
  });

  it("改数字同样写进正确字段", () => {
    const updateCardValue = vi.fn();
    render(updateCardValue);
    openPanel("r1");
    typeInto(panel().querySelector<HTMLInputElement>('input[aria-label="工时"]')!, "8");
    act(() => { vi.advanceTimersByTime(DATA_TABLE_COMMIT_DEBOUNCE_MS); });
    expect(lastWritten(updateCardValue).records[0].values["f-num"]).toBe(8);
  });

  it("关闭按钮在防抖窗口内：先 flush 出最新值，再卸载面板", () => {
    const updateCardValue = vi.fn();
    render(updateCardValue);
    openPanel("r1");
    typeInto(titleInput(), "马上关闭也要落盘");
    act(() => { panel().querySelector<HTMLButtonElement>('button[aria-label="关闭记录面板"]')!.click(); });
    expect(document.querySelector(".lake-data-table__record-panel")).toBeNull();
    expect(updateCardValue).toHaveBeenCalledTimes(1);
    expect(lastWritten(updateCardValue).records[0].values["f-name"]).toBe("马上关闭也要落盘");
  });

  it("Esc / 点外关闭同样 flush 防抖窗口", () => {
    const updateCardValue = vi.fn();
    render(updateCardValue);
    openPanel("r1");
    typeInto(titleInput(), "esc 关闭");
    act(() => {
      titleInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector(".lake-data-table__record-panel")).toBeNull();
    expect(lastWritten(updateCardValue).records[0].values["f-name"]).toBe("esc 关闭");

    updateCardValue.mockClear();
    openPanel("r1");
    typeInto(titleInput(), "点外关闭");
    act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(document.querySelector(".lake-data-table__record-panel")).toBeNull();
    expect(lastWritten(updateCardValue).records[0].values["f-name"]).toBe("点外关闭");
  });

  it("面板内输入不触发卡外壳（内核快捷键边界）：按键不冒泡到 document", () => {
    const updateCardValue = vi.fn();
    render(updateCardValue);
    openPanel("r1");
    const spy = vi.fn();
    document.addEventListener("keydown", spy);
    act(() => {
      titleInput().dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }));
    });
    document.removeEventListener("keydown", spy);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("画册卡：移动端编辑态", () => {
  it("body.lake-mobile 下仍是可编辑的底部 Sheet：改字段后防抖落盘", () => {
    document.body.classList.add("lake-mobile");
    const updateCardValue = vi.fn();
    render(updateCardValue);
    openPanel("r1");
    expect(panel().dataset.mobile).toBe("true");
    expect(document.querySelector(".lake-data-table__record-scrim")).toBeTruthy();
    typeInto(titleInput(), "手机改记录");
    act(() => { vi.advanceTimersByTime(DATA_TABLE_COMMIT_DEBOUNCE_MS); });
    expect(lastWritten(updateCardValue).records[0].values["f-name"]).toBe("手机改记录");
  });
});
