// @vitest-environment jsdom
/**
 * 261208 D1：菜单/气泡退场相位（对话框仍关闭即卸载）。
 *
 * 断言的核心是**挂载时序**：open 落下后表面还要在 DOM 里留一段（.is-leaving 播 ln-surface-out），
 * 等 animationend 或 150ms 兜底才卸载。jsdom 不跑 CSS 动画 ⇒ 这里的「150ms 兜底」就是真机兜底路径，
 * 「animationend」用例则覆盖正常浏览器（以及 reduced-motion 下 1ms 动画）的快速收尾。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, Menu, Popover } from "./Overlay";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  vi.unstubAllGlobals();
});

/** 用 open 受控的宿主重渲染，模拟调用方在 onDismiss 里 setOpen(false)。 */
function renderSurface(kind: "menu" | "popover" | "dialog", open: boolean, onDismiss?: () => void) {
  const Comp = kind === "menu" ? Menu : kind === "popover" ? Popover : Dialog;
  act(() => {
    root.render(
      createElement(Comp, {
        open,
        onDismiss: () => onDismiss?.(),
        label: "浮层",
        children: createElement("button", { type: "button" }, "选项"),
      }),
    );
  });
}

/** 受控宿主：onDismiss 真的把 open 置 false —— 外点 / Esc 走的就是这条真实回环。 */
function renderAuto(kind: "menu" | "popover" | "dialog") {
  function Harness() {
    const [open, setOpen] = useState(true);
    const props = {
      open,
      onDismiss: () => setOpen(false),
      label: "浮层",
      children: createElement("button", { type: "button" }, "选项"),
    };
    return kind === "menu"
      ? createElement(Menu, props)
      : kind === "popover"
        ? createElement(Popover, props)
        : createElement(Dialog, props);
  }
  act(() => { root.render(createElement(Harness)); });
}

const surface = () => document.querySelector<HTMLElement>(".ln-overlay-surface");
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("菜单/气泡退场：先留相位再卸载", () => {
  it("外点关闭后仍挂载（带 is-leaving），150ms 才移除", () => {
    renderAuto("menu");
    expect(surface()).not.toBeNull();
    // 外点：capture 阶段 mousedown（与真实外点同一条判据）
    act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
    expect(surface(), "外点后不能立刻卸载——退场动画要看得见").not.toBeNull();
    expect(surface()!.classList.contains("is-leaving")).toBe(true);
    advance(149);
    expect(surface(), "149ms 时仍在播").not.toBeNull();
    advance(1);
    expect(surface(), "150ms 兜底到点后卸载").toBeNull();
  });

  it("Esc 关闭走同一条退场（不是直接卸载）", () => {
    renderAuto("popover");
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(surface()!.classList.contains("is-leaving")).toBe(true);
    advance(150);
    expect(surface()).toBeNull();
  });

  it("选中项后关闭（调用方 setOpen(false)）同样留相位", () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      return createElement(Menu, {
        open,
        onDismiss: () => setOpen(false),
        label: "菜单",
        children: createElement("button", { type: "button", onClick: () => setOpen(false) }, "选项"),
      });
    }
    act(() => { root.render(createElement(Harness)); });
    act(() => { surface()!.querySelector("button")!.click(); });
    expect(surface()!.classList.contains("is-leaving")).toBe(true);
    advance(150);
    expect(surface()).toBeNull();
  });

  it("animationend 先到就先收（正常浏览器 / reduced-motion 下 1ms 动画的路径）", () => {
    renderSurface("menu", true);
    renderSurface("menu", false);
    expect(surface()).not.toBeNull();
    act(() => { surface()!.dispatchEvent(new Event("animationend")); });
    expect(surface(), "animationend 后不必再等兜底计时").toBeNull();
  });

  it("退场途中重新打开同一菜单：撤销退场，不闪也不丢", () => {
    renderSurface("menu", true);
    renderSurface("menu", false);
    expect(surface()!.classList.contains("is-leaving")).toBe(true);
    renderSurface("menu", true);
    expect(surface()!.classList.contains("is-leaving")).toBe(false);
    advance(300);
    expect(surface(), "重开后不能被上一轮的兜底计时卸掉").not.toBeNull();
  });

  it("退场途中父级整块卸载：同步摘除，不卡住", () => {
    renderSurface("menu", true);
    renderSurface("menu", false);
    expect(surface()).not.toBeNull();
    act(() => { root.render(null); });
    expect(surface()).toBeNull();
    advance(300);
    expect(surface()).toBeNull();
  });
});

describe("对话框不在本次范围内（关闭仍立即卸载）", () => {
  it("Esc 关闭对话框：当场移除遮罩，没有 is-leaving 相位", () => {
    renderAuto("dialog");
    expect(document.querySelector(".ln-scrim")).not.toBeNull();
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.querySelector(".ln-scrim"), "对话框关闭不许等 150ms").toBeNull();
    expect(document.querySelector(".is-leaving")).toBeNull();
    advance(300);
    expect(document.querySelector(".ln-scrim")).toBeNull();
  });

  it("对话框的 open 落下也同步卸载（不残留退场 DOM）", () => {
    renderSurface("dialog", true);
    renderSurface("dialog", false);
    expect(document.querySelector(".ln-scrim")).toBeNull();
  });
});

describe("退场样式契约（overlay.css）", () => {
  // jsdom 环境里 import.meta.url 不是 file://（见 sidebarMarkdownImport.render.test.tsx 同口径）：按仓库根解析。
  const overlayCss = readFileSync(path.resolve("src/styles/overlay.css"), "utf8");
  /** 取「从匹配处开始的那一对大括号」里的原文（@keyframes 里面还有一层 from/to，不能用 [^}]* 糊）。 */
  const blockOf = (pattern: RegExp): string => {
    const hit = pattern.exec(overlayCss);
    if (!hit) return "";
    const open = overlayCss.indexOf("{", hit.index);
    let depth = 0;
    for (let i = open; i < overlayCss.length; i += 1) {
      if (overlayCss[i] === "{") depth += 1;
      else if (overlayCss[i] === "}") {
        depth -= 1;
        if (depth === 0) return overlayCss.slice(open, i + 1);
      }
    }
    return "";
  };

  it("out 动画只动 opacity/transform，不碰布局属性", () => {
    const out = blockOf(/@keyframes\s+ln-surface-out/);
    expect(out, "缺少 ln-surface-out").not.toBe("");
    expect(out).toContain("opacity");
    expect(out).toContain("transform: scale(.98)");
    expect(out).not.toMatch(/(?:^|[;{])\s*(width|height|top|left|margin|padding|font-size|background|border|filter)\s*:/);
  });

  it("退场规则：时长走 --lake-motion-quick，且期间不吃点击", () => {
    const leaving = blockOf(/\.ln-overlay-surface\.is-leaving\s*\{/);
    expect(leaving).not.toBe("");
    expect(leaving).toContain("animation: ln-surface-out var(--lake-motion-quick)");
    expect(leaving).toContain("pointer-events: none");
  });

  it("菜单/气泡入场也收进 quick 档；对话框/面板仍 250ms（范围不外溢）", () => {
    expect(blockOf(/\.ln-overlay-surface\s*\{/)).toContain("animation: ln-surface-in var(--lake-motion-quick)");
    // 对话框与遮罩条目仍走 fast/panel（250ms），本批不改。
    expect(overlayCss).toMatch(/\.ln-scrim\s*\{[\s\S]*?animation:\s*ln-scrim-in\s+var\(--lake-motion-fast\)/);
    expect(overlayCss).toMatch(/\.ln-scrim > section:not\(\.floating-dialog\)\s*\{[^}]*?animation:\s*ln-dialog-in\s+var\(--lake-motion-panel\)/);
    // 抬层变体不受影响（对话框内菜单仍要盖住 dialog）
    expect(overlayCss).toContain(".ln-overlay-surface.ln-overlay-surface--raised");
  });
});
