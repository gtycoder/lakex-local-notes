// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 261208 用户报障：S3 同步收到新标签后，标签空间（标签页）不自动刷新。
 * 根因：标签空间数据（useTagSpaceData）只在挂载时读一次，而标签页 keep-alive；同步完成也没有
 * 任何一处调 tagSpace.reload()。修法 = sync-progress 的唯一 owner（useSyncProgress）在 done 分支刷新它。
 */
const h = vi.hoisted(() => ({
  isDesktop: vi.fn(() => true),
  onSyncProgress: vi.fn(() => () => {}),
  getSyncStatus: vi.fn(async () => ({ lastSyncedAt: null, lastResult: null })),
  getSyncSettings: vi.fn(async () => ({ enabled: true })),
  listNoteSummaries: vi.fn(async () => []),
  listTreeNodes: vi.fn(async () => []),
  getNoteDigest: vi.fn(async () => null),
  readNote: vi.fn(async () => null),
}));
vi.mock("../lib/native", () => ({ isDesktop: h.isDesktop, native: h }));

import { useSyncProgress } from "./useSyncProgress";
import type { OpenTab } from "../desktop/desktopTypes";

let emit: ((progress: never) => void) | null = null;
const refreshQuickNotes = vi.fn();
const quickNotesRef = { current: { refresh: refreshQuickNotes } as never };
const openTabsRef: { current: OpenTab[] } = { current: [] };

function Harness({ reloadTagSpace }: { reloadTagSpace?: () => void | Promise<void> }) {
  const noop = () => undefined;
  useSyncProgress({
    setSync: noop as never,
    setCloudEnabled: noop as never,
    setNotes: noop as never,
    setTreeNodes: noop as never,
    setOpenTabs: noop as never,
    setConflictSnapshotNotice: noop as never,
    setHistoryNoteId: noop as never,
    setHistoryOpen: noop as never,
    setNotice: noop as never,
    setTrashOpen: noop as never,
    showNoticeWithAction: noop as never,
    showNotice: noop as never,
    openSyncSettings: noop,
    quickNotesRef,
    openTabsRef,
    reloadTagSpace,
  });
  return null;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  emit = null;
  h.onSyncProgress.mockReset();
  h.onSyncProgress.mockImplementation(((cb: (progress: never) => void) => {
    emit = cb;
    return () => {};
  }) as never);
  refreshQuickNotes.mockReset();
  openTabsRef.current = [];
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  emit = null;
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** 任意非 done 阶段（真实枚举里叫 connect/download/upload/...；这里只验证「不是 done」这条判据）。 */
const inFlight = { phase: "syncing", message: "同步中..." } as never;
const done = { phase: "done", message: "同步完成" } as never;

describe("useSyncProgress 同步完成后刷新标签空间（261208）", () => {
  it("done 且无错误 ⇒ reloadTagSpace 恰好 1 次（小记列表照旧刷新）", async () => {
    const reloadTagSpace = vi.fn();
    act(() => root.render(createElement(Harness, { reloadTagSpace })));
    await act(async () => { emit!(done); await tick(); await tick(); });
    expect(reloadTagSpace).toHaveBeenCalledTimes(1);
    expect(refreshQuickNotes).toHaveBeenCalledTimes(1);
  });

  it("同步进行中（非 done）⇒ 0 次", async () => {
    const reloadTagSpace = vi.fn();
    act(() => root.render(createElement(Harness, { reloadTagSpace })));
    await act(async () => { emit!(inFlight); await tick(); });
    expect(reloadTagSpace).not.toHaveBeenCalled();
  });

  it("done 但带 error（失败分支）⇒ 0 次", async () => {
    const reloadTagSpace = vi.fn();
    act(() => root.render(createElement(Harness, { reloadTagSpace })));
    await act(async () => { emit!({ phase: "done", message: "同步失败", error: "boom" } as never); await tick(); await tick(); });
    expect(reloadTagSpace).not.toHaveBeenCalled();
  });

  it("宿主换了回调 ⇒ 用的是最新的那个（订阅 deps 为空，靠 ref 保鲜）", async () => {
    const stale = vi.fn();
    const latest = vi.fn();
    act(() => root.render(createElement(Harness, { reloadTagSpace: stale })));
    act(() => root.render(createElement(Harness, { reloadTagSpace: latest })));
    await act(async () => { emit!(done); await tick(); await tick(); });
    expect(stale).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledTimes(1);
  });

  it("宿主没传 reloadTagSpace（可选）⇒ done 不抛错", async () => {
    act(() => root.render(createElement(Harness)));
    await act(async () => { emit!(done); await tick(); await tick(); });
    expect(refreshQuickNotes).toHaveBeenCalledTimes(1);
  });
});
