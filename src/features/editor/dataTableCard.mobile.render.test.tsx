// @vitest-environment jsdom
/**
 * 「内联数据表卡」移动端 **编辑态** / 阅读态护栏（P1，261209；基线 01b8b69b）。
 *
 * 模式来源（护栏的前提）：内核给自定义块卡挂 editorComponent（编辑态）与 viewerComponent（阅读态），
 * 按文档 mode 二选一挂载（vendor custom-card editor/e-block-node.ts / viewer/v-block-node.ts 的 init）。
 * ⇒ 测试里 `Editor` = 文档编辑态的卡，`Viewer` = 文档阅读态的卡。
 *
 * 钉：
 *  ① body.lake-mobile + 编辑态：有 input/button；改一格经 300ms 防抖调 updateCardValue；
 *     加行 / 切视图（写 activeViewId）/ 表头字段菜单改类型 / 附件增删都写卡值；
 *     **不**触发跨文档复制 IPC（移动端编辑同样只走本卡自己的上传路径）；
 *  ② 触顶只拦增长：字段满后再加字段被拒并提示，缩减（删字段）仍放行（沿用 caps）；
 *  ③ body.lake-mobile + 阅读态：零 input/button/select/textarea、不写卡值、不调桌面预览；
 *  ④ 移动端编辑态 CSS：触控目标 ≥44（--mb-ctl-h）、hover-only 入口常显、
 *     本卡浮层（字段菜单 / 确认框 / 选项管理）有移动端表面；所有规则仍以 body.lake-mobile 开头；
 *     只读窄屏几何（表格横滚 + sticky、看板 240、画册 2 列）不回退；
 *  ⑤ 桌面（无 lake-mobile）编辑/阅读行为不变。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DATA_TABLE_GALLERY_INITIAL_VALUE,
  DATA_TABLE_KANBAN_INITIAL_VALUE,
  createDataTableValue,
  dataTableCardConfig,
  dataTableGalleryCardConfig,
  dataTableKanbanCardConfig,
} from "./dataTableCard";
import { addFieldOfType, DATA_TABLE_FIELD_TYPES } from "./dataTableCard/model";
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

vi.mock("./dataTableAssetCopy", () => ({
  copyDataTableAssetsToDocument: vi.fn(),
}));

vi.mock("./imagePreview", () => ({
  openImagePreview: vi.fn(),
}));

vi.mock("../attachment/openAssetEntry", () => ({
  openAssetEntry: vi.fn(),
}));

import { pickDataTableFiles, uploadDataTableFiles } from "./dataTableAssets";
import { copyDataTableAssetsToDocument } from "./dataTableAssetCopy";
import { openImagePreview } from "./imagePreview";
import { openAssetEntry } from "../attachment/openAssetEntry";

type CardProps = { editor?: unknown; cardValue?: unknown; updateCardValue?: (value: DataTableCardValue) => void };
const Editor = dataTableCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const Viewer = dataTableCardConfig.viewerComponent as unknown as ComponentType<CardProps>;
const GalleryEditor = dataTableGalleryCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const KanbanEditor = dataTableKanbanCardConfig.editorComponent as unknown as ComponentType<CardProps>;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CARD_CSS = readFileSync(path.join(HERE, "dataTableCard.css"), "utf8");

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

const click = (el: Element | null): void => {
  if (!el) throw new Error("未找到可点元素");
  act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};

const clickButtonIn = (el: ParentNode, selector: string, label: string): void => {
  const button = [...el.querySelectorAll<HTMLButtonElement>(selector)].find((node) => node.textContent?.includes(label));
  if (!button) throw new Error("未找到按钮：" + label + " in " + selector);
  click(button);
};

/** 261210 起新增视图 = 「＋」菜单里显式选类型（页签只列已有视图）。 */
const createViewVia = (el: HTMLElement, label: string): void => {
  click(el.querySelector<HTMLButtonElement>(".lake-data-table__viewadd"));
  const menu = document.querySelector<HTMLElement>(".lake-data-table__viewadd-menu");
  if (!menu) throw new Error("未打开「＋ 新增视图」菜单");
  const item = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent?.includes(label));
  if (!item) throw new Error("菜单里没有：" + label);
  click(item);
};

/** 原生 setter 绕过 React 的 value tracker，再派发 input（React onChange 的真实路径）。 */
const typeInto = (input: HTMLInputElement, text: string): void => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const tick = (ms: number): void => { act(() => { vi.advanceTimersByTime(ms); }); };

const lastUpdate = (onUpdate: ReturnType<typeof vi.fn>): DataTableCardValue =>
  onUpdate.mock.calls[onUpdate.mock.calls.length - 1][0] as DataTableCardValue;

/** 表格 + 五种字段（每行 1 文本 / 1 数字 / 1 单选 / 1 日期 / 1 附件），用于移动端编辑覆盖。 */
function allTypesValue(): DataTableCardValue {
  let value = createDataTableValue("grid");
  for (const type of DATA_TABLE_FIELD_TYPES) value = addFieldOfType(value, type);
  return value;
}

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
  vi.mocked(copyDataTableAssetsToDocument).mockReset();
  vi.mocked(openImagePreview).mockReset();
  vi.mocked(openAssetEntry).mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  document.body.classList.remove("lake-mobile");
  try { localStorage.clear(); } catch { /* jsdom 存储不可用时忽略 */ }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("移动端文档编辑态：卡可编辑（editorComponent 只在编辑态挂载）", () => {
  it("有 input/button；改一格经 300ms 防抖调 updateCardValue；不触发附件/复制 IPC", () => {
    document.body.classList.add("lake-mobile");
    const value = allTypesValue();
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));

    expect(el.querySelector(".lake-data-table")?.getAttribute("data-mode")).toBe("edit");
    expect(el.querySelector(".lake-data-table")?.getAttribute("data-mobile-edit")).toBe("true");
    expect(el.querySelectorAll(".lake-data-table__input").length).toBeGreaterThan(0);
    expect(el.querySelectorAll(".lake-data-table__select").length).toBeGreaterThan(0);
    expect(el.querySelectorAll("button").length).toBeGreaterThan(0);

    typeInto(el.querySelector<HTMLInputElement>(".lake-data-table__input")!, "移动端改的第一格");
    expect(onUpdate).not.toHaveBeenCalled();
    tick(300);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const next = lastUpdate(onUpdate);
    expect(next.records[0].values[next.fields[0].id]).toBe("移动端改的第一格");

    // 移动端编辑也只用本卡自己的上传路径：不该出现跨文档复制 / 桌面预览。
    expect(pickDataTableFiles).not.toHaveBeenCalled();
    expect(uploadDataTableFiles).not.toHaveBeenCalled();
    expect(copyDataTableAssetsToDocument).not.toHaveBeenCalled();
    expect(openImagePreview).not.toHaveBeenCalled();
    expect(openAssetEntry).not.toHaveBeenCalled();
  });

  it("加行 / 切视图都写卡值；视图切换写 activeViewId（不是只改本地 state）", () => {
    document.body.classList.add("lake-mobile");
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: createDataTableValue("grid"), updateCardValue: onUpdate }));

    clickButtonIn(el, ".lake-data-table__actions > button", "行");
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(lastUpdate(onUpdate).records).toHaveLength(3);

    // 261210：新视图只能从「＋」菜单显式新建（页签只列已有视图）
    createViewVia(el, "看板");
    expect(onUpdate).toHaveBeenCalledTimes(2);
    const next = lastUpdate(onUpdate);
    const kanban = next.views.find((view) => view.type === "kanban");
    expect(kanban).toBeTruthy();
    expect(next.activeViewId).toBe(kanban!.id);
    expect(el.querySelector(".lake-data-table__kanban")).not.toBeNull();
  });

  it("画册 / 看板编辑入口同样是编辑态（页签是按钮；看板分组是原生 select）", () => {
    document.body.classList.add("lake-mobile");
    const gallery = render(createElement(GalleryEditor, { cardValue: DATA_TABLE_GALLERY_INITIAL_VALUE }));
    expect(gallery.querySelector(".lake-data-table")?.getAttribute("data-mode")).toBe("edit");
    expect(gallery.querySelector(".lake-data-table__gallery")).not.toBeNull();
    expect(gallery.querySelectorAll(".lake-data-table__viewtab")).toHaveLength(1);
    expect(gallery.querySelector(".lake-data-table__viewadd")).toBeTruthy();

    const kanban = render(createElement(KanbanEditor, { cardValue: DATA_TABLE_KANBAN_INITIAL_VALUE }));
    expect(kanban.querySelector(".lake-data-table")?.getAttribute("data-mode")).toBe("edit");
    expect(kanban.querySelector(".lake-data-table__kanban")).not.toBeNull();
    expect(kanban.querySelectorAll("select").length).toBeGreaterThan(0);
  });

  it("表头字段菜单可打开（触屏表面类在），改类型确认后写一次卡值", () => {
    document.body.classList.add("lake-mobile");
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: createDataTableValue("grid"), updateCardValue: onUpdate }));

    click(el.querySelectorAll<HTMLButtonElement>(".lake-data-table__headtype-trigger")[1]);
    const menu = document.querySelector<HTMLElement>(".lake-data-table__fieldmenu");
    expect(menu).not.toBeNull();
    const items = [...menu!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(items.map((item) => item.textContent?.trim())).toEqual(["文本", "数字", "单选", "日期", "图片/附件"]);

    click(items.find((item) => item.textContent?.trim() === "数字") ?? null);
    const dialog = document.querySelector<HTMLElement>(".lake-data-table__typeconfirm");
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector(".lake-data-table__dlg-actions")).not.toBeNull();
    expect(dialog!.querySelector(".lake-data-table__dlg-primary")).not.toBeNull();
    click(dialog!.querySelector(".lake-data-table__typeconfirm-ok"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(lastUpdate(onUpdate).fields[1].type).toBe("number");
  });

  it("附件：+ 添加 走 pick/upload 写引用，移除只删引用（沿用桌面同一条路径）", async () => {
    document.body.classList.add("lake-mobile");
    vi.useRealTimers();
    const file = new File(["x"], "cat.png", { type: "image/png" });
    vi.mocked(pickDataTableFiles).mockResolvedValue([file]);
    vi.mocked(uploadDataTableFiles).mockResolvedValue({
      refs: [{ filename: "1700000000000_abcdef12.png", url: "http://127.0.0.1:19876/note-1/1700000000000_abcdef12.png", name: "cat.png", size: 1, mime: "image/png" }],
      failures: [],
    });
    const value = addFieldOfType(createDataTableValue("grid"), "attachment");
    const attachmentField = value.fields[2];
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));

    const add = el.querySelector<HTMLButtonElement>(".lake-data-table__attach-add")!;
    await act(async () => {
      add.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(pickDataTableFiles).toHaveBeenCalledTimes(1);
    expect(uploadDataTableFiles).toHaveBeenCalledWith([file], "note-1");
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const cell = lastUpdate(onUpdate).records[0].values[attachmentField.id] as Array<{ filename: string }>;
    expect(cell).toHaveLength(1);
    expect(cell[0].filename).toBe("1700000000000_abcdef12.png");
    expect(el.querySelector(".lake-data-table__thumb")).not.toBeNull();

    const remove = el.querySelector<HTMLButtonElement>(".lake-data-table__attach-remove");
    expect(remove).not.toBeNull();
    click(remove);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(lastUpdate(onUpdate).records[0].values[attachmentField.id]).toEqual([]);
  });

  it("宿主没有 data-note-id 时：用移动标签存档的活动文档 id 上传附件（单候选）", async () => {
    document.body.classList.add("lake-mobile");
    vi.useRealTimers();
    localStorage.setItem("lakex-local-notes-mobile.tabs.nb-1.active", "note-mobile-1");
    vi.mocked(pickDataTableFiles).mockResolvedValue([new File(["x"], "cat.png", { type: "image/png" })]);
    vi.mocked(uploadDataTableFiles).mockResolvedValue({
      refs: [{ filename: "1700000000000_abcdef12.png", url: "http://127.0.0.1:19876/note-mobile-1/1700000000000_abcdef12.png", name: "cat.png", size: 1 }],
      failures: [],
    });
    const value = addFieldOfType(createDataTableValue("grid"), "attachment");
    const onUpdate = vi.fn();
    // **没有** data-note-id 包裹 = 移动端 DocumentEditor 的真实结构。
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const add = el.querySelector<HTMLButtonElement>(".lake-data-table__attach-add")!;
    await act(async () => {
      add.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(uploadDataTableFiles).toHaveBeenCalledWith([expect.any(File)], "note-mobile-1");
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("多候选且无法按标题唯一匹配：拒绝上传并给行内提示（绝不写进别的文档）", async () => {
    document.body.classList.add("lake-mobile");
    vi.useRealTimers();
    localStorage.setItem("lakex-local-notes-mobile.tabs.nb-1.active", "note-a");
    localStorage.setItem("lakex-local-notes-mobile.tabs.nb-2.active", "note-b");
    vi.mocked(pickDataTableFiles).mockResolvedValue([new File(["x"], "cat.png")]);
    const value = addFieldOfType(createDataTableValue("grid"), "attachment");
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    const add = el.querySelector<HTMLButtonElement>(".lake-data-table__attach-add")!;
    await act(async () => {
      add.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(uploadDataTableFiles).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
    expect(el.textContent).toContain("找不到宿主文档 id");
  });

  it("挂载时不拿标签存档猜宿主：跨文档附件补全不会用上一会话的旧键乱跑", () => {
    document.body.classList.add("lake-mobile");
    // 上一会话残留的活动文档键（指向旧文档）。
    localStorage.setItem("lakex-local-notes-mobile.tabs.nb-old.active", "note-stale");
    let value = addFieldOfType(createDataTableValue("grid"), "attachment");
    const field = value.fields[value.fields.length - 1];
    value = updateCell(value, value.records[0].id, field.id, [
      { filename: "pic.png", url: "http://127.0.0.1:19876/note-actual/pic.png", name: "pic.png", size: 10 },
    ]);
    render(createElement(Editor, { cardValue: value, updateCardValue: vi.fn() }));
    tick(500);
    // 宿主未知 ⇒ 不扫描、不复制（把 note-stale 当宿主就会误判成跨文档并复制到错的文档）。
    expect(copyDataTableAssetsToDocument).not.toHaveBeenCalled();

    // 只有真正上传附件时才会现取宿主并回填（见上一个用例）。
  });

  it("触顶只拦增长：字段满后再加字段被拒并提示；删字段（缩减）仍写卡值", () => {
    document.body.classList.add("lake-mobile");
    let value = createDataTableValue("grid");
    while (value.fields.length < DATA_TABLE_MAX_FIELDS) value = addFieldOfType(value, "text");
    const onUpdate = vi.fn();
    const el = renderInNote(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));

    clickButtonIn(el, ".lake-data-table__actions > button", "字段");
    clickButtonIn(document.querySelector<HTMLElement>(".lake-data-table__addfield")!, "button", "文本");
    expect(onUpdate).not.toHaveBeenCalled();
    expect(el.textContent).toContain("字段数已达 " + DATA_TABLE_MAX_FIELDS + " 个上限");

    click(el.querySelector(".lake-data-table__head-del"));
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(lastUpdate(onUpdate).fields).toHaveLength(DATA_TABLE_MAX_FIELDS - 1);
  });
});

describe("移动端阅读态：严格只读（viewerComponent 入口）", () => {
  it("viewer 零 input/button/select/textarea，不写卡值", () => {
    document.body.classList.add("lake-mobile");
    const value = allTypesValue();
    const el = render(createElement(Viewer, { cardValue: value }));

    expect(el.querySelector(".lake-data-table")?.getAttribute("data-mode")).toBe("view");
    expect(el.querySelectorAll("input, textarea, select, button")).toHaveLength(0);
    expect(el.querySelectorAll(".lake-data-table__viewtab").length).toBeGreaterThan(0);
    expect(el.textContent).not.toContain("添加文件");
    expect(pickDataTableFiles).not.toHaveBeenCalled();
    expect(uploadDataTableFiles).not.toHaveBeenCalled();
    expect(copyDataTableAssetsToDocument).not.toHaveBeenCalled();
  });

  it("跨文档附件引用在移动只读下绝不触发复制 IPC（只给静态提示）", () => {
    document.body.classList.add("lake-mobile");
    let value = addFieldOfType(createDataTableValue("grid"), "attachment");
    const field = value.fields[value.fields.length - 1];
    value = updateCell(value, value.records[0].id, field.id, [
      { filename: "pic.png", url: "http://127.0.0.1:19876/other-note/pic.png", name: "pic.png", size: 10 },
    ]);
    const el = renderInNote(createElement(Viewer, { cardValue: value }));
    expect(el.textContent).toContain("1 个附件来自其它文档");
    expect(copyDataTableAssetsToDocument).not.toHaveBeenCalled();
    expect(uploadDataTableFiles).not.toHaveBeenCalled();
  });

  it("图片/文件 chip 只展示（无 tabIndex、无 role=link，点击不调预览）", () => {
    document.body.classList.add("lake-mobile");
    let value = addFieldOfType(createDataTableValue("grid"), "attachment");
    const field = value.fields[value.fields.length - 1];
    value = updateCell(value, value.records[0].id, field.id, [
      { filename: "pic.png", url: "http://127.0.0.1:19876/note-1/pic.png", name: "pic.png", size: 10 },
      { filename: "spec.pdf", url: "http://127.0.0.1:19876/note-1/spec.pdf", name: "spec.pdf", size: 10 },
    ]);
    const el = renderInNote(createElement(Viewer, { cardValue: value }));
    const thumb = el.querySelector<HTMLImageElement>(".lake-data-table__thumb")!;
    const chip = el.querySelector<HTMLElement>(".lake-data-table__filechip")!;
    expect(thumb.getAttribute("tabindex")).toBeNull();
    expect(chip.getAttribute("tabindex")).toBeNull();
    expect(chip.getAttribute("role")).toBeNull();
    click(thumb);
    click(chip);
    expect(openImagePreview).not.toHaveBeenCalled();
    expect(openAssetEntry).not.toHaveBeenCalled();
  });

  it("移动端阅读态三视图都无表单控件（画册 / 看板同样是静态）", () => {
    document.body.classList.add("lake-mobile");
    const gallery = render(createElement(Viewer, { cardValue: DATA_TABLE_GALLERY_INITIAL_VALUE }));
    expect(gallery.querySelector(".lake-data-table__gallery")).not.toBeNull();
    expect(gallery.querySelectorAll("input, select, textarea, button")).toHaveLength(0);

    const kanban = render(createElement(Viewer, { cardValue: DATA_TABLE_KANBAN_INITIAL_VALUE }));
    expect(kanban.querySelector(".lake-data-table__kanban")).not.toBeNull();
    expect(kanban.querySelectorAll("input, select, textarea, button")).toHaveLength(0);
  });
});

describe("移动端 CSS：编辑态触控几何 + 只读窄屏几何", () => {
  it("编辑态触控目标 ≥44（--mb-ctl-h）；hover-only 入口常显；浮层有移动端表面", () => {
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table\[data-mode="edit"\] \.lake-data-table__input,[\s\S]*?min-height: var\(--mb-ctl-h\);/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table\[data-mode="edit"\] \.lake-data-table__viewtab \{[^}]*min-height: var\(--mb-ctl-h\);/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table\[data-mode="edit"\] \.lake-data-table__row-del \{[^}]*opacity: 1;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table\[data-mode="edit"\] \.lake-data-table__attach-remove \{[^}]*position: static;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__fieldmenu \{[^}]*position: fixed;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__fieldmenu > button \{[^}]*min-height: var\(--mb-ctl-h\);/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__typeconfirm,[\s\S]*?body\.lake-mobile \.lake-data-table__options-dialog \{[^}]*width: calc\(100vw/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__dlg-actions > button \{[^}]*min-height: var\(--mb-ctl-h\);/);
  });

  it("只读窄屏几何不回退：表格横滚 + sticky + 50vh、看板 240、画册 2 列 + 4:3", () => {
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__tablewrap \{[^}]*max-height: 50vh;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__tablewrap \{[^}]*overflow-x: auto;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__tablewrap \{[^}]*overflow-y: auto;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__rownum-head,\s*body\.lake-mobile \.lake-data-table__head \{[^}]*position: sticky;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__kanban-col \{[^}]*flex: 0 0 240px;/);
    expect(CARD_CSS).toMatch(/body\.lake-mobile \.lake-data-table__gallery \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);

    // 卡根不加 touch-action（保留原生惯性/手势）。
    const rootRule = /body\.lake-mobile \.lake-data-table \{([^}]*)\}/.exec(CARD_CSS)?.[1] ?? "";
    expect(rootRule).not.toContain("touch-action");
  });

  it("移动端规则仍全部以 body.lake-mobile 开头；无 !important、无 px 字号字面量", () => {
    const cssNoComments = CARD_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = [...cssNoComments.matchAll(/([^{}]+)\{/g)].map((match) => match[1].trim()).filter((head) => head.includes("lake-mobile"));
    expect(selectors.length).toBeGreaterThan(10);
    for (const selector of selectors) {
      for (const single of selector.split(",")) expect(single.trim().startsWith("body.lake-mobile ")).toBe(true);
    }
    expect(cssNoComments).not.toContain("!important");
    expect(cssNoComments).not.toMatch(/font-size:\s*[0-9.]+px/);
  });
});

describe("桌面零变化（无 lake-mobile）", () => {
  it("编辑态仍可编辑：五种单元格控件都在，且点击视图会写卡值", () => {
    let value = createDataTableValue("grid");
    for (const type of DATA_TABLE_FIELD_TYPES) value = addFieldOfType(value, type);
    const onUpdate = vi.fn();
    const el = render(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    expect(el.querySelectorAll(".lake-data-table__input").length).toBeGreaterThan(0);
    expect(el.querySelectorAll(".lake-data-table__select").length).toBeGreaterThan(0);
    expect(el.querySelector(".lake-data-table")?.getAttribute("data-mode")).toBe("edit");
    expect(el.querySelector(".lake-data-table")?.getAttribute("data-mobile-edit")).toBeNull();
    expect(el.querySelectorAll(".lake-data-table__viewtab")).toHaveLength(1);

    createViewVia(el, "看板");
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect((onUpdate.mock.calls[0][0] as DataTableCardValue).views.some((view) => view.type === "kanban")).toBe(true);
  });

  it("桌面编辑态仍有筛选/排序/转为多维表入口（移动端才隐藏）", () => {
    const el = render(createElement(Editor, { cardValue: createDataTableValue("grid"), updateCardValue: vi.fn() }));
    expect(el.textContent).toContain("筛选");
    expect(el.textContent).toContain("排序");
    expect(el.textContent).toContain("转为多维表");
  });

  it("桌面阅读态仍是纯静态（无按钮、无 input；不能切视图）", () => {
    const el = render(createElement(Viewer, { cardValue: createDataTableValue("grid") }));
    expect(el.querySelectorAll("button")).toHaveLength(0);
    expect(el.querySelectorAll("input, select, textarea")).toHaveLength(0);
    expect(el.querySelector(".lake-data-table")?.getAttribute("data-mode")).toBe("view");
  });

  it("桌面阅读态的图片/文件预览没有被移动端减法误伤（仍然可点、走桌面 preview）", () => {
    let value = addFieldOfType(createDataTableValue("grid"), "attachment");
    const field = value.fields[value.fields.length - 1];
    value = updateCell(value, value.records[0].id, field.id, [
      { filename: "pic.png", url: "http://127.0.0.1:19876/note-1/pic.png", name: "pic.png", size: 10 },
      { filename: "spec.pdf", url: "http://127.0.0.1:19876/note-1/spec.pdf", name: "spec.pdf", size: 10 },
    ]);
    const el = renderInNote(createElement(Viewer, { cardValue: value }));
    const thumb = el.querySelector<HTMLImageElement>(".lake-data-table__thumb")!;
    const chip = el.querySelector<HTMLElement>(".lake-data-table__filechip")!;
    expect(thumb.getAttribute("tabindex")).toBe("0");
    expect(chip.getAttribute("tabindex")).toBe("0");
    click(thumb);
    expect(openImagePreview).toHaveBeenCalledTimes(1);
    click(chip);
    expect(openAssetEntry).toHaveBeenCalledTimes(1);
  });
});
