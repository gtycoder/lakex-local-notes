import { useRef } from "react";

/**
 * 261208 D1：把「最后一次非空值」留给退场相位（常驻浮层专用）。
 *
 * 菜单/气泡改成「常驻 + 传 open」后，关闭瞬间表面还要在 DOM 里留 150ms 播退场
 * （Overlay 的 .is-leaving）。可定位状态（usePopoverPosition 的 style）是按 open 归零的：
 * open 一落下就返回 null ⇒ fixed 表面会掉回文档流的静态位置，视觉上"跳一下"。
 * 统一在这里保留上一次真正算好的值：关闭期间继续用旧坐标，重新打开时
 * usePopoverPosition 会在 layout effect 里立刻算出新坐标（绘帧前），不会闪。
 */
export function useHeldValue<T>(value: T | null | undefined): T | undefined {
  const held = useRef<T | undefined>(undefined);
  if (value !== null && value !== undefined) held.current = value;
  return value ?? held.current;
}
