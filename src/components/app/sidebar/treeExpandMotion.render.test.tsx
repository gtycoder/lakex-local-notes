// @vitest-environment jsdom
/**
 * 目录开合与拖拽变灰门的护栏。
 *
 * ① 拖拽变灰（.tree-row.dragging = opacity .38）只在**真拖拽**（越过 5px 阈值的 dragMoved）
 *    后出现 —— 旧实现按下即武装 ⇒ 每次点击/展开「闪一下灰」（用户报「打开都会闪烁一下」根因）。
 * ② jsdom 没有 Element.animate ⇒ 走**瞬时降级**：展开立刻有子树、收起立刻卸载，不留 is-animating/行内 height。
 * ③ 初始即打开（启动恢复/搜索展开）不播动画，与首次展开的 DOM 形态一致。
 * ④ 真机路径（WAAPI，仿思源）：高度 keyframes 0→内容高 / 内容高→0，fill:"both"；收起**动画结束才卸载**，
 *    动画期间不 cancel（cancel 会让 0 高度盒按全高绘出 = 一帧叠字）。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TreeRow } from "./TreeRow";
import type { TreeRowProps } from "./treeRowProps";
import type { TreeNode } from "../../../lib/types";

const node = (id: string, title: string): TreeNode => ({
  id, title, nodeType: "note", parentId: "p", sortOrder: 0,
} as unknown as TreeNode);

function makeProps(overrides: Partial<TreeRowProps> = {}): TreeRowProps {
  const n1 = node("n1", "子文档");
  return {
    treeIndex: {
      childrenByParent: new Map([["p", [n1]]]),
      visibleIds: new Set(["p", "n1"]),
      flat: [], depthById: new Map(),
    } as unknown as TreeRowProps["treeIndex"],
    query: "",
    activeId: null,
    contextId: null,
    expanded: new Set<string>(["p"]),
    draggingId: "p",
    dragMoved: false,
    dropTarget: null,
    dropParentId: null,
    draggedParentId: null,
    releasingId: null,
    editingId: null,
    onBeginRename: () => {},
    onPointerDown: () => {},
    consumeSuppressedClick: () => false,
    onContext: () => {},
    onContextMenu: () => {},
    onCreateMenu: () => {},
    onToggle: () => {},
    onSelect: () => {},
    onIconClick: () => {},
    lockedNoteIds: new Set<string>(),
    selectedIds: new Set<string>(),
    onRowClick: () => {},
    node: node("p", "父级"),
    depth: 0,
    ...overrides,
  };
}

describe("目录开合（仿思源 WAAPI）与拖拽变灰门", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    vi.useFakeTimers();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("① 未越过阈值（dragMoved=false/缺省）不加 dragging 类；dragMoved=true 才变灰", () => {
    act(() => root.render(createElement(TreeRow, makeProps())));
    expect(host.querySelector('[data-tree-node-id="p"]')!.className).not.toContain("dragging");
    act(() => root.render(createElement(TreeRow, makeProps({ dragMoved: undefined }))));
    expect(host.querySelector('[data-tree-node-id="p"]')!.className).not.toContain("dragging");
    act(() => root.render(createElement(TreeRow, makeProps({ dragMoved: true }))));
    expect(host.querySelector('[data-tree-node-id="p"]')!.className).toContain("dragging");
  });

  it("② 开合瞬时：展开即有子树，收起立即卸载（不残留 is-animating / 行内 height）", () => {
    act(() => root.render(createElement(TreeRow, makeProps())));
    const box = host.querySelector(".tree-children") as HTMLElement;
    expect(box).not.toBeNull();
    expect(host.querySelectorAll(".tree-children .tree-row").length).toBe(1);
    // 没有任何动画态残留（高度动画已删：若回归，这里会出现 is-animating 或行内 height）
    expect(box.className).not.toContain("is-animating");
    expect(box.style.height).toBe("");
    // 收起：同一帧卸载，不需要等 transitionend/兜底定时器
    act(() => root.render(createElement(TreeRow, makeProps({ expanded: new Set<string>() }))));
    expect(host.querySelector(".tree-children")).toBeNull();
  });

  it("④ WAAPI：收起先动画、结束才卸载；展开从 0 长到内容高（fill both，不提前 cancel）", async () => {
    type FakeAnim = { finished: Promise<void>; cancel: () => void; resolve: () => void };
    const created: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions; anim: FakeAnim }> = [];
    const original = Element.prototype.animate;
    (Element.prototype as unknown as { animate: unknown }).animate = function (this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      let resolve!: () => void;
      const finished = new Promise<void>((r) => { resolve = r; });
      const anim: FakeAnim = { finished, cancel: vi.fn(), resolve };
      created.push({ keyframes, options, anim });
      return anim;
    };
    try {
      // 初始打开：不播动画
      act(() => root.render(createElement(TreeRow, makeProps())));
      expect(created.length).toBe(0);
      // 收起：高度动画（第一条）先于 chevron 旋转动画
      act(() => root.render(createElement(TreeRow, makeProps({ expanded: new Set<string>() }))));
      const heightCall = created.find((c) => c.keyframes.some((k) => "height" in k));
      expect(heightCall, "收起应创建高度动画").toBeTruthy();
      expect(heightCall!.options.fill).toBe("both");
      expect(heightCall!.keyframes[heightCall!.keyframes.length - 1]).toMatchObject({ height: "0px" });
      // 动画没结束前子树还在（不能提前卸载）
      expect(host.querySelector(".tree-children")).not.toBeNull();
      await act(async () => { heightCall!.anim.resolve(); await Promise.resolve(); });
      expect(host.querySelector(".tree-children")).toBeNull();
      // 再次展开：从 0 起播
      act(() => root.render(createElement(TreeRow, makeProps({ expanded: new Set<string>(["p"]) }))));
      const expandCall = created.filter((c) => c.keyframes.some((k) => "height" in k)).at(-1);
      expect(expandCall!.keyframes[0]).toMatchObject({ height: "0px" });
      expect(host.querySelector(".tree-children")).not.toBeNull();
    } finally {
      (Element.prototype as unknown as { animate: unknown }).animate = original;
    }
  });

  it("③ 初始打开与再次展开同一形态（没有「首开/初始打开」两套分支）", () => {
    act(() => root.render(createElement(TreeRow, makeProps())));
    const first = host.querySelector(".tree-children") as HTMLElement;
    expect(first.className).not.toContain("is-animating");
    act(() => root.render(createElement(TreeRow, makeProps({ expanded: new Set<string>() }))));
    expect(host.querySelector(".tree-children")).toBeNull();
    act(() => root.render(createElement(TreeRow, makeProps({ expanded: new Set<string>(["p"]) }))));
    const again = host.querySelector(".tree-children") as HTMLElement;
    expect(again).not.toBeNull();
    expect(again.className).not.toContain("is-animating");
    expect(again.style.height).toBe("");
  });
});
