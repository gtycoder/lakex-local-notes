/**
 * 浮层提示原语（D3，261209）：把原生 `title` 换成本仓自己的 `.ln-tip` 浮层提示。
 *
 * 为什么不用 `title`：系统样式、约 1s 延迟、不可定位；而 `.ln-tip` 已是全仓唯一的气泡表面
 * （kit.css）。这里只补「组件级、可定位、可键盘聚焦」的触发方式，**不新建第二套气泡视觉**。
 *
 * 行为（对齐思源 `_tooltips.scss`，并遵守本仓浮层红线）：
 *  · pointerenter / focus 后 300ms 显示（TOOLTIP_DELAY_MS）；pointerleave / blur 立即隐藏；Esc 隐藏；
 *  · 表面 = kit 的 `.ln-tip`；外层 `Overlay` 只负责 portal / 层序 / Esc / 外点；
 *    入场 = opacity + scale(.96→1)，时长走 `--lake-motion-quick`（缺省 150ms，令牌由另一批在加）；
 *  · 定位 = `usePopoverPosition`（先挂屏外量真实尺寸）+ topMenuPosition 的垂直口径，
 *    **优先上方、空间不够翻下方**，水平居中并夹进视口；
 *  · 无障碍：trigger 保证有 `aria-label`（原有 `aria-label` 不覆盖），原生 `title` 一律移除
 *    （否则双提示）；气泡本体 `role="tooltip"`，关闭即整段卸载（不残留 aria-hidden 节点）。
 *
 * 上方优先是怎么落到既有原语上的：`usePopoverPosition` / `placeVertical` 的唯一口径是
 * 「下方优先、放不下翻上方」。把锚点矩形沿视口中线镜像（top = innerHeight - rect.bottom）再交给它，
 * 它眼里的「下方」正是真实上方；量出的镜像 top 再换成 CSS `bottom`（bottom = 镜像 top）⇒
 * 真实 top = innerHeight - bottom - 高度，**不需要自己估/量高度**，翻转与夹取仍由 placeVertical 决定。
 */
import {
  Children, cloneElement, isValidElement, useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactElement, type ReactNode, type Ref,
} from "react";
import { usePopoverPosition } from "../../hooks/usePopoverPosition";
import { Overlay } from "./Overlay";

/** 与思源一致：悬停/聚焦 300ms 后出提示（原生 title 约 1s，太慢）。 */
export const TOOLTIP_DELAY_MS = 300;
const GAP = 6;
const MARGIN = 8;

export interface TooltipProps {
  /** 提示文字；trigger 没有 aria-label 时也用它当可访问名。 */
  label: string;
  /** 单个可挂 ref 的 trigger（button / span / div …）；克隆它，不额外包一层 DOM。 */
  children: ReactNode;
  /** 显示延时（ms），默认 300；测试用它压时间。 */
  delayMs?: number;
}

interface MirroredAnchor {
  getBoundingClientRect: () => DOMRect;
}

/** 沿视口中线镜像锚点矩形：让 usePopoverPosition 的「下方优先」变成本组件的「上方优先」。 */
function mirrorAnchor(el: HTMLElement): MirroredAnchor {
  return {
    getBoundingClientRect(): DOMRect {
      const rect = el.getBoundingClientRect();
      const height = window.innerHeight;
      return { ...rect, top: height - rect.bottom, bottom: height - rect.top } as DOMRect;
    },
  };
}

/**
 * 把 usePopoverPosition 的镜像坐标翻成真实定位：镜像 top → CSS bottom。
 * 层序/入场只能走内联：`.ln-overlay-surface` 的默认菜单入场在 overlay 层（kit 层压不过），
 * 而 Overlay.tsx / overlay.css 不在本批范围内（另一个 agent 正在改退场）。
 */
function toSurfaceStyle(style: CSSProperties | null): CSSProperties | undefined {
  if (!style) return undefined;
  const { top, ...rest } = style;
  return {
    ...rest,
    top: "auto",
    bottom: top,
    zIndex: "var(--lake-z-tooltip)",
    animation: "none",
  };
}

function assignRef<T>(ref: Ref<T> | null | undefined, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref && typeof ref === "object") (ref as { current: T | null }).current = value;
}

export function Tooltip({ label, children, delayMs = TOOLTIP_DELAY_MS }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const timerRef = useRef<number | null>(null);
  /** trigger 自带的 ref：cloneElement 会把它交给我们转发（调用方仍能拿到节点）。 */
  const childRef = useRef<Ref<HTMLElement> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  const scheduleShow = useCallback(() => {
    if (!label.trim()) return;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setOpen(true);
    }, delayMs);
  }, [clearTimer, delayMs, label]);

  // 卸载时清定时器（关闭由 Overlay 卸载 portal，这里只负责计时器）。
  useEffect(() => clearTimer, [clearTimer]);

  // 打开期间：Esc 隐藏（不拦事件，对话框/菜单自己的 Esc 照旧）；滚动即隐藏（锚点已离开原位）。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    const onScroll = () => setOpen(false);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const setAnchor = useCallback((node: HTMLElement | null) => {
    setAnchorEl((prev) => (prev === node ? prev : node));
    if (childRef.current) assignRef(childRef.current, node);
  }, []);

  // 触发元素在气泡开着时被换掉/摘掉：没有锚点就不该留一个停在屏外的空气泡。
  useEffect(() => {
    if (open && !anchorEl) hide();
  }, [open, anchorEl, hide]);

  // 镜像锚点必须按元素身份记忆：每次渲染新建对象会让 usePopoverPosition 反复重排。
  const mirrored = useMemo(() => (anchorEl ? mirrorAnchor(anchorEl) : null), [anchorEl]);
  const { surfaceRef, style } = usePopoverPosition({
    open,
    anchor: mirrored as unknown as HTMLElement | null,
    align: "center",
    gap: GAP,
    margin: MARGIN,
  });

  const items = Children.toArray(children);
  const child = items.length === 1 && isValidElement(items[0])
    ? (items[0] as ReactElement<Record<string, unknown>>)
    : null;
  childRef.current = (child as unknown as { ref?: Ref<HTMLElement> } | null)?.ref ?? null;

  if (!child || !label.trim()) return <>{children}</>;

  const childProps = child.props as Record<string, unknown> & {
    onPointerEnter?: (event: React.PointerEvent<HTMLElement>) => void;
    onPointerLeave?: (event: React.PointerEvent<HTMLElement>) => void;
    onFocus?: (event: React.FocusEvent<HTMLElement>) => void;
    onBlur?: (event: React.FocusEvent<HTMLElement>) => void;
    onKeyDown?: (event: React.KeyboardEvent<HTMLElement>) => void;
  };
  // 原有 aria-label 优先（例如「更多操作」比 title「更多」更准确）；没有才用提示文字补。
  const ariaLabel = typeof childProps["aria-label"] === "string" && childProps["aria-label"].trim()
    ? childProps["aria-label"]
    : label;

  const trigger = cloneElement(child, {
    ref: setAnchor,
    title: undefined,
    "aria-label": ariaLabel,
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => { childProps.onPointerEnter?.(event); scheduleShow(); },
    onPointerLeave: (event: React.PointerEvent<HTMLElement>) => { childProps.onPointerLeave?.(event); hide(); },
    onFocus: (event: React.FocusEvent<HTMLElement>) => { childProps.onFocus?.(event); scheduleShow(); },
    onBlur: (event: React.FocusEvent<HTMLElement>) => { childProps.onBlur?.(event); hide(); },
    // 计时器还没到点时按 Esc 也要取消（trigger 聚焦态；已显示时由 Overlay/本组件的 document 监听处理）。
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => { childProps.onKeyDown?.(event); if (event.key === "Escape") hide(); },
  });

  return (
    <>
      {trigger}
      {open && (
        <Overlay
          kind="popover"
          open
          onDismiss={hide}
          surfaceClassName="ln-tooltip-layer"
          surfaceRef={surfaceRef}
          style={toSurfaceStyle(style)}
        >
          <div className="ln-tip ln-tip--tooltip" role="tooltip" aria-hidden={false}>{label}</div>
        </Overlay>
      )}
    </>
  );
}
