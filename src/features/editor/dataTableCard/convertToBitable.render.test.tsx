// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { ViewBar } from "./ViewBar.js";
import { ConvertToBitableDialog } from "./ConvertToBitableDialog.js";

const HOST = "note-host";
const FILE = "1700000000000_abcdef12.png";

function fixture(patch: Partial<DataTableCardValue> = {}): DataTableCardValue {
  const value: DataTableCardValue = {
    version: 1,
    tableId: "tbl-demo",
    name: "项目数据",
    fields: [
      { id: "f-name", name: "任务", type: "text" },
      { id: "f-num", name: "工时", type: "number" },
      { id: "f-status", name: "状态", type: "select", options: [{ id: "o1", name: "进行中" }] },
      { id: "f-file", name: "附件", type: "attachment" },
    ],
    records: [
      {
        id: "r1",
        values: { "f-name": "写方案", "f-num": 3, "f-file": [{ filename: FILE, url: "http://127.0.0.1:19877/" + HOST + "/" + FILE, name: "方案.png", size: 10 }] },
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
      { id: "r2", values: { "f-name": "复盘" }, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" },
      { id: "r3", values: {}, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" },
    ],
    views: [
      { id: "v-grid", name: "表格", type: "grid", rowHeight: "low" },
      { id: "v-kanban", name: "看板", type: "kanban", kanbanGroupFieldId: "f-status" },
    ],
    activeViewId: "v-grid",
    ...patch,
  };
  return value;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
const hadShow = "showModal" in proto, hadClose = "close" in proto;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(proto, "showModal", {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); }),
  });
  Object.defineProperty(proto, "close", {
    configurable: true,
    value: vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); }),
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  if (!hadShow) delete proto["showModal"];
  if (!hadClose) delete proto["close"];
});

const buttonByText = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes(text));

describe("数据表卡 ViewBar：转为多维表入口", () => {
  it("编辑态有回调时出现入口，点击只发出回调（不自己弹框/写值）", () => {
    const onConvert = vi.fn();
    act(() => root.render(createElement(ViewBar, { value: fixture(), mode: "edit", onPatchViewConfig: () => true, onConvertToBitable: onConvert })));
    const button = buttonByText("转为多维表")!;
    expect(button).toBeTruthy();
    expect(button.title).toContain("不再受卡值上限约束");
    act(() => { button.click(); });
    expect(onConvert).toHaveBeenCalledTimes(1);
  });

  it("只读态不渲染入口（移动端只读 / 桌面阅读态没有转换动作）", () => {
    act(() => root.render(createElement(ViewBar, { value: fixture(), mode: "view", onConvertToBitable: () => {} })));
    expect(buttonByText("转为多维表")).toBeUndefined();
  });

  it("编辑态没传回调也不渲染入口（避免出现点了没反应的按钮）", () => {
    act(() => root.render(createElement(ViewBar, { value: fixture(), mode: "edit", onPatchViewConfig: () => true })));
    expect(buttonByText("转为多维表")).toBeUndefined();
  });
});

describe("ConvertToBitableDialog", () => {
  const renderDialog = (overrides: Partial<Parameters<typeof ConvertToBitableDialog>[0]> = {}) => {
    const props = {
      value: fixture(),
      hostTitle: "宿主文档",
      busy: false,
      error: null,
      keptNoteId: null,
      keptTitle: null,
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
      ...overrides,
    };
    act(() => root.render(createElement(ConvertToBitableDialog, props)));
    return props;
  };

  it("展示数据规模、标题、副本位置与附件口径；确认/取消各走一个回调", () => {
    const props = renderDialog();
    const text = document.body.textContent ?? "";
    expect(text).toContain("3 行 / 4 个字段 / 2 个视图");
    expect(text).toContain("《项目数据》");
    expect(text).toContain("与《宿主文档》同一目录");
    expect(text).toContain("将把 1 个附件复制到新文档");
    act(() => { buttonByText("转换")!.click(); });
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
    act(() => { buttonByText("取消")!.click(); });
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it("字段触顶时强调「转换后不再受卡值上限约束」", () => {
    // 261209 只限行/字段：用 21 个字段触发 caps（字节不再触发）。
    const value = fixture();
    value.fields = [
      ...value.fields,
      ...Array.from({ length: 21 - value.fields.length }, (_, index) => ({ id: "f-extra-" + index, name: "额外" + index, type: "text" })),
    ];
    renderDialog({ value });
    expect(document.body.textContent).toContain("转换后不再受卡值上限约束");
  });

  it("不可迁移附件：明确说明并停用确认，原卡与引用保持原样", () => {
    const value = fixture();
    value.records[0].values["f-file"] = [{ filename: "远端.png", url: "https://example.com/a.png", name: "远端.png", size: 1 }];
    const props = renderDialog({ value });
    const text = document.body.textContent ?? "";
    expect(text).toContain("无法随转换迁移");
    expect(text).toContain("原卡与附件引用保持原样");
    const confirm = buttonByText("转换") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    act(() => { confirm.click(); });
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it("执行中禁用两个按钮并显示进度；错误就地展示", () => {
    renderDialog({ busy: true, error: "写入多维表文档失败：磁盘已满；原卡未改动" });
    const confirm = buttonByText("正在转换") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect((buttonByText("取消") as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("磁盘已满");
  });

  it("替换失败保留新文档时停用确认，按钮变「关闭」，避免重复创建", () => {
    renderDialog({ keptNoteId: "new-bit", keptTitle: "项目数据" });
    expect(buttonByText("关闭")).toBeTruthy();
    expect((buttonByText("转换") as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).toContain("已创建并写入数据");
  });
});
