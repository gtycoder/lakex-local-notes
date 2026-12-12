// @vitest-environment jsdom
/**
 * 261208 D1：标签条两处菜单（「▾ 切换标签」浮层 / 标签右键菜单）改成「常驻组件 + 传 open」
 * ⇒ 关闭时先播 150ms 退场（.is-leaving）再卸载，不再随条件渲染整块消失。
 *
 * 同时锁常驻化后最容易坏的两点：① 没打开过不占 DOM；② 退场相位仍用打开时算好的坐标。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabStrip, type TabStripProps } from "./TabStrip";
import type { TabInfo } from "./MultiTabEditor";

const noop = () => undefined;
const TABS: TabInfo[] = [
  { noteId: "n1", title: "第一篇", content: "" },
  { noteId: "n2", title: "第二篇", content: "" },
];

function stripProps(overrides: Partial<TabStripProps> = {}): TabStripProps {
  return {
    tabs: TABS,
    activeNoteId: "n1",
    pinned: new Set<string>(),
    splitPair: null,
    splitFirstNote: null,
    splitActive: false,
    splitLeftTab: null,
    splitRightTab: null,
    onTabChange: noop,
    onTabClose: noop,
    onTogglePin: noop,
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
  // jsdom 没有 scrollIntoView：标签条在 activeId 变化时会调它。
  Element.prototype.scrollIntoView = vi.fn();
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

const render = (props: TabStripProps) => act(() => { root.render(<TabStrip {...props} />); });
const switcherMenu = () => document.querySelector<HTMLElement>(".tab-switcher-menu");
const ctxMenu = (text: string) => [...document.querySelectorAll<HTMLElement>(".context-menu")].find((m) => m.textContent?.includes(text)) ?? null;
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("标签条菜单常驻化：关闭留 150ms 退场", () => {
  it("「▾ 切换标签」浮层：打开前不占 DOM；关闭时留相位与坐标，150ms 才卸载", () => {
    render(stripProps());
    expect(switcherMenu(), "打开前不能有菜单 DOM").toBeNull();

    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label^="切换标签"]');
    expect(trigger).not.toBeNull();
    act(() => trigger!.click());
    const surface = switcherMenu();
    expect(surface).not.toBeNull();
    expect(surface!.style.top).not.toBe("");
    expect(surface!.style.width).not.toBe("");

    // 外点（与真实关闭同一条判据：Overlay 的 capture mousedown）
    act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
    const leaving = switcherMenu();
    expect(leaving, "关闭后不能立刻卸载——退场动画要看得见").not.toBeNull();
    expect(leaving!.classList.contains("is-leaving")).toBe(true);
    // 退场相位坐标仍在（归零会让 fixed 表面跳到文档流位置）
    expect(leaving!.style.top).toBe(surface!.style.top);
    expect(leaving!.style.right).toBe(surface!.style.right);
    advance(149);
    expect(switcherMenu()).not.toBeNull();
    advance(1);
    expect(switcherMenu()).toBeNull();
  });

  it("标签右键菜单：关闭后仍挂载 + 带坐标，150ms 才卸载", () => {
    render(stripProps());
    expect(ctxMenu("钉住")).toBeNull();

    const tab = document.querySelector<HTMLElement>('[data-note-id="n2"]');
    expect(tab).not.toBeNull();
    act(() => {
      tab!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 120 }));
    });
    const surface = ctxMenu("钉住");
    expect(surface).not.toBeNull();
    expect(surface!.style.left).not.toBe("");

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    const leaving = ctxMenu("钉住");
    expect(leaving, "Esc 后不能立刻卸载").not.toBeNull();
    expect(leaving!.classList.contains("is-leaving")).toBe(true);
    expect(leaving!.textContent, "退场相位内容还在（不能先空掉再淡出）").toContain("关闭");
    expect(leaving!.style.left).toBe(surface!.style.left);
    advance(150);
    expect(ctxMenu("钉住")).toBeNull();
  });
});
