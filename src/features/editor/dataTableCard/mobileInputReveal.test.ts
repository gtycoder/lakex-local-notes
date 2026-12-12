// @vitest-environment jsdom
/**
 * 移动端卡内输入跟随（键盘 / dock 不遮挡当前输入）——纯几何 + 生命周期护栏。
 *
 * jsdom 没有布局（所有 rect 都是 0）⇒ 只测可判定的部分：
 *  ① revealDeltaOf 的方向/边距（滚多少、往哪滚）；
 *  ② isCardControl 的判据（只跟表单控件）；
 *  ③ installMobileInputReveal 可安装/可卸载、聚焦卡外控件不炸（不读布局）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installMobileInputReveal, isCardControl, revealDeltaOf } from "./mobileInputReveal";

const box = (top: number, right: number, bottom: number, left: number) => ({ top, right, bottom, left });

describe("revealDeltaOf", () => {
  it("目标在容器右下之外：正 delta（往右下滚）", () => {
    expect(revealDeltaOf(box(180, 300, 220, 260), box(0, 280, 200, 0), 16)).toEqual({ left: 36, top: 36 });
  });

  it("目标在容器左上之外：负 delta（往左上滚）", () => {
    expect(revealDeltaOf(box(-20, 40, 10, 4), box(0, 280, 200, 0), 16)).toEqual({ left: -12, top: -36 });
  });

  it("目标已完整在可视盒（含边距）内：不滚", () => {
    expect(revealDeltaOf(box(60, 120, 100, 20), box(0, 280, 200, 0), 16)).toEqual({ left: 0, top: 0 });
  });

  it("刚好卡在边距上也算可见（不产生抖动）", () => {
    expect(revealDeltaOf(box(16, 264, 184, 16), box(0, 280, 200, 0), 16)).toEqual({ left: 0, top: 0 });
  });
});

describe("isCardControl", () => {
  it("只认 input / select / textarea", () => {
    expect(isCardControl(document.createElement("input"))).toBe(true);
    expect(isCardControl(document.createElement("select"))).toBe(true);
    expect(isCardControl(document.createElement("textarea"))).toBe(true);
    expect(isCardControl(document.createElement("button"))).toBe(false);
    expect(isCardControl(null)).toBe(false);
  });
});

describe("installMobileInputReveal", () => {
  let host: HTMLDivElement;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
  });
  afterEach(() => {
    host.remove();
  });

  it("可安装 / 可卸载；卡外控件聚焦不报错", () => {
    const input = document.createElement("input");
    host.appendChild(input);
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    const uninstall = installMobileInputReveal(host);
    expect(() => {
      input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      outside.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      window.dispatchEvent(new Event("resize"));
    }).not.toThrow();
    // 卸载会清掉排着的 280ms 跟随定时器（组件卸载 / 退出编辑态）。
    expect(() => uninstall()).not.toThrow();
    outside.remove();
  });
});
