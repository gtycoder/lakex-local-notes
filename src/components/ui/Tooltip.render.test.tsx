// @vitest-environment jsdom
/**
 * Tooltip 原语行为护栏（261209 D3）：
 *  ① pointerenter / focus 后 **300ms** 才出现，提前离开/失焦不显示；
 *  ② pointerleave / blur 立即隐藏；Esc 隐藏且不会自己再弹；
 *  ③ trigger 的原生 title 被移除（防双提示），原有 aria-label 不被覆盖、缺失时用提示文字补；
 *  ④ 气泡本体 role="tooltip"、复用 kit 的 .ln-tip 表面（不新建第二套气泡）；关闭即卸载；
 *  ⑤ 卸载时清计时器，不会再冒出一个无主气泡。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TOOLTIP_DELAY_MS, Tooltip } from "./Tooltip";

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom 没有 ResizeObserver：usePopoverPosition 在挂载表面时用它监听尺寸变化。
  if (typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver !== "function") {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
});

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function render(node: React.ReactNode): void {
  act(() => root!.render(node));
}

function button(): HTMLButtonElement {
  return host!.querySelector<HTMLButtonElement>("button")!;
}

function firePointer(target: Element, type: "pointerover" | "pointerout"): void {
  act(() => {
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget: null }));
  });
}

function fireFocus(target: Element, type: "focusin" | "focusout"): void {
  act(() => {
    target.dispatchEvent(new FocusEvent(type, { bubbles: true }));
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

const tip = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="tooltip"]');

describe("Tooltip 延迟与显隐", () => {
  it("pointerenter 后 300ms 才出现；提前离开不出现；pointerleave 立即隐藏", async () => {
    render(<Tooltip label="保存文档（⌘S）"><button type="button" title="保存文档（⌘S）">保存</button></Tooltip>);
    const trigger = button();

    firePointer(trigger, "pointerover");
    await advance(TOOLTIP_DELAY_MS - 1);
    expect(tip()).toBeNull();
    await advance(1);
    expect(tip()).not.toBeNull();
    expect(tip()!.textContent).toBe("保存文档（⌘S）");
    expect(tip()!.className).toContain("ln-tip");

    firePointer(trigger, "pointerout");
    expect(tip()).toBeNull();

    // 再悬停但在 300ms 内离开：计时器必须被清掉，不能迟到弹出。
    firePointer(trigger, "pointerover");
    await advance(TOOLTIP_DELAY_MS - 50);
    firePointer(trigger, "pointerout");
    await advance(TOOLTIP_DELAY_MS);
    expect(tip()).toBeNull();
  });

  it("focus 后 300ms 出现；blur 立即隐藏（键盘可达）", async () => {
    render(<Tooltip label="更多"><button type="button">⋯</button></Tooltip>);
    const trigger = button();

    fireFocus(trigger, "focusin");
    await advance(TOOLTIP_DELAY_MS);
    expect(tip()).not.toBeNull();

    fireFocus(trigger, "focusout");
    expect(tip()).toBeNull();
  });

  it("Esc 隐藏，且不会因为仍悬停而自己再弹；重新进入才再显示", async () => {
    render(<Tooltip label="新建子项"><button type="button">＋</button></Tooltip>);
    const trigger = button();

    firePointer(trigger, "pointerover");
    await advance(TOOLTIP_DELAY_MS);
    expect(tip()).not.toBeNull();

    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(tip()).toBeNull();
    await advance(TOOLTIP_DELAY_MS * 2);
    expect(tip()).toBeNull();

    firePointer(trigger, "pointerout");
    firePointer(trigger, "pointerover");
    await advance(TOOLTIP_DELAY_MS);
    expect(tip()).not.toBeNull();
  });

  it("计时器未到点前按 Esc 也取消（不会 300ms 后照样弹出）", async () => {
    render(<Tooltip label="取消"><button type="button">C</button></Tooltip>);
    const trigger = button();
    fireFocus(trigger, "focusin");
    await advance(TOOLTIP_DELAY_MS - 100);
    act(() => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await advance(TOOLTIP_DELAY_MS);
    expect(tip()).toBeNull();
  });

  it("显示期滚动即隐藏（锚点已离开原位，不悬空挂着）", async () => {
    render(<Tooltip label="设置图标"><button type="button">⚙</button></Tooltip>);
    const trigger = button();
    firePointer(trigger, "pointerover");
    await advance(TOOLTIP_DELAY_MS);
    expect(tip()).not.toBeNull();

    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(tip()).toBeNull();
  });
});

describe("Tooltip 无障碍与表面", () => {
  it("原生 title 被移除；缺失 aria-label 时用提示文字补", () => {
    render(<Tooltip label="设置图标"><button type="button" title="设置图标">⚙</button></Tooltip>);
    const trigger = button();
    expect(trigger.hasAttribute("title")).toBe(false);
    expect(trigger.getAttribute("aria-label")).toBe("设置图标");
  });

  it("原有 aria-label 不被更短的提示文字覆盖", () => {
    render(<Tooltip label="更多"><button type="button" title="更多" aria-label="更多操作">⋯</button></Tooltip>);
    const trigger = button();
    expect(trigger.hasAttribute("title")).toBe(false);
    expect(trigger.getAttribute("aria-label")).toBe("更多操作");
  });

  it("气泡本体 role=tooltip / aria-hidden 正确，表面仍是 ln-tip（不新建第二套气泡）", async () => {
    render(<Tooltip label="全文搜索（⇧⌘F）"><button type="button" aria-label="全文搜索">🔍</button></Tooltip>);
    firePointer(button(), "pointerover");
    await advance(TOOLTIP_DELAY_MS);
    const el = tip()!;
    expect(el.getAttribute("role")).toBe("tooltip");
    expect(el.getAttribute("aria-hidden")).toBe("false");
    expect(el.classList.contains("ln-tip")).toBe(true);
    expect(el.classList.contains("ln-tip--tooltip")).toBe(true);
    // 外层只是 Overlay 的定位壳（层序/入场内联），视觉全在 .ln-tip 上。
    const surface = el.closest(".ln-tooltip-layer");
    expect(surface).not.toBeNull();
    expect(surface!.classList.contains("ln-overlay-surface")).toBe(true);
    // 关闭即整段卸载（不存在残留的 aria-hidden 节点）。
    firePointer(button(), "pointerout");
    expect(tip()).toBeNull();
  });

  it("透传 trigger 自带的 ref（调用方仍能拿到节点，例如锚点定位）", () => {
    const ref = { current: null as HTMLButtonElement | null };
    render(<Tooltip label="透传"><button type="button" ref={ref}>R</button></Tooltip>);
    expect(ref.current).toBe(host!.querySelector("button"));
  });

  it("多子节点/非元素子节点时退化为原样渲染，不抛错也不加 aria", () => {
    render(<Tooltip label="不该用"><button type="button">A</button><button type="button">B</button></Tooltip>);
    expect(host!.querySelectorAll("button")).toHaveLength(2);
    expect(host!.querySelector("button")!.hasAttribute("aria-label")).toBe(false);
  });
});

describe("Tooltip 定位（上方优先 / 放不下翻下方 / 水平居中）", () => {
  it("空间够时贴锚点上方；贴顶时翻到下方；水平居中（镜像坐标 → CSS bottom）", async () => {
    const w = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!;
    const h = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 120 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 30 });
    try {
      render(<Tooltip label="定位"><button type="button">P</button></Tooltip>);
      const trigger = button();
      const rect = (top: number, bottom: number): DOMRect => ({
        top, bottom, left: 400, right: 420, x: 400, y: top, width: 20, height: bottom - top, toJSON: () => ({}),
      }) as DOMRect;
      trigger.getBoundingClientRect = () => rect(700, 720);
      firePointer(trigger, "pointerover");
      await advance(TOOLTIP_DELAY_MS);

      const surface = tip()!.closest<HTMLElement>(".ln-tooltip-layer")!;
      const viewport = window.innerHeight;
      // 上方：真实 top = 700 - 6(gap) - 30(高) = 664；镜像 top = H - 664 - 30 = 74，落在 CSS bottom。
      expect(surface.style.top).toBe("auto");
      expect(surface.style.bottom).toBe(viewport - 664 - 30 + "px");
      expect(surface.style.left).toBe(350 + "px"); // 水平居中：400 + 20/2 - 120/2

      // 贴顶：上方放不下 ⇒ 翻到下方（真实 top = 20 + 6 = 26）。
      trigger.getBoundingClientRect = () => rect(0, 20);
      act(() => { window.dispatchEvent(new Event("resize")); });
      expect(surface.style.bottom).toBe(viewport - 26 - 30 + "px");
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", w);
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", h);
    }
  });
});

describe("Tooltip 清理", () => {
  it("卸载时清掉未到点的计时器与已打开的气泡", async () => {
    render(<Tooltip label="清理"><button type="button">X</button></Tooltip>);
    firePointer(button(), "pointerover");
    await advance(TOOLTIP_DELAY_MS - 100);

    act(() => root!.unmount());
    root = null;
    await advance(TOOLTIP_DELAY_MS * 2);
    expect(tip()).toBeNull();

    // 已打开时卸载同样不留下 portal。
    root = createRoot(host!);
    render(<Tooltip label="已打开"><button type="button">Y</button></Tooltip>);
    firePointer(button(), "pointerover");
    await advance(TOOLTIP_DELAY_MS);
    expect(tip()).not.toBeNull();
    act(() => root!.unmount());
    root = null;
    expect(tip()).toBeNull();
  });
});
