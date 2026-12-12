// @vitest-environment jsdom
/**
 * 画册 / 看板「记录面板」render 护栏（261209）：
 * 主字段标题 + 其余字段复用 cells 控件（文本/数字/单选/日期/附件增删）、"+ 字段" 走现有加字段回调、
 * 关闭（按钮 / Esc / 点外）先 flush、面板内按键不冒泡到外层、移动端形态可编辑。
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataTableCardValue } from "../../../core/dataTableCard/value";
import { RecordPanel, type RecordPanelCallbacks } from "./RecordPanel";
// 预热懒加载模块（记录面板的附件字段）：测试里直接静态 import，让 Suspense 在微任务内就拿到组件。
import "./RecordAttachmentField";

const HOST = "note-host";
const FILE = "1700000000000_abcdef12.png";

function fixture(): DataTableCardValue {
  return {
    version: 1,
    tableId: "tbl-record-panel",
    name: "项目数据",
    fields: [
      { id: "f-name", name: "任务", type: "text" },
      { id: "f-num", name: "工时", type: "number" },
      { id: "f-status", name: "状态", type: "select", options: [{ id: "o1", name: "进行中" }, { id: "o2", name: "完成" }] },
      { id: "f-date", name: "截止", type: "date" },
      { id: "f-file", name: "附件", type: "attachment" },
    ],
    records: [
      {
        id: "r1",
        values: {
          "f-name": "写方案",
          "f-num": 3,
          "f-status": "o1",
          "f-date": "2026-12-10",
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

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const panel = (): HTMLElement => document.querySelector<HTMLElement>(".lake-data-table__record-panel")!;
const row = (fieldId: string): HTMLElement => panel().querySelector<HTMLElement>(`[data-field-id="${fieldId}"]`)!;
/** 桌面记录详情复用多维表 CellEditor：文本/数字都是 .bt-cell-input（没有 aria-label）。 */
const cellInput = (fieldId: string): HTMLInputElement => row(fieldId).querySelector<HTMLInputElement>("input.bt-cell-input")!;
/** 移动端 Sheet 仍用本卡原有控件（带 aria-label）。 */
const inputByLabel = (label: string): HTMLInputElement => panel().querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!;

const render = (props: {
  value?: DataTableCardValue;
  recordOrder?: readonly string[];
  recordId?: string;
  mobile?: boolean;
  callbacks?: Partial<RecordPanelCallbacks>;
  onClose?: () => void;
}) => {
  const callbacks: RecordPanelCallbacks = {
    onCellChange: vi.fn(),
    onFlush: vi.fn(),
    onCompositionStart: vi.fn(),
    onCompositionEnd: vi.fn(),
    onAddFiles: vi.fn(),
    onPickFiles: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onAddField: vi.fn(),
    onOpenRecord: vi.fn(),
    ...props.callbacks,
  };
  const onClose = props.onClose ?? vi.fn();
  act(() => {
    root.render(createElement(RecordPanel, {
      value: props.value ?? fixture(),
      ...(props.recordOrder ? { recordOrder: props.recordOrder } : {}),
      recordId: props.recordId ?? "r1",
      noteId: HOST,
      mobile: props.mobile ?? false,
      callbacks,
      onClose,
    }));
  });
  return { callbacks, onClose };
};

/** 等 Suspense 里的懒加载附件字段落地（只刷微任务，不动 fake timers）。 */
const flushLazy = async (): Promise<void> => {
  for (let attempt = 0; attempt < 20 && !panel().querySelector(".bt-cell-input, .bt-option-trigger"); attempt += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
};

const typeInto = (input: HTMLInputElement, text: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // 懒加载的多维表附件字段（展开面板定位）用 ResizeObserver；jsdom 没有。
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  document.body.classList.remove("lake-mobile");
  vi.restoreAllMocks();
});

describe("记录面板：内容与字段编辑", () => {
  it("桌面：标题 = 主字段文本，所有字段按「类型图标 + 字段名」列出（对齐多维表记录抽屉）", async () => {
    render({});
    await flushLazy();
    const heading = panel().querySelector(".lake-data-table__record-heading");
    expect(heading?.textContent).toBe("写方案");
    // 主字段也是一个普通字段行（不再是独立的标题输入框）
    const labels = [...panel().querySelectorAll(".lake-data-table__record-label")].map((node) => node.textContent ?? "");
    for (const label of ["任务", "工时", "状态", "截止", "附件"]) {
      expect(labels.some((text) => text.includes(label))).toBe(true);
    }
    expect(panel().querySelectorAll(".lake-data-table__record-label svg").length).toBeGreaterThan(0);
    expect(cellInput("f-name").value).toBe("写方案");
    expect(cellInput("f-num").value).toBe("3");
    expect(row("f-status").querySelector(".bt-option-trigger")).toBeTruthy();
    expect(row("f-date").querySelector(".bt-date-trigger")).toBeTruthy();
  });

  it("上一条 / 下一条：按当前视图的可见顺序（筛选/排序后）导航", async () => {
    const { callbacks } = render({ recordId: "r2", recordOrder: ["r2", "r1"] });
    await flushLazy();
    const prev = panel().querySelector<HTMLButtonElement>('button[aria-label="上一条记录"]')!;
    const next = panel().querySelector<HTMLButtonElement>('button[aria-label="下一条记录"]')!;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    act(() => { next.click(); });
    expect(callbacks.onOpenRecord).toHaveBeenCalledWith("r1");
  });

  it("上一条 / 下一条：按卡内记录顺序导航（首条禁用上一条、末条禁用下一条）", () => {
    const { callbacks } = render({});
    const prev = panel().querySelector<HTMLButtonElement>('button[aria-label="上一条记录"]')!;
    const next = panel().querySelector<HTMLButtonElement>('button[aria-label="下一条记录"]')!;
    expect(prev.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    act(() => { next.click(); });
    expect(callbacks.onOpenRecord).toHaveBeenCalledWith("r2");
  });

  it("改文本 / 数字 / 单选 / 日期都带正确的 record + field（CellEditor 写回，面板不自己写卡值）", async () => {
    const { callbacks } = render({});
    await flushLazy();
    typeInto(cellInput("f-name"), "写方案 v2");
    expect(callbacks.onCellChange).toHaveBeenLastCalledWith("r1", "f-name", "写方案 v2");

    typeInto(cellInput("f-num"), "8");
    expect(callbacks.onCellChange).toHaveBeenLastCalledWith("r1", "f-num", 8);

    // 单选 = 多维表 OptionPicker（点触发器 → 选项列表）
    act(() => { row("f-status").querySelector<HTMLButtonElement>(".bt-option-trigger")!.click(); });
    const option = [...document.querySelectorAll<HTMLButtonElement>(".bt-option-item")].find((node) => node.textContent?.includes("完成"))!;
    act(() => { option.click(); });
    expect(callbacks.onCellChange).toHaveBeenLastCalledWith("r1", "f-status", "o2");

    // 日期 = 共享 CalendarPanel：点 12 号
    act(() => { row("f-date").querySelector<HTMLButtonElement>(".bt-date-trigger")!.click(); });
    const day = [...document.querySelectorAll<HTMLButtonElement>(".ln-calendar__day")].find((node) => node.textContent === "12")!;
    act(() => { day.click(); });
    expect(callbacks.onCellChange).toHaveBeenLastCalledWith("r1", "f-date", "2026-12-12");
  });

  it("附件：直接复用多维表 AttachmentCell（+ / 粘贴提示 / 展开 / 缩略图），删除写回引用", async () => {
    const { callbacks } = render({});
    await flushLazy();
    const cell = panel().querySelector<HTMLElement>(".bt-attachment-cell");
    expect(cell).toBeTruthy();
    // 已有图片 = 缩略图（mixedMedia：图片走 img，不再退化成文件类型图标）
    expect(cell!.querySelector(".bt-attachment-chip img")).toBeTruthy();
    // 展开面板 = 多维表的附件面板
    act(() => { cell!.querySelector<HTMLButtonElement>(".bt-expand-btn")!.click(); });
    const expand = document.querySelector<HTMLElement>(".bt-attach-expand");
    expect(expand).toBeTruthy();
    act(() => { expand!.querySelector<HTMLButtonElement>('button[aria-label="移除 方案.png"]')!.click(); });
    expect(callbacks.onCellChange).toHaveBeenCalledWith("r1", "f-file", []);
  });

  it("附件改名写回引用：保留 filename/url（卡值形状不变）", async () => {
    const { callbacks } = render({});
    await flushLazy();
    const cell = panel().querySelector<HTMLElement>(".bt-attachment-cell")!;
    act(() => { cell.querySelector<HTMLButtonElement>(".bt-expand-btn")!.click(); });
    const expand = document.querySelector<HTMLElement>(".bt-attach-expand")!;
    act(() => { expand.querySelector<HTMLButtonElement>('button[aria-label="编辑名称 方案.png"]')!.click(); });
    const input = expand.querySelector<HTMLInputElement>('input[aria-label="附件名称"]')!;
    input.value = "新方案";
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(callbacks.onCellChange).toHaveBeenLastCalledWith("r1", "f-file", [{
      filename: FILE,
      url: "http://127.0.0.1:19877/" + HOST + "/" + FILE,
      name: "新方案.png",
      size: 10,
    }]);
  });

  it("空附件字段：给「粘贴或拖拽至此」+「+」入口（多维表同款空态）", async () => {
    render({ recordId: "r2" });
    await flushLazy();
    const cell = panel().querySelector<HTMLElement>(".bt-attachment-cell");
    expect(cell).toBeTruthy();
    expect(cell!.textContent).toContain("粘贴或拖拽至此");
    expect(cell!.querySelector(".bt-attachment-plus")).toBeTruthy();
  });

  it("「+ 字段」列出五种类型并只发出 onAddField（走父层现有加字段流程）", () => {
    const { callbacks } = render({});
    const addButton = [...panel().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("字段"))!;
    act(() => { addButton.click(); });
    const menu = panel().querySelector('[role="menu"][aria-label="选择字段类型"]')!;
    expect(menu).toBeTruthy();
    const select = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "单选")!;
    act(() => { select.click(); });
    expect(callbacks.onAddField).toHaveBeenCalledWith("select");
    expect(panel().querySelector('[role="menu"][aria-label="选择字段类型"]')).toBeNull();
  });

  it("渲染的是当前 recordId 的记录（切换记录不串值）", async () => {
    render({ recordId: "r2" });
    await flushLazy();
    expect(cellInput("f-name").value).toBe("复盘");
  });
});

describe("记录面板：关闭与事件边界", () => {
  it("关闭按钮：先 flush 再 onClose", () => {
    const { callbacks, onClose } = render({});
    act(() => { panel().querySelector<HTMLButtonElement>('button[aria-label="关闭记录面板"]')!.click(); });
    expect(callbacks.onFlush).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(vi.mocked(callbacks.onFlush!).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(onClose).mock.invocationCallOrder[0]);
  });

  it("Esc 关闭（输入框内按 Esc 也生效），同样先 flush", async () => {
    const { callbacks, onClose } = render({});
    await flushLazy();
    act(() => {
      cellInput("f-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(callbacks.onFlush).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点外关闭；点面板内部不关闭", () => {
    const { onClose } = render({});
    act(() => { panel().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();

    act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点面板内浮层（附件展开面板 / 菜单）与 dialog 不算外点，否则浮层里的按钮永远点不到", () => {
    const { onClose } = render({});
    const surface = document.createElement("div");
    surface.className = "ln-overlay-surface";
    surface.setAttribute("data-context-menu", "");
    const button = document.createElement("button");
    surface.append(button);
    document.body.append(surface);
    act(() => { button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();

    const dialog = document.createElement("dialog");
    const inner = document.createElement("button");
    dialog.append(inner);
    document.body.append(dialog);
    act(() => { inner.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    surface.remove();
    dialog.remove();
  });

  it("点画册 / 看板卡片本身不算外点（那一下负责切换记录，不闪）", () => {
    const { onClose } = render({});
    const card = document.createElement("article");
    card.className = "lake-data-table__gallery-card";
    document.body.append(card);
    act(() => { card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    card.remove();
  });

  it("面板内按键不冒泡到外层（内核快捷键边界）：根标记 data-event-boundary=card，document 收不到 keydown", async () => {
    const { onClose } = render({});
    await flushLazy();
    expect(panel().getAttribute("data-event-boundary")).toBe("card");
    const spy = vi.fn();
    document.addEventListener("keydown", spy);
    act(() => {
      cellInput("f-name").dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }));
    });
    document.removeEventListener("keydown", spy);
    expect(spy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("记录面板：移动端形态", () => {
  it("底部 Sheet：有遮罩、data-mobile 标记，字段仍可编辑并回调正确 record", () => {
    document.body.classList.add("lake-mobile");
    const { callbacks } = render({ mobile: true });
    expect(panel().dataset.mobile).toBe("true");
    expect(document.querySelector(".lake-data-table__record-scrim")).toBeTruthy();
    typeInto(inputByLabel("任务"), "手机改标题");
    expect(callbacks.onCellChange).toHaveBeenLastCalledWith("r1", "f-name", "手机改标题");
  });
});
