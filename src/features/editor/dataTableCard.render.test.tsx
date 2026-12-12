// @vitest-environment jsdom
/**
 * 「数据表」块卡 —— 组件行为护栏（P1）。
 *
 * 钉：
 *  ① 300ms 防抖 / 失焦落盘 / IME 组合期不落盘（沿用 spike 机制）；
 *  ② 撤销补丁：contentchange 后从模型节点读回卡值；
 *  ③ 五种单元格、三视图、视图切换、加/删行列、字段改名；
 *  ④ 附件增删（mock assets 层）、失败提示、每记录附件个数不设上限（261210）；
 *  ⑤ viewer 只读（零 input / button / select）；三个插入入口共用组件、初始视图不同；
 *  ⑥ 共享 initValue ⇒ 首帧重新生成 id；触顶拒绝增长并提示。
 */
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DATA_TABLE_COMMIT_DEBOUNCE_MS,
  DATA_TABLE_INITIAL_VALUE,
  DATA_TABLE_GALLERY_INITIAL_VALUE,
  DATA_TABLE_KANBAN_INITIAL_VALUE,
  createDataTableValue,
  dataTableCardConfig,
  dataTableGalleryCardConfig,
  dataTableKanbanCardConfig,
} from "./dataTableCard";
import { addFieldOfType } from "./dataTableCard/model";
// 预热字段编辑器（懒加载）：测试里静态引入，让 Suspense 在微任务内就拿到组件。
import "./dataTableCard/FieldEditorDialog";
import { DATA_TABLE_MAX_FIELDS, type DataTableCardValue } from "../../core/dataTableCard/value";
import { updateCell } from "../../core/dataTableCard/ops";

vi.mock("./dataTableAssets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dataTableAssets")>();
  return {
    ...actual,
    pickDataTableFiles: vi.fn(),
    uploadDataTableFiles: vi.fn(),
  };
});

import { pickDataTableFiles, uploadDataTableFiles } from "./dataTableAssets";

type CardProps = { editor?: unknown; cardValue?: unknown; updateCardValue?: (value: DataTableCardValue) => void };
const Editor = dataTableCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const Viewer = dataTableCardConfig.viewerComponent as unknown as ComponentType<CardProps>;
const GalleryEditor = dataTableGalleryCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const KanbanEditor = dataTableKanbanCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const KanbanViewer = dataTableKanbanCardConfig.viewerComponent as unknown as ComponentType<CardProps>;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const render = (node: JSX.Element): HTMLElement => {
  act(() => { root.render(node); });
  return host;
};

const renderInNote = (node: JSX.Element, noteId = "note-1"): HTMLElement => {
  act(() => { root.render(createElement("div", { "data-note-id": noteId }, node)); });
  return host;
};

const inputs = (el: HTMLElement): HTMLInputElement[] => [...el.querySelectorAll<HTMLInputElement>(".lake-data-table__input")];

/** 原生 setter 绕过 React 的 value tracker，再派发 input（React onChange 的真实路径）。 */
const typeInto = (input: HTMLInputElement, text: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const selectValue = (select: HTMLSelectElement, value: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

const tick = (ms: number): void => { act(() => { vi.advanceTimersByTime(ms); }); };

/** 表格视图 + 一个附件字段（附件编辑只存在于表格单元格；画册/看板只展示封面）。 */
function attachmentGridValue(): DataTableCardValue {
  return addFieldOfType(createDataTableValue("grid"), "attachment");
}

const clickButtonIn = (el: HTMLElement, selector: string, label: string): void => {
  const button = [...el.querySelectorAll<HTMLButtonElement>(selector)].find((node) => node.textContent?.includes(label));
  if (!button) throw new Error("未找到按钮：" + label + " in " + selector);
  act(() => { button.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};

/** 261210 起新增视图 = 「＋」菜单里显式选类型（菜单 portal 到 body）。 */
/** 打开字段编辑器（桌面 P0：FieldEditorModal 懒加载）。 */
const openFieldEditor = async (el: HTMLElement, fieldIndex: number | null): Promise<HTMLDialogElement> => {
  if (fieldIndex === null) clickButtonIn(el, ".lake-data-table__actions button", "字段");
  else {
    const trigger = el.querySelectorAll<HTMLButtonElement>(".lake-data-table__headtype-trigger")[fieldIndex];
    act(() => { trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const dialog = document.querySelector<HTMLDialogElement>("dialog.bt-dialog");
    if (dialog) return dialog;
    await act(async () => { await Promise.resolve(); });
  }
  throw new Error("字段编辑器没有打开");
};

const fieldNameInput = (dialog: HTMLDialogElement): HTMLInputElement => dialog.querySelector<HTMLInputElement>(".bt-field-label input.bt-input")!;
const saveFieldEditor = (dialog: HTMLDialogElement): void => {
  act(() => { dialog.querySelector<HTMLButtonElement>(".ln-dialog__actions .bt-primary")!.click(); });
};
const pickFieldType = (dialog: HTMLDialogElement, label: string): void => {
  act(() => { dialog.querySelector<HTMLButtonElement>(".bt-select-trigger")!.click(); });
  const option = [...document.querySelectorAll<HTMLButtonElement>(".bt-type-grid [role=option]")]
    .find((node) => node.textContent?.trim() === label);
  if (!option) throw new Error("没有字段类型：" + label);
  act(() => { option.click(); });
};

const createViewVia = (el: HTMLElement, label: string): void => {
  act(() => { el.querySelector<HTMLButtonElement>(".lake-data-table__viewadd")!.click(); });
  const menu = document.querySelector<HTMLElement>(".lake-data-table__viewadd-menu");
  if (!menu) throw new Error("未打开「＋ 新增视图」菜单");
  const item = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.includes(label));
  if (!item) throw new Error("菜单里没有：" + label);
  act(() => { item.click(); });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // 字段菜单 / 选项浮层走 Overlay + usePopoverPosition，jsdom 没有 ResizeObserver。
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.mocked(pickDataTableFiles).mockReset();
  vi.mocked(uploadDataTableFiles).mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("数据表卡：编辑态渲染", () => {
  it("ViewBar 只列已有视图（1 个页签）+「＋」新增入口；2×2 表格 + 行号 + 动作；挂载本身不写卡值", () => {
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: createDataTableValue("grid"), updateCardValue: onUpdate }));
    // 261210：页签 = 真实视图（grid 模板只有 1 个），不再常驻三个类型按钮
    expect(el.querySelectorAll(".lake-data-table__viewtab")).toHaveLength(1);
    expect(el.textContent).toContain("表格");
    expect(el.textContent).not.toContain("看板");
    expect(el.textContent).not.toContain("画册");
    expect(el.querySelector(".lake-data-table__viewadd")).toBeTruthy();
    // 261210：筛选/排序/转为多维表收进右侧工具组
    expect(el.querySelector(".lake-data-table__viewtools")?.textContent).toContain("筛选");
    expect(el.querySelector(".lake-data-table__viewtools")?.textContent).toContain("转为多维表");
    expect(el.querySelectorAll(".lake-data-table__rownum")).toHaveLength(2);
    expect(inputs(el)).toHaveLength(4);
    expect(el.querySelector(".lake-data-table")?.getAttribute("data-event-boundary")).toBe("card");
    expect(el.textContent).toContain("行");
    expect(el.textContent).toContain("字段");
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("共享 initValue：首帧重新生成 field/record/view id；第一次落盘写入唯一 id", () => {
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: DATA_TABLE_INITIAL_VALUE, updateCardValue: onUpdate }));
    const input = inputs(el)[0];
    typeInto(input, "第一张卡");
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(next.fields.map((field) => field.id)).not.toEqual(DATA_TABLE_INITIAL_VALUE.fields.map((field) => field.id));
    expect(next.records.map((record) => record.id)).not.toEqual(DATA_TABLE_INITIAL_VALUE.records.map((record) => record.id));
    expect(next.views.map((view) => view.id)).not.toEqual(DATA_TABLE_INITIAL_VALUE.views.map((view) => view.id));
    // 共享模板本身没有被改
    expect(DATA_TABLE_INITIAL_VALUE.records[0].values).toEqual({});
  });

  it("五种单元格：文本 / 数字 / 单选 / 日期 / 附件", () => {
    let value = createDataTableValue("grid");
    value = addFieldOfType(value, "number");
    value = addFieldOfType(value, "select");
    value = addFieldOfType(value, "date");
    value = addFieldOfType(value, "attachment");
    const el = render(createElement(Editor, { cardValue: value }));
    expect(inputs(el)).toHaveLength(8); // (text ×2 + number + date) × 2 行
    expect(el.querySelectorAll(".lake-data-table__select")).toHaveLength(2);
    expect(el.querySelectorAll(".lake-data-table__attachments")).toHaveLength(2);
    expect(el.querySelectorAll('input[type="date"]')).toHaveLength(2);
    expect(el.querySelectorAll(".lake-data-table__headname")).toHaveLength(6);
  });
});

describe("数据表卡：300ms 防抖落盘", () => {
  it("输入后 299ms 不写，300ms 写一次；写的是整份卡值（含字段/记录/视图）", () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    typeInto(inputs(el)[0], "你好");
    expect(onUpdate).not.toHaveBeenCalled();
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS - 1);
    expect(onUpdate).not.toHaveBeenCalled();
    tick(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(next.records[0].values[value.fields[0].id]).toBe("你好");
    expect(next.fields).toHaveLength(2);
    expect(next.records).toHaveLength(2);
    expect(next.views).toHaveLength(1);
    expect(next.activeViewId).toBe(value.activeViewId);
  });

  it("窗口内连续输入只写最后一版（不每键一次）", () => {
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: createDataTableValue("grid"), updateCardValue: onUpdate }));
    const input = inputs(el)[0];
    typeInto(input, "a");
    tick(100);
    typeInto(input, "ab");
    tick(100);
    typeInto(input, "abc");
    expect(onUpdate).not.toHaveBeenCalled();
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(Object.values(next.records[0].values)[0]).toBe("abc");
  });

  it("IME 组合期间不落盘（避免内核 rerender 打断候选词），compositionend 后再按 300ms 落盘", () => {
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: createDataTableValue("grid"), updateCardValue: onUpdate }));
    const input = inputs(el)[0];
    act(() => { input.dispatchEvent(new Event("compositionstart", { bubbles: true })); });
    typeInto(input, "ni");
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS * 3);
    expect(onUpdate).not.toHaveBeenCalled();
    act(() => { input.dispatchEvent(new Event("compositionend", { bubbles: true })); });
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS - 1);
    expect(onUpdate).not.toHaveBeenCalled();
    tick(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(Object.values(next.records[0].values)[0]).toBe("ni");
  });

  it("失焦立即落盘（点卡外/关标签前不等 300ms）", () => {
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: createDataTableValue("grid"), updateCardValue: onUpdate }));
    const input = inputs(el)[0];
    typeInto(input, "blur");
    act(() => { input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("加行 / 加字段 / 删行 / 删字段是离散动作：立即写一次，且保留未提交的单元格文本", async () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    typeInto(inputs(el)[0], "保留我");
    clickButtonIn(el, ".lake-data-table__actions button", "行");
    expect(onUpdate).toHaveBeenCalledTimes(1);
    let next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(next.records).toHaveLength(3);
    expect(next.records[0].values[value.fields[0].id]).toBe("保留我");

    const dialog = await openFieldEditor(el, null);
    pickFieldType(dialog, "数字");
    saveFieldEditor(dialog);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    next = onUpdate.mock.calls[1][0] as DataTableCardValue;
    expect(next.fields).toHaveLength(3);
    expect(next.fields[2].type).toBe("number");

    // 删一行 / 删一个非主字段（主字段没有删除按钮）
    const rowDel = el.querySelector<HTMLButtonElement>(".lake-data-table__row-del");
    expect(rowDel).not.toBeNull();
    act(() => { rowDel!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onUpdate).toHaveBeenCalledTimes(3);
    expect((onUpdate.mock.calls[2][0] as DataTableCardValue).records).toHaveLength(2);

    const fieldDel = el.querySelector<HTMLButtonElement>(".lake-data-table__head-del");
    expect(fieldDel).not.toBeNull();
    act(() => { fieldDel!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onUpdate).toHaveBeenCalledTimes(4);
    expect((onUpdate.mock.calls[3][0] as DataTableCardValue).fields).toHaveLength(2);
  });

  it("表头字段名可改（失焦提交）", () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const head = el.querySelector<HTMLInputElement>(".lake-data-table__headname")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(head, "标题");
      head.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect((onUpdate.mock.calls[0][0] as DataTableCardValue).fields[0].name).toBe("标题");
  });
});

describe("数据表卡：视图切换 / 看板 / 画册", () => {
  it("「＋」菜单显式新建看板 / 画册视图；点已存在的类型置灰、不重复建", () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    createViewVia(el, "看板");
    expect(onUpdate).toHaveBeenCalledTimes(1);
    let next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(next.views.some((view) => view.type === "kanban")).toBe(true);
    expect(next.views.find((view) => view.id === next.activeViewId)?.type).toBe("kanban");
    expect(el.querySelectorAll(".lake-data-table__viewtab")).toHaveLength(2);

    createViewVia(el, "画册");
    expect(onUpdate).toHaveBeenCalledTimes(2);
    next = onUpdate.mock.calls[1][0] as DataTableCardValue;
    expect(next.views.some((view) => view.type === "gallery")).toBe(true);
    expect(next.views.find((view) => view.id === next.activeViewId)?.type).toBe("gallery");
    expect(el.querySelectorAll(".lake-data-table__viewtab")).toHaveLength(3);

    // 三个类型都已有：菜单里三项全部置灰，点了也不写卡值
    act(() => { el.querySelector<HTMLButtonElement>(".lake-data-table__viewadd")!.click(); });
    const menu = document.querySelector<HTMLElement>(".lake-data-table__viewadd-menu")!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>("button")];
    expect(items.map((item) => item.disabled)).toEqual([true, true, true]);
    act(() => { items[0].click(); });
    expect(onUpdate).toHaveBeenCalledTimes(2);
  });

  it("看板入口：列头显示选项与计数，卡片显示主字段 + 分组下拉（切换分组写单元格）", () => {
    let value = createDataTableValue("kanban");
    const selectField = value.fields[1];
    const optionIds = selectField.options!.map((option) => option.id);
    value = updateCell(value, value.records[0].id, selectField.id, optionIds[0]);
    value = updateCell(value, value.records[1].id, selectField.id, optionIds[1]);
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(KanbanEditor, { cardValue: value, updateCardValue: onUpdate }));
    const colNames = [...el.querySelectorAll(".lake-data-table__kanban-colname")].map((node) => node.textContent);
    expect(colNames).toEqual(["待办", "进行中", "已完成", "未分组"]);
    const counts = [...el.querySelectorAll(".lake-data-table__kanban-count")].map((node) => node.textContent);
    expect(counts).toEqual(["1", "1", "0", "1"]);
    const cardSelect = el.querySelector<HTMLSelectElement>(".lake-data-table__select--card")!;
    selectValue(cardSelect, optionIds[2]);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect((onUpdate.mock.calls[0][0] as DataTableCardValue).records[0].values[selectField.id]).toBe(optionIds[2]);
  });

  it("看板只读：无 input / button / select，列与计数仍在", () => {
    let value = createDataTableValue("kanban");
    const selectField = value.fields[1];
    value = updateCell(value, value.records[0].id, selectField.id, selectField.options![0].id);
    const el = render(createElement(KanbanViewer, { cardValue: value }));
    expect(el.querySelectorAll("input")).toHaveLength(0);
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.querySelectorAll("select")).toHaveLength(0);
    expect(el.textContent).toContain("待办");
    expect(el.textContent).toContain("1");
  });

  it("画册入口：封面 = 第一张图片（?w= 缩略），无封面给占位", () => {
    let value = createDataTableValue("gallery");
    const attachmentField = value.fields[1];
    value = updateCell(value, value.records[0].id, attachmentField.id, [
      { filename: "pic.png", url: "http://127.0.0.1:19876/note-1/pic.png", name: "pic.png", size: 10 },
    ]);
    const el = render(createElement(GalleryEditor, { cardValue: value }));
    const img = el.querySelector<HTMLImageElement>(".lake-data-table__gallery-cover");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toContain("?w=1024");
    expect(el.querySelectorAll(".lake-data-table__gallery-placeholder")).toHaveLength(2);
    // 261210：画册模板预填卡片名（可改）
    expect(el.textContent).toContain("卡片 1");
    expect(el.textContent).toContain("卡片 2");
  });

  it("画册封面是非图片附件时给文件类型占位（不把 PDF 塞进 <img>）", () => {
    let value = createDataTableValue("gallery");
    const attachmentField = value.fields[1];
    value = updateCell(value, value.records[0].id, attachmentField.id, [
      { filename: "spec.pdf", url: "http://127.0.0.1:19876/note-1/spec.pdf", name: "spec.pdf", size: 10 },
    ]);
    const el = render(createElement(GalleryEditor, { cardValue: value }));
    expect(el.querySelector(".lake-data-table__gallery-cover")).toBeNull();
    expect(el.querySelector(".lake-data-table__gallery-placeholder.is-file")).not.toBeNull();
    expect(el.querySelectorAll(".lake-data-table__gallery-placeholder")).toHaveLength(3);
  });
});

describe("数据表卡：附件（mock assets）", () => {
  it("「+ 添加」走 pick + upload，把引用写进单元格；移除只删引用", async () => {
    vi.useRealTimers();
    const file = new File(["x"], "cat.png", { type: "image/png" });
    vi.mocked(pickDataTableFiles).mockResolvedValue([file]);
    vi.mocked(uploadDataTableFiles).mockResolvedValue({
      refs: [{ filename: "1700000000000_abcdef12.png", url: "http://127.0.0.1:19876/note-1/1700000000000_abcdef12.png", name: "cat.png", size: 1, mime: "image/png" }],
      failures: [],
    });
    const value = attachmentGridValue();
    const attachmentField = value.fields[2];
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));

    const add = [...el.querySelectorAll<HTMLButtonElement>(".lake-data-table__attach-add")][0];
    await act(async () => {
      add.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(pickDataTableFiles).toHaveBeenCalledTimes(1);
    expect(uploadDataTableFiles).toHaveBeenCalledWith([file], "note-1");
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    const cell = next.records[0].values[attachmentField.id] as Array<{ filename: string }>;
    expect(cell).toHaveLength(1);
    expect(cell[0].filename).toBe("1700000000000_abcdef12.png");
    expect(el.querySelector(".lake-data-table__thumb")).not.toBeNull();

    // 移除 = 只删引用（数组留空），不碰资产文件
    const remove = el.querySelector<HTMLButtonElement>(".lake-data-table__attach-remove");
    expect(remove).not.toBeNull();
    act(() => { remove!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onUpdate).toHaveBeenCalledTimes(2);
    const afterRemove = onUpdate.mock.calls[1][0] as DataTableCardValue;
    expect(afterRemove.records[0].values[attachmentField.id]).toEqual([]);
  });

  it("每条记录的附件个数不再设上限（已有 6 个仍能继续加）", async () => {
    vi.useRealTimers();
    vi.mocked(pickDataTableFiles).mockResolvedValue([new File(["x"], "extra.png")]);
    vi.mocked(uploadDataTableFiles).mockResolvedValue({
      refs: [{ filename: "1700000000009_extra.png", url: "http://127.0.0.1:19876/note-1/1700000000009_extra.png", name: "extra.png", size: 1 }],
      failures: [],
    });
    let value = attachmentGridValue();
    const attachmentField = value.fields[2];
    const refs = Array.from({ length: 6 }, (_, index) => ({
      filename: `f${index}.png`,
      url: `http://127.0.0.1:19876/note-1/f${index}.png`,
      name: `f${index}.png`,
      size: 1,
    }));
    value = updateCell(value, value.records[0].id, attachmentField.id, refs);
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const add = el.querySelector<HTMLButtonElement>(".lake-data-table__attach-add")!;
    await act(async () => {
      add.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(uploadDataTableFiles).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(next.records[0].values[attachmentField.id]).toHaveLength(7);
    expect(el.textContent).not.toContain("每条记录最多");
  });

  it("上传失败在卡内提示（与卡值上限文案分开）", async () => {
    vi.useRealTimers();
    vi.mocked(pickDataTableFiles).mockResolvedValue([new File(["x"], "bad.bin")]);
    vi.mocked(uploadDataTableFiles).mockResolvedValue({
      refs: [],
      failures: [{ name: "bad.bin", code: "upload-failed", message: "“bad.bin”上传失败：磁盘满了" }],
    });
    const value = attachmentGridValue();
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const add = el.querySelector<HTMLButtonElement>(".lake-data-table__attach-add")!;
    await act(async () => {
      add.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(el.textContent).toContain("磁盘满了");
    expect(el.textContent).not.toContain("转为多维表文档");
  });
});

describe("数据表卡：只读态", () => {
  it("viewer 不渲染 input/button/select，五种值都能展示；给 updateCardValue 也绝不调用", () => {
    let value = createDataTableValue("grid");
    value = addFieldOfType(value, "number");
    value = addFieldOfType(value, "select");
    value = addFieldOfType(value, "date");
    value = addFieldOfType(value, "attachment");
    const [text, , number, select, date, attachment] = value.fields;
    const recordId = value.records[0].id;
    value = updateCell(value, recordId, text.id, "只读文本");
    value = updateCell(value, recordId, number.id, 42);
    value = updateCell(value, recordId, select.id, select.options![0].id);
    value = updateCell(value, recordId, date.id, "2026-12-09");
    value = updateCell(value, recordId, attachment.id, [
      { filename: "pic.png", url: "http://127.0.0.1:19876/note-1/pic.png", name: "pic.png", size: 10 },
    ]);
    const onUpdate = vi.fn();
    const el = render(createElement(Viewer, { cardValue: value, updateCardValue: onUpdate }));
    expect(el.querySelectorAll("input")).toHaveLength(0);
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.querySelectorAll("select")).toHaveLength(0);
    expect(el.querySelector(".lake-data-table")?.getAttribute("data-mode")).toBe("view");
    expect(el.textContent).toContain("只读文本");
    expect(el.textContent).toContain("42");
    expect(el.textContent).toContain("选项 1");
    expect(el.textContent).toContain("2026-12-09");
    expect(el.querySelector(".lake-data-table__thumb")).not.toBeNull();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("viewer 遇到空/坏卡值给默认空表（不崩、不写）", () => {
    const onUpdate = vi.fn();
    const el = render(createElement(Viewer, { cardValue: undefined, updateCardValue: onUpdate }));
    expect(el.querySelectorAll(".lake-data-table__table")).toHaveLength(1);
    expect(el.querySelectorAll(".lake-data-table__celltext")).toHaveLength(0);
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe("数据表卡：触顶拒绝增长", () => {
  it("字段满上限（10）时再加字段：不写卡值，卡内提示「转为多维表文档」", async () => {
    let value = createDataTableValue("grid");
    while (value.fields.length < DATA_TABLE_MAX_FIELDS) value = addFieldOfType(value, "text");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const dialog = await openFieldEditor(el, null);
    saveFieldEditor(dialog);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(el.textContent).toContain("字段数已达 " + DATA_TABLE_MAX_FIELDS + " 个上限");
    expect(el.textContent).toContain("转为多维表文档");
  });

  it("共享 initValue 的初始卡值不因打开/切换视图而标脏（首帧不写）", () => {
    const onUpdate = vi.fn();
    render(createElement(Editor, { cardValue: DATA_TABLE_INITIAL_VALUE, updateCardValue: onUpdate }));
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS * 2);
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

describe("数据表卡：外部变化跟随（撤销/重做/他端）", () => {
  it("撤销补丁：contentchange 后从模型节点读回卡值，输入跟随（内核不会重推 cardValue prop）", () => {
    const initial = createDataTableValue("grid");
    let modelValue: unknown = initial;
    const listeners = new Map<string, Set<() => void>>();
    const editor = {
      on: (event: string, listener: () => void) => {
        const set = listeners.get(event) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(event, set);
      },
      off: (event: string, listener: () => void) => { listeners.get(event)?.delete(listener); },
      kernel: {
        document: {
          getNodeById: (id: string) => (id === "card-1" ? { attrs: { value: modelValue } } : null),
        },
      },
    };
    const onUpdate = vi.fn();
    const el = render(createElement(
      "ne-card",
      { id: "card-1" },
      createElement(Editor, { editor, cardValue: initial, updateCardValue: onUpdate }),
    ));
    typeInto(inputs(el)[0], "edited");
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    // 撤销 = 模型值回到 initial，但 cardValue prop 仍是旧值（内核不重推）
    modelValue = JSON.parse(JSON.stringify(initial)) as DataTableCardValue;
    act(() => { for (const listener of listeners.get("contentchange") ?? []) listener(); });
    expect(inputs(el)[0].value).toBe("");
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("撤销：内核回灌旧卡值 → 输入跟随回旧值，并取消待写（不会把旧草稿写回去）", () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    typeInto(inputs(el)[0], "第一次");
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    typeInto(inputs(el)[0], "第一次+更多");
    const undone = JSON.parse(JSON.stringify(value)) as DataTableCardValue;
    act(() => { root.render(createElement(Editor, { cardValue: undone, updateCardValue: onUpdate })); });
    expect(inputs(el)[0].value).toBe("");
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS * 2);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("自己的回显不覆盖更新中的草稿（连续输入不被 300ms 前的回显打断）", () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    typeInto(inputs(el)[0], "a");
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const written = onUpdate.mock.calls[0][0] as DataTableCardValue;
    typeInto(inputs(el)[0], "ab");
    act(() => { root.render(createElement(Editor, { cardValue: written, updateCardValue: onUpdate })); });
    expect(inputs(el)[0].value).toBe("ab");
    tick(DATA_TABLE_COMMIT_DEBOUNCE_MS);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(Object.values((onUpdate.mock.calls[1][0] as DataTableCardValue).records[0].values)[0]).toBe("ab");
  });
});

describe("数据表卡：字段编辑（复用多维表 FieldEditorModal）", () => {
  it("表头类型按钮打开字段编辑器：名称预填、类型只 5 种、主字段无删除", async () => {
    const value = createDataTableValue("grid");
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: vi.fn() }));
    const primary = await openFieldEditor(el, 0);
    expect(fieldNameInput(primary).value).toBe("字段 1");
    // 主字段不能删、类型锁文本（编辑器里没有删除按钮，类型列表只有文本）
    expect(primary.querySelector(".bt-danger")).toBeNull();
    act(() => { primary.querySelector<HTMLButtonElement>(".bt-select-trigger")!.click(); });
    const primaryTypes = [...document.querySelectorAll<HTMLButtonElement>(".bt-type-grid [role=option]")]
      .map((node) => node.textContent?.trim());
    expect(primaryTypes).toEqual(["文本"]);
    act(() => { primary.querySelector<HTMLButtonElement>(".bt-secondary")!.click(); });

    const dialog = await openFieldEditor(el, 1);
    expect(dialog.querySelector(".bt-danger")).not.toBeNull();
    act(() => { dialog.querySelector<HTMLButtonElement>(".bt-select-trigger")!.click(); });
    const types = [...document.querySelectorAll<HTMLButtonElement>(".bt-type-grid [role=option]")]
      .map((node) => node.textContent?.trim());
    expect(types).toEqual(["文本", "数字", "单选", "日期", "附件"]);
  });

  it("新增字段：名称 + 类型一次写入（不再先选类型再用默认名）", async () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const dialog = await openFieldEditor(el, null);
    typeInto(fieldNameInput(dialog), "评分");
    pickFieldType(dialog, "数字");
    saveFieldEditor(dialog);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(next.fields).toHaveLength(3);
    expect(next.fields[2]).toMatchObject({ name: "评分", type: "number" });
    expect(document.querySelector("dialog.bt-dialog")).toBeNull();
  });

  it("改名字段：确定后写一次卡值", async () => {
    const value = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const dialog = await openFieldEditor(el, 1);
    typeInto(fieldNameInput(dialog), "工时");
    saveFieldEditor(dialog);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect((onUpdate.mock.calls[0][0] as DataTableCardValue).fields[1].name).toBe("工时");
  });

  it("改类型：有数据时类型选择禁用；空字段可改并清空原值", async () => {
    let filled = createDataTableValue("grid");
    filled = updateCell(filled, filled.records[0].id, filled.fields[1].id, "12");
    const el = render(createElement(Editor, { cardValue: filled, updateCardValue: vi.fn() }));
    const withData = await openFieldEditor(el, 1);
    expect(withData.querySelector<HTMLButtonElement>(".bt-select-trigger")?.disabled).toBe(true);
    act(() => { withData.querySelector<HTMLButtonElement>(".bt-secondary")!.click(); }); // 取消

    const empty = createDataTableValue("grid");
    const onUpdate = vi.fn();
    const el2 = render(createElement(Editor, { cardValue: empty, updateCardValue: onUpdate }));
    const dialog = await openFieldEditor(el2, 1);
    pickFieldType(dialog, "数字");
    saveFieldEditor(dialog);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect((onUpdate.mock.calls[0][0] as DataTableCardValue).fields[1].type).toBe("number");
  });

  it("选项管理：改名 / 删除 / 新增一次保存；删除选项清空引用单元格", async () => {
    let value = createDataTableValue("grid");
    value = addFieldOfType(value, "select");
    const selectField = value.fields[2];
    const optionIds = selectField.options!.map((option) => option.id);
    value = updateCell(value, value.records[0].id, selectField.id, optionIds[0]);
    value = updateCell(value, value.records[1].id, selectField.id, optionIds[1]);
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const dialog = await openFieldEditor(el, 2);
    const optionInputs = (): HTMLInputElement[] => [...dialog.querySelectorAll<HTMLInputElement>(".bt-options-editor .bt-option-edit-row input.bt-input")];
    expect(optionInputs().map((input) => input.value)).toEqual(["选项 1", "选项 2", "选项 3"]);
    typeInto(optionInputs()[0], "待办");
    // 删除第二个选项
    act(() => { dialog.querySelectorAll<HTMLButtonElement>('.bt-option-edit-row button[aria-label="删除选项"]')[1].click(); });
    // 新增一个选项
    act(() => { dialog.querySelector<HTMLButtonElement>(".bt-options-editor .bt-panel-add")!.click(); });
    typeInto(optionInputs()[2], "新选项");
    expect(optionInputs().map((input) => input.value)).toEqual(["待办", "选项 3", "新选项"]);
    saveFieldEditor(dialog);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(next.fields[2].options?.map((option) => option.name)).toEqual(["待办", "选项 3", "新选项"]);
    expect(next.records[0].values[selectField.id]).toBe(optionIds[0]);
    expect(next.records[1].values[selectField.id]).toBeUndefined();
  });

  it("只读态不渲染字段按钮（静态类型文本仍在）", () => {
    const el = render(createElement(Viewer, { cardValue: createDataTableValue("grid") }));
    expect(el.querySelectorAll(".lake-data-table__headtype-trigger")).toHaveLength(0);
    expect(el.querySelectorAll(".lake-data-table__headtype")).toHaveLength(2);
    expect(el.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("数据表卡：三个插入入口", () => {
  it("数据表 / 画册 / 看板三个组件共用同一套渲染，初始 active 视图不同", () => {
    const grid = render(createElement(Editor, { cardValue: DATA_TABLE_INITIAL_VALUE })) as HTMLElement;
    expect(grid.querySelector(".lake-data-table")).not.toBeNull();
    const gallery = render(createElement(GalleryEditor, { cardValue: DATA_TABLE_GALLERY_INITIAL_VALUE }));
    expect(gallery.querySelector(".lake-data-table__gallery")).not.toBeNull();
    const kanban = render(createElement(KanbanEditor, { cardValue: DATA_TABLE_KANBAN_INITIAL_VALUE }));
    expect(kanban.querySelector(".lake-data-table__kanban")).not.toBeNull();
  });
});
