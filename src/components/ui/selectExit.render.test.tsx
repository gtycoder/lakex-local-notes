// @vitest-environment jsdom
/**
 * 261208 D1：Select（共享下拉原语）的弹层改成「常驻组件 + 传 open.external」。
 *
 * 它本来就是非受控原语（内部 open state），所以只把弹层从「{open && <Menu/>}」改成
 * 「<Menu open={open}/>」：关闭路径（外点 / Esc / 选中项）都表现为 open 落下 ⇒ 走 Overlay 的 150ms 退场。
 * 这里锁退场时序 + 退场期坐标不归零 + 选中后焦点仍回触发器（既有语义不变）。
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Select } from "./Select";

const OPTIONS = [
  { value: "a", label: "选项 A" },
  { value: "b", label: "选项 B" },
];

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

const menu = () => document.querySelector<HTMLElement>(".ln-menu");
const trigger = () => document.querySelector<HTMLButtonElement>(".ln-select");
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

function renderSelect(onChange: (value: string) => void = () => undefined) {
  act(() => {
    root.render(<Select value="a" options={OPTIONS} onChange={onChange} label="示例选项" />);
  });
}

describe("Select 弹层常驻化：关闭留 150ms 退场", () => {
  it("打开前不占 DOM；外点关闭后仍挂载（带坐标），150ms 才卸载", () => {
    renderSelect();
    expect(menu(), "打开前不能有弹层 DOM").toBeNull();

    act(() => trigger()!.click());
    const surface = menu();
    expect(surface).not.toBeNull();
    expect(surface!.style.left).not.toBe("");
    expect(trigger()!.getAttribute("aria-expanded")).toBe("true");

    act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
    const leaving = menu();
    expect(leaving, "关闭后不能立刻卸载——退场动画要看得见").not.toBeNull();
    expect(leaving!.classList.contains("is-leaving")).toBe(true);
    // 退场相位坐标仍在（归零会让 fixed 表面跳到文档流位置）
    expect(leaving!.style.left).toBe(surface!.style.left);
    expect(leaving!.style.top).toBe(surface!.style.top);
    expect(trigger()!.getAttribute("aria-expanded")).toBe("false");
    advance(149);
    expect(menu()).not.toBeNull();
    advance(1);
    expect(menu()).toBeNull();
  });

  it("选中一项：onChange 立刻生效，弹层留 150ms 退场，焦点先回触发器", () => {
    const onChange = vi.fn();
    renderSelect(onChange);
    act(() => trigger()!.click());
    const option = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((el) => el.textContent?.includes("选项 B"));
    expect(option).not.toBeNull();
    act(() => option!.click());

    expect(onChange).toHaveBeenCalledWith("b");
    expect(document.activeElement).toBe(trigger());
    const leaving = menu();
    expect(leaving, "选中后同样要播退场").not.toBeNull();
    expect(leaving!.classList.contains("is-leaving")).toBe(true);
    advance(150);
    expect(menu()).toBeNull();
  });

  it("退场途中重新打开：撤销退场，不闪也不丢", () => {
    renderSelect();
    act(() => trigger()!.click());
    act(() => { document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
    expect(menu()!.classList.contains("is-leaving")).toBe(true);
    act(() => trigger()!.click());
    expect(menu()!.classList.contains("is-leaving")).toBe(false);
    advance(300);
    expect(menu()).not.toBeNull();
  });
});
