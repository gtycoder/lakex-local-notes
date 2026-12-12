// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 261208 日记正文刷新护栏：`DiaryWorkspace` 主区的 `EditorTab` 必须靠 **key 里的 reloadKey** 重挂载。
 *
 * 为什么必须重挂载：`useSyncProgress` 的 done 分支只把新正文写进 tab 的 `content` 并 `reloadKey+1`
 * （src/hooks/useSyncProgress.ts），而 `EditorTab` 的初始化 effect 不把 `content` 放进 deps
 * （src/features/editor/EditorTab.tsx），文档空间正是靠 `MultiTabEditor` 的
 * `key=noteId-reloadKey` 消费这次外部刷新。日记这边此前 key 只有 noteId ⇒ 停着不动时正文永远旧。
 *
 * 这里 mock 掉 lazy 的 EditorTab（**不拉内核进 jsdom/首屏图**）：数 `useEffect([])` 次数 = 挂载次数。
 * 源码钉法会「改了 key 写法却漏了运行期行为」，所以用真实 render；mock 只替换内核那一层。
 */
const h = vi.hoisted(() => ({ mounts: [] as Array<{ noteId: string; content?: string }> }));

vi.mock("../editor/EditorTab", async () => {
  const { createElement, useEffect } = await import("react");
  function MockEditorTab(props: { noteId: string; content?: string }) {
    useEffect(() => { h.mounts.push({ noteId: props.noteId, content: props.content }); }, []);
    return createElement("div", { "data-mock-editor": props.noteId }, props.content ?? "");
  }
  return { EditorTab: MockEditorTab };
});

import { DiaryWorkspace, type DiaryWorkspaceProps } from "./DiaryWorkspace";
import { formatDiaryDateKey } from "../../core/diary";
import type { TreeNode } from "../../lib/types";

const today = formatDiaryDateKey();
const node = (patch: Partial<TreeNode> & Pick<TreeNode, "id" | "parentId" | "nodeType" | "title">): TreeNode => ({
  workspaceId: "ws", noteFileId: null, sortOrder: 0,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", isConflict: false,
  ...patch,
});

/** 最小树：日记本 → 今年 → 本月 → 今天那篇（documentId = note-today）。 */
function diaryTree(): TreeNode[] {
  return [
    node({ id: "nb-diary", parentId: null, nodeType: "notebook", title: "日记", space: "diary" }),
    node({ id: "y-now", parentId: "nb-diary", nodeType: "group", title: today.slice(0, 4) }),
    node({ id: "m-now", parentId: "y-now", nodeType: "group", title: today.slice(5, 7) }),
    node({ id: "e-today", parentId: "m-now", nodeType: "note", title: today, noteFileId: "note-today" }),
  ];
}

function props(overrides: Partial<DiaryWorkspaceProps> = {}): DiaryWorkspaceProps {
  return {
    active: true,
    treeNodes: diaryTree(),
    activeNoteId: "note-today",
    tabs: [],
    lockedNoteIds: new Set<string>(),
    tocEnabled: true,
    outlineEnhance: false,
    editorPrefs: { fontSize: 14 },
    onConvertEntry: vi.fn(),
    onConvertToQuickNote: vi.fn(),
    onDeleteEntry: vi.fn(),
    onRenameNotebook: vi.fn(async () => undefined),
    onSetNotebookIcon: vi.fn(async () => undefined),
    onCreateEntry: vi.fn(),
    onOpenEntry: vi.fn(),
    onWriteToday: vi.fn(),
    onOpenSearch: vi.fn(),
    onContentChange: vi.fn(),
    onEditorReady: vi.fn(),
    onReloadNote: vi.fn(),
    ...overrides,
  };
}

/** 同步 done 分支形状：只改 content + reloadKey（noteId 不变）。 */
const diaryTab = (content: string, reloadKey?: number) => ({
  noteId: "note-today", title: today, content, reloadKey,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  h.mounts = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

/** 渲染一帧并等 lazy EditorTab 解析完。 */
async function renderTab(tab: ReturnType<typeof diaryTab>) {
  const merged = props({ tabs: [tab] });
  act(() => root.render(createElement(DiaryWorkspace, merged)));
  await act(async () => { await flush(); await flush(); });
  return merged;
}

describe("日记正文随同步外部刷新（key = noteId-reloadKey）", () => {
  it("同一 noteId、reloadKey 变 ⇒ EditorTab 重新挂载并取新正文", async () => {
    const merged = await renderTab(diaryTab("<p>old</p>", 0));
    expect(h.mounts).toHaveLength(1);
    expect(h.mounts[0]).toEqual({ noteId: "note-today", content: "<p>old</p>" });

    // 同步 done：useSyncProgress 对 tab 只做 { content: 新, reloadKey: +1 }
    act(() => { root.render(createElement(DiaryWorkspace, { ...merged, tabs: [diaryTab("<p>new</p>", 1)] })); });
    await act(async () => { await flush(); });

    expect(h.mounts, "key 丢了 reloadKey ⇒ 这里仍是 1 次（正文停留旧值）").toHaveLength(2);
    expect(h.mounts[1]).toEqual({ noteId: "note-today", content: "<p>new</p>" });
  });

  it("只改 content、reloadKey 没变 ⇒ 不重挂载（重载判据只认 reloadKey，避免每次渲染都重建内核）", async () => {
    const merged = await renderTab(diaryTab("<p>old</p>", 0));
    expect(h.mounts).toHaveLength(1);
    act(() => { root.render(createElement(DiaryWorkspace, { ...merged, tabs: [diaryTab("<p>draft-save</p>", 0)] })); });
    await act(async () => { await flush(); });
    expect(h.mounts).toHaveLength(1);
  });
});
