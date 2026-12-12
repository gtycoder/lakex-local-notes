// @vitest-environment jsdom
/**
 * 261208 D1：顶栏两个下拉（工作空间 / 文档操作）从「{open && <Menu/>}」改成「常驻组件 + 传 open」。
 *
 * 锁的是**挂载时序**：关闭时表面还要留在 DOM 里播 150ms 退场（.is-leaving），
 * 而不是随 open 一起被条件渲染整块摘掉。同时锁「没打开过就一个 DOM 都不占」。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../lib/settings";
import type { DesktopWorkspace } from "./desktopTypes";
import { DesktopOverlays, type DesktopOverlaysProps } from "./DesktopOverlays";

const noop = () => undefined;

/** 与 App 传参同形的最小集合（只覆盖本批下拉；其它浮层保持关闭）。 */
function overlayProps(overrides: Partial<DesktopOverlaysProps> = {}): DesktopOverlaysProps {
  const ref = () => ({ current: null });
  return {
    confirmDelete: null,
    onConfirmDelete: noop,
    onCancelDelete: noop,
    workspaceMenuOpen: false,
    onCloseWorkspaceMenu: noop,
    wsMenuWrapRef: ref(),
    workspaceMenuRef: ref(),
    moreMenuWrapRef: ref(),
    moreMenuRef: ref(),
    topMenuOpen: false,
    desktopWorkspace: "library" as DesktopWorkspace,
    onSwitchWorkspace: noop,
    onOpenSettingsFromMenu: noop,
    focusMode: false,
    onToggleFocusMode: noop,
    activeNoteId: null,
    activeKind: "doc",
    lockedNoteIds: new Set<string>(),
    onToggleNoteLock: noop,
    onOpenAiAssistant: noop,
    onExportAs: noop,
    onCopyMarkdown: noop,
    onCopyPaths: noop,
    onCloseTopMenu: noop,
    draftEntries: [],
    onRestoreDraft: noop,
    onDiscardDraft: noop,
    onCloseDrafts: noop,
    searchPanelOpen: false,
    searchPanelQuery: "",
    onOpenNoteFromSearch: noop,
    onOpenQuickNoteFromSearch: noop,
    onCloseSearch: noop,
    trashOpen: false,
    onCloseTrash: noop,
    onTrashChanged: noop,
    onTrashRestored: noop,
    historyOpen: false,
    historyNoteId: null,
    onCloseHistory: noop,
    onHistoryRestored: noop,
    syncToast: null,
    syncAnchorRect: null,
    onCloseSyncToast: noop,
    settingsOpen: false,
    settingsCategory: "editor",
    settings: DEFAULT_SETTINGS,
    onCloseSettings: noop,
    onSettingsChange: noop,
    onS3SettingsChanged: noop,
    onSyncSettingsChanged: noop,
    cloudConfigured: false,
    cloudEnabled: false,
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

const render = (props: DesktopOverlaysProps) => act(() => { root.render(<DesktopOverlays {...props} />); });
const surface = (className: string) => document.querySelector<HTMLElement>("." + className);
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("顶栏下拉常驻化：关闭留 150ms 退场", () => {
  it("没打开过的下拉不占 DOM（常驻挂载 ≠ 打开前可见）", () => {
    render(overlayProps());
    expect(surface("top-menu--workspace")).toBeNull();
    expect(surface("top-menu--more")).toBeNull();
  });

  it("工作空间菜单：open=false 后仍挂载并带 is-leaving，150ms 才卸载", () => {
    const props = overlayProps({ workspaceMenuOpen: true });
    render(props);
    expect(surface("top-menu--workspace")).not.toBeNull();
    expect(surface("top-menu--workspace")!.classList.contains("is-leaving")).toBe(false);

    render({ ...props, workspaceMenuOpen: false });
    expect(surface("top-menu--workspace"), "关闭后不能立刻卸载——退场动画要看得见").not.toBeNull();
    expect(surface("top-menu--workspace")!.classList.contains("is-leaving")).toBe(true);
    advance(149);
    expect(surface("top-menu--workspace")).not.toBeNull();
    advance(1);
    expect(surface("top-menu--workspace")).toBeNull();
  });

  it("文档操作菜单：同一条退场（两个下拉各自独立，不互相牵连）", () => {
    const props = overlayProps({ topMenuOpen: true });
    render(props);
    expect(surface("top-menu--more")).not.toBeNull();

    render({ ...props, topMenuOpen: false });
    expect(surface("top-menu--more")!.classList.contains("is-leaving")).toBe(true);
    expect(surface("top-menu--workspace"), "另一个下拉不受影响").toBeNull();
    advance(150);
    expect(surface("top-menu--more")).toBeNull();
  });

  it("退场途中重新打开：撤销退场，不闪也不丢（顶栏两个下拉共用一条判据）", () => {
    const props = overlayProps({ workspaceMenuOpen: true });
    render(props);
    render({ ...props, workspaceMenuOpen: false });
    expect(surface("top-menu--workspace")!.classList.contains("is-leaving")).toBe(true);
    render({ ...props, workspaceMenuOpen: true });
    expect(surface("top-menu--workspace")!.classList.contains("is-leaving")).toBe(false);
    advance(300);
    expect(surface("top-menu--workspace")).not.toBeNull();
  });
});
