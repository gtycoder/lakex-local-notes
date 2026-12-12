// @vitest-environment jsdom
/**
 * 261208 D1：目录栏三处菜单（行内＋「新建」/ 右键菜单 / 表头＋「新建笔记本」）改成
 * 「常驻组件 + 传 open」⇒ 关闭时先播 150ms 退场（.is-leaving）再卸载，不再随条件渲染整块消失。
 *
 * 同时锁两条常驻化后容易出错的事：
 * ① 没打开过不占 DOM（常驻 ≠ 打开前可见）；
 * ② 退场相位仍带打开时算好的坐标（position 不能归零，否则 fixed 表面会跳到文档流位置）。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "./Sidebar";
import type { TreeNode } from "../../lib/types";

// 右键菜单里的「导出」子项会读宿主能力矩阵（native.capabilities）；jsdom 没有原生桥接 ⇒ 给最小桩。
const nativeMock = vi.hoisted(() => ({ native: { capabilities: {} as Record<string, unknown> } }));
vi.mock("../../lib/native", () => nativeMock);

const noop = () => undefined;
const NODES: TreeNode[] = [
  {
    id: "nb1", parentId: null, workspaceId: "default", nodeType: "notebook", title: "笔记本",
    noteFileId: null, sortOrder: 0, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", isConflict: false,
  },
  {
    id: "n1", parentId: "nb1", workspaceId: "default", nodeType: "note", title: "文档",
    noteFileId: "n1", sortOrder: 0, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", isConflict: false,
  },
];

type SidebarProps = React.ComponentProps<typeof Sidebar>;

function sidebarProps(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    nodes: NODES,
    activeId: "n1",
    search: "",
    mode: "docked",
    width: 260,
    minWidth: 200,
    maxWidth: 420,
    onSearch: noop,
    onRefreshTree: noop,
    onSelect: noop,
    onCreate: noop,
    onRename: noop,
    onMoveNode: noop,
    onRequestDelete: noop,
    onCopyMarkdown: noop,
    onExportAs: noop,
    onCopyPaths: noop,
    onSetIcon: noop,
    onShowInfo: noop,
    onOpenHistory: noop,
    lockedNoteIds: new Set<string>(),
    onToggleLockNote: noop,
    revealNodeId: null,
    onRevealConsumed: noop,
    pendingRenameId: null,
    onPendingRenameConsumed: noop,
    onPreviewEnter: noop,
    onPreviewLeave: noop,
    onResizeActiveChange: noop,
    onWidthChange: noop,
    onWidthCommit: noop,
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  vi.useFakeTimers();
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const render = (props: SidebarProps) => act(() => { root.render(<Sidebar {...props} />); });
const menus = () => [...document.querySelectorAll<HTMLElement>(".context-menu")];
/** 两处菜单共用 .context-menu 表面，按条目文案区分（＋菜单有「导入」，右键菜单有「重命名」）。 */
const menuWithText = (text: string) => menus().find((m) => m.textContent?.includes(text)) ?? null;
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const outsideMouseDown = () => act(() => {
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
});

describe("目录栏菜单常驻化：关闭留 150ms 退场", () => {
  it("行内＋「新建」菜单：打开前不占 DOM；关闭时 is-leaving 留相位，150ms 才卸载", () => {
    render(sidebarProps());
    expect(menuWithText("导入"), "打开前不能有菜单 DOM").toBeNull();

    const plus = document.querySelector<HTMLButtonElement>('[data-tree-node-id="n1"] [aria-label="新建子项"]');
    expect(plus, "文档行应有 ＋ 按钮").not.toBeNull();
    act(() => plus!.click());
    const surface = menuWithText("导入");
    expect(surface).not.toBeNull();
    // 打开时就已有坐标（不是屏外占位帧）
    expect(surface!.style.left).not.toBe("");
    expect(surface!.style.top).not.toBe("");

    outsideMouseDown();
    const leaving = menuWithText("导入");
    expect(leaving, "关闭后不能立刻卸载——退场动画要看得见").not.toBeNull();
    expect(leaving!.classList.contains("is-leaving")).toBe(true);
    // 退场相位继续用最后算好的落点（position 归零会让 fixed 表面跳位）
    expect(leaving!.style.left).toBe(surface!.style.left);
    expect(leaving!.style.top).toBe(surface!.style.top);
    advance(149);
    expect(menuWithText("导入")).not.toBeNull();
    advance(1);
    expect(menuWithText("导入")).toBeNull();
  });

  it("右键菜单：关闭后仍挂载 + 带坐标，150ms 才卸载（目标从快照取，节点消失则整块卸载）", () => {
    render(sidebarProps());
    const row = document.querySelector<HTMLElement>('[data-tree-node-id="n1"]');
    expect(row).not.toBeNull();

    act(() => {
      row!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 90 }));
    });
    const surface = menuWithText("重命名");
    expect(surface).not.toBeNull();
    expect(surface!.style.left).not.toBe("");

    // Esc 关闭（Overlay 栈顶语义不变）→ 同样先播退场
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    const leaving = menuWithText("重命名");
    expect(leaving, "Esc 后不能立刻卸载").not.toBeNull();
    expect(leaving!.classList.contains("is-leaving")).toBe(true);
    expect(leaving!.textContent, "退场相位内容还在（不能先空掉再淡出）").toContain("删除");
    expect(leaving!.style.left).toBe(surface!.style.left);
    advance(150);
    expect(menuWithText("重命名")).toBeNull();
  });

  it("表头＋「新建笔记本」菜单：关闭留相位，150ms 才卸载", () => {
    render(sidebarProps());
    expect(menuWithText("新建笔记本")).toBeNull();

    const headerPlus = document.querySelector<HTMLButtonElement>('button[aria-label="新建"]');
    expect(headerPlus).not.toBeNull();
    act(() => headerPlus!.click());
    const surface = menuWithText("新建笔记本");
    expect(surface).not.toBeNull();
    expect(surface!.style.top).not.toBe("");

    outsideMouseDown();
    const leaving = menuWithText("新建笔记本");
    expect(leaving).not.toBeNull();
    expect(leaving!.classList.contains("is-leaving")).toBe(true);
    // 落点被保留（关闭时若清空 createMenuPosition，退场相位就没有 top/left 了）
    expect(leaving!.style.top).toBe(surface!.style.top);
    expect(leaving!.style.left).toBe(surface!.style.left);
    advance(150);
    expect(menuWithText("新建笔记本")).toBeNull();
  });
});
