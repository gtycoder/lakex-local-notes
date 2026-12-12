/**
 * 浮层原语（Phase 1a，260926）。
 *
 * 为什么有它：全仓曾有 21 处手写 createPortal 浮层，各自处理遮罩/外点/Esc/层序，漏一处就出
 * 「透明面板 / 遮罩盖不住外壳」这类结构 bug。这里把「portal + 层序 + 外点关闭 + Esc + 焦点 +
 * 滚动锁」收敛成唯一入口；表面（底色/描边/圆角/阴影）由 overlay.css 的 .ln-scrim / .ln-dialog /
 * .ln-menu / .ln-popover 单一来源提供。调用方只传内容，不自造表面。
 *
 * 用法：
 *   <Dialog open={open} onDismiss={close} label="删除确认">…</Dialog>
 *   <Menu open={open} onDismiss={close} style={{ left, top }}>…</Menu>
 *   <Popover open={open} onDismiss={close} style={{ left, top }}>…</Popover>
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject, type ReactNode, type Ref, type RefObject } from "react";
import { lockPageScroll } from "../../lib/pageScrollLock";
import { createPortal } from "react-dom";
import { restoreFocus } from "../../lib/focusRestore";
import { ChevronRight } from "lucide-react";

export type OverlayKind = "dialog" | "menu" | "popover" | "drawer";

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * 嵌套浮层保护（单一判据）：`[data-context-menu]` 表面内的按下不算「点了外面」。
 * 悬停子菜单（`<Submenu>`，如「导出 ▸」）是**独立 portal 表面**，与父菜单不是父子 DOM；
 * 各处的「外点关闭」都必须用本判据放行，否则父菜单会在子项 click 之前被卸载
 * （表现为「二级菜单点了没反应」——261112 用户报「文档右上角导出不能用」）。
 */
/**
 * 261116 修：模态 <dialog> 打开时，浮层必须挂进 dialog 内部。
 *
 * 原因（overlay-matrix 实测）：showModal() 让 dialog 之外的一切都处于 inert ——
 * 包括 showPopover() 进 top layer 的菜单。菜单视觉上在 dialog 之上，但命中测试全部落到
 * dialog 上：点重叠区不选中、点菜单伸出 dialog 的部分会被当成背板点击，把整个 dialog 关掉。
 * 挂进 dialog 内（仍在 top layer）⇒ 不在 inert 子树里，点击与焦点都正常。
 */
export function resolveOverlayContainer(container?: HTMLElement | null): HTMLElement {
  if (container) return container;
  return findOpenModalDialog() ?? document.body;
}

function findOpenModalDialog(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const open = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]"));
  if (open.length === 0) return null;
  for (const dialog of open) {
    try {
      if (dialog.matches(":modal")) return dialog;
    } catch {
      // 极老内核不认 :modal：落到下面的「按已 open 处理」。
      break;
    }
  }
  // 本仓只有 showModal() 一种打开方式，且没有非模态 dialog ⇒ 最后一个 open 的就是模态。
  // （jsdom 没有 :modal 伪类，matches 返回 false 而非抛错，所以这里必须兜底。）
  return open[open.length - 1];
}

/**
 * 261116 task-15 修根因：**外层浮层的 portal 容器不能随内层模态漂移**。
 *
 * 旧实现每次渲染都调 resolveOverlayContainer()。当某个内层 NativeDialog（原生 <dialog open>）还挂在
 * DOM 里时，外层浮层（例如整个「偏好设置」Dialog）只要重渲染一次，它的 .ln-scrim 就会被 React
 * **搬进那个 dialog**；内层 dialog 随后在同一批提交里卸载 ⇒ 外层 DOM 被一并删掉。
 * 现场（9222 实测 DOM 时序）：remove ln-scrim from BODY → add ln-scrim into dialog.s3-transfer-dialog
 * → 设置面板消失；事件日志里没有任何落在 .ln-scrim 的点击，onDismiss 也没被调用（所以不是"点到遮罩"）。
 *
 * 规则（按优先级）：
 *  ① 显式 container（AI 弹窗挂滚动容器）⇒ 永远用它；
 *  ② 已定死且仍 connected 的 host ⇒ 不动（这是修根因的关键：外层 Dialog 一旦挂到 body 就留在 body）；
 *  ③ 唯一的「升级」：本浮层确实位于某个模态浮层的 scope 内（菜单/气泡，`parent.modal`）且 host 还是
 *     body ⇒ 挂进**属于本 scope 的那个** dialog（showModal 让 dialog 之外全 inert，菜单必须在里面；
 *     用 openOverlayStack 的 ancestors 判定归属，避免把无关的内层 dialog 当成宿主）；
 *  ④ host 被移除（例如宿主 dialog 关掉）⇒ 重新解析。
 */
function pickPortalHost(
  container: HTMLElement | null | undefined,
  current: HTMLElement | null,
  parent: { ancestors: readonly number[]; modal: boolean },
): HTMLElement {
  if (container) return container;
  if (current && current.isConnected) {
    if (current === document.body && parent.modal) {
      const dialog = findOpenModalDialog();
      const entry = dialog ? openOverlayStack.find((item) => item.surface === dialog) : undefined;
      if (dialog && entry && parent.ancestors.includes(entry.id)) return dialog;
    }
    return current;
  }
  return resolveOverlayContainer();
}

export function isInsideOverlaySurface(target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  const node = target instanceof Element ? target : target.parentElement;
  return Boolean(node?.closest("[data-context-menu]"));
}

let overlaySeq = 0;

/** 菜单/气泡退场兜底时限（ms）。与 src/styles/themes/base.css 的 --lake-motion-quick 同一档（150ms）。 */
const SURFACE_EXIT_MS = 150;

/* ── 261115 A09：模态对话框打开时让背景不可聚焦 ─────────────────────────────
 * `role="dialog" + aria-modal` 只是**声明**，不会像 `showModal()` 那样让背景失活：
 * 读屏仍能逛到后面的目录/正文，Tab 也能被自绘焦点圈闭"放出去"。
 * 这里用 `inert` 补齐这半个语义（不迁移 <dialog>、不改结构 ⇒ 零视觉变化）。
 *
 * 三条边界（都有现场理由）：
 *  ① 只处理 dialog（drawer 明确不锁滚动/焦点，也不该让背景失活）；
 *  ② 跳过我们自己的浮层表面（.ln-scrim / .ln-overlay-surface / [data-context-menu]）：
 *     对话框里打开的菜单/气泡是**独立 body 层 portal**，inert 掉它们等于菜单点不动；
 *  ③ 引用计数：嵌套对话框同时挂着时，内层关闭不能把外层仍需要的 inert 撤掉。
 */
const INERT_OWNERS = new Map<HTMLElement, number>();
const OVERLAY_SURFACE_SELECTOR = ".ln-scrim, .ln-overlay-surface, [data-context-menu]";

function applyBackgroundInert(surface: HTMLElement | null): () => void {
  if (!surface || typeof document === "undefined") return () => {};
  const scrim = surface.closest(OVERLAY_SURFACE_SELECTOR) ?? surface;
  const applied: HTMLElement[] = [];
  for (const child of Array.from(document.body.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child === scrim || child.contains(scrim) || scrim.contains(child)) continue;
    if (child.matches(OVERLAY_SURFACE_SELECTOR) || child.querySelector(OVERLAY_SURFACE_SELECTOR)) continue;
    if (["SCRIPT", "STYLE", "LINK", "TEMPLATE"].includes(child.tagName)) continue;
    const owners = INERT_OWNERS.get(child) ?? 0;
    // 别人（例如移动端分页的 inert）已经加了、且不是我们加的 ⇒ 不接管，关闭时也不要摘。
    // ⚠️ 必须按 owners 判断而不是 hasAttribute：嵌套对话框时**子层 effect 先跑**
    //    （React 子先于父），父层此刻还看不到 inert，但它仍要参与引用计数。
    if (owners === 0 && child.hasAttribute("inert")) continue;
    INERT_OWNERS.set(child, owners + 1);
    if (owners === 0) child.setAttribute("inert", "");
    applied.push(child);
  }
  return () => {
    for (const el of applied) {
      const owners = (INERT_OWNERS.get(el) ?? 1) - 1;
      if (owners <= 0) {
        INERT_OWNERS.delete(el);
        el.removeAttribute("inert");
      } else {
        INERT_OWNERS.set(el, owners);
      }
    }
  };
}
/** 当前打开的浮层栈（后开者在栈顶）。Esc 只关栈顶，避免「对话框内开着下拉时把对话框一起关掉」。 */
const openOverlayStack: { id: number; ancestors: readonly number[]; surface: HTMLElement | null }[] = [];
const OverlayScope = createContext<{ ancestors: readonly number[]; modal: boolean }>({ ancestors: [], modal: false });

interface OverlayProps {
  /** 缺省 true：条件渲染的调用方（menu/popover）可省略；dialog 一般显式传。 */
  open?: boolean;
  kind: OverlayKind;
  /** 外点 / Esc / 遮罩的统一关闭回调 */
  onDismiss: () => void;
  /** 映射 aria-label（对话框必填，菜单不填） */
  label?: string;
  /** 只加「内容级」类；不要用来造表面 */
  className?: string;
  /** menu / popover 的定位（left/top 等） */
  style?: CSSProperties;
  /** 覆盖默认表面类（默认 dialog=.ln-dialog / menu=.ln-menu / popover=.ln-popover）。表面仍只由 overlay.css 提供。 */
  surfaceClassName?: string;
  /** dialog 追加到遮罩的类（如 .ln-scrim--top 顶部对齐 / .ln-scrim--right 侧边抽屉） */
  scrimClassName?: string;
  /** 菜单/气泡抬到对话框之上（对话框内打开的嵌套下拉/颜色面板）；默认层序见 overlay.css 令牌带 */
  raised?: boolean;
  /** 外部面板 ref（可拖拽/缩放的浮窗需要把自己的 panelRef 接到表面元素） */
  surfaceRef?: Ref<HTMLElement>;
  /** 外点关闭豁免：返回 true 时不关闭（如锚点按钮本身） */
  ignoreOutside?: (target: Node) => boolean;
  /** portal 目标容器；缺省 document.body。传编辑器滚动容器可让浮层随内容滚（见 AI 弹窗）。 */
  container?: HTMLElement | null;
  /** 点击其它嵌套浮层时也关闭本层；默认 false = 保留悬停子菜单的父层保护。 */
  closeOnNestedOverlay?: boolean;
  /** dialog 打开后的首焦点；缺省取首个可操作项 */
  initialFocus?: RefObject<HTMLElement | null>;
  onKeyDown?: (event: React.KeyboardEvent<HTMLElement>) => void;
  children: ReactNode;
}

export function Overlay({ open = true, kind, onDismiss, label, className, style, surfaceClassName, scrimClassName, raised, surfaceRef, ignoreOutside, container, closeOnNestedOverlay = false, initialFocus, onKeyDown: onSurfaceKeyDown, children }: OverlayProps) {
  const [overlayId] = useState(() => (overlaySeq += 1));
  const parent = useContext(OverlayScope);
  const scope = useMemo(() => ({ ancestors: [...parent.ancestors, overlayId], modal: parent.modal || kind === "dialog" }), [parent, overlayId, kind]);
  const innerRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  /* 261115 A02/A23：**模态对话框内**的菜单/气泡改用原生 popover（top layer）。
   * 为什么现在做：这是把 Dialog 迁到 <dialog showModal> 的前置条件——对话框进 top layer 后，
   * 普通层（z-index 再高）的菜单一定被盖住；菜单也进 top layer 才谈得上迁移。
   * 用 popover="manual"（不是 auto）：light dismiss / Esc / 嵌套子菜单仍由本组件既有逻辑负责，
   * 语义与今天完全一致；只有层序变了。老 WebView 没有 showPopover ⇒ 退回普通层（现状不变）。 */
  const topLayerMenu = kind !== "dialog" && kind !== "drawer" && parent.modal;
  /** portal 宿主：只在挂载时解析一次（唯一例外见 pickPortalHost）。 */
  const portalHostRef = useRef<HTMLElement | null>(null);
  portalHostRef.current = pickPortalHost(container, portalHostRef.current, parent);
  /** 最近一次挂上来的表面元素（卸载时 innerRef 会被清空，退场/关闭的收尾还要用到它）。 */
  const surfaceNodeRef = useRef<HTMLElement | null>(null);
  // 把外部 ref（可拖拽面板）与内部 ref 都挂到同一个表面元素上
  const setSurface = useCallback((el: HTMLElement | null) => {
    innerRef.current = el;
    if (el) surfaceNodeRef.current = el;
    if (el && topLayerMenu) el.setAttribute("popover", "manual");
    if (typeof surfaceRef === "function") surfaceRef(el);
    else if (surfaceRef) (surfaceRef as MutableRefObject<HTMLElement | null>).current = el;
  }, [surfaceRef, topLayerMenu]);

  /* ── 261208 D1：菜单/气泡退场（对话框/抽屉不做，仍关闭即卸载）───────────────
   * 调用方把 open 置 false 时，先把表面原地留一小段（--lake-motion-quick 150ms）播 ln-surface-out，
   * 播完（animationend）或到兜底时限才真正卸载；期间 .is-leaving 落 pointer-events:none，
   * 免得点到正在消失的菜单。
   * 相位判据写在这里（渲染期）而不是 effect 里：effect 跑之前 React 已经把这棵 portal 树删掉了，
   * 只有渲染期就能保证「观察到 open 落下的那一帧不卸载」。
   * 覆盖的关闭路径：外点 / Esc / 选中项后调用方 setOpen(false)（都表现为 open 落下）；
   * 父级整块卸载（`{open && <Menu/>}` 这种条件渲染）没有可留的 DOM ⇒ React 同步摘除，这里不参与、不卡住。 */
  const surfaceExit = kind === "menu" || kind === "popover";
  const [leaving, setLeaving] = useState(false);
  /** 供 effect cleanup 读「当前是否还在退场相位」（cleanup 闭包拿到的是上一次渲染的值）。 */
  const leavingRef = useRef(false);
  leavingRef.current = leaving;
  const prevOpenRef = useRef(open);
  if (prevOpenRef.current !== open) {
    prevOpenRef.current = open;
    // open 落下 ⇒ 进入退场；open 回升（退场期间重开同一菜单）⇒ 立刻撤销，不闪。
    if (surfaceExit) setLeaving(!open);
  }
  useEffect(() => {
    if (!leaving) return;
    const el = innerRef.current;
    let settled = false;
    const finish = () => { if (settled) return; settled = true; setLeaving(false); };
    // 以 animationend 为准（reduced-motion 下 a11y 层把时长压到 1ms ⇒ 几乎立即结束）；
    // 150ms 是兜底：窗口不可见/动画被裁掉/内核不派发 animationend 时也要收尾。两端同一档 = --lake-motion-quick。
    const onEnd = (event: Event) => { if (event.target === el) finish(); };
    el?.addEventListener("animationend", onEnd);
    const timer = window.setTimeout(finish, SURFACE_EXIT_MS);
    return () => { window.clearTimeout(timer); el?.removeEventListener("animationend", onEnd); };
  }, [leaving]);

  // 嵌套portal保留React父层关系；首次同时挂载时，子层effect先运行也不会把父层放到栈顶。
  useLayoutEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    const entry = { id: overlayId, ancestors: parent.ancestors, surface: innerRef.current };
    const descendant = openOverlayStack.findIndex((item) => item.ancestors.includes(overlayId));
    if (descendant < 0) openOverlayStack.push(entry); else openOverlayStack.splice(descendant, 0, entry);
    return () => {
      const i = openOverlayStack.findIndex((item) => item.id === overlayId);
      if (i >= 0) openOverlayStack.splice(i, 1);
    };
  }, [open, overlayId, parent]);

  // 模态内菜单进 top layer（popover="manual" 已在 setSurface 里标好；这里只负责开/关）。
  // 261208 D1：退场相位（open 已落下、.is-leaving 还在播）**不能** hidePopover —— UA 的
  // `[popover]:not(:popover-open)` 是 display:none，一关就看不到退场了。收尾时机改两处：
  // ① 退场结束（本 effect 下一次 cleanup，那时 leaving 已回到 false）② 组件卸载兜底（下一条 effect）。
  useEffect(() => {
    const el = innerRef.current;
    if (!(open || leaving) || !topLayerMenu || !el) return;
    if (typeof el.showPopover !== "function") return;
    if (!el.matches(":popover-open")) {
      try { el.showPopover(); } catch { /* 未连接或已在别处打开：保持普通层，不阻断菜单 */ }
    }
    return () => {
      if (leavingRef.current) return;
      // 卸载时 DOM 可能已被移除（passive effect cleanup 在移除之后跑）⇒ 不能以 isConnected 为条件，
      // 否则 popover 会留在 top layer 的"打开集合"里，下一次 showPopover 报 InvalidStateError。
      try { el.hidePopover(); } catch { /* 已失效/未打开：忽略 */ }
    };
  }, [open, leaving, topLayerMenu]);

  // 卸载兜底：退场途中被父级整块卸载时，上面的 cleanup 会因还在退场相位而跳过 hidePopover，
  // 这里补收一次（用 surfaceNodeRef：卸载时 innerRef 已被清空；也不能以 isConnected 为条件）。
  // 已关掉的不再重复调 —— hidePopover 在未打开时会抛 InvalidStateError，正常路径也不该关两次。
  useEffect(() => () => {
    const el = surfaceNodeRef.current;
    if (!topLayerMenu || !el) return;
    let showing = false;
    try { showing = el.matches(":popover-open"); } catch { showing = true; }
    if (!showing) return;
    try { el.hidePopover(); } catch { /* 已失效/未打开：忽略 */ }
  }, [topLayerMenu]);

  // Esc 关闭（三型通用，capture 阶段，避免被下层快捷键抢先）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      // 草稿控件先撤回本次输入；第二次Esc才交给浮层。
      if (e.target instanceof Element && e.target.closest('[data-escape-reset]')) return;
      if (openOverlayStack.at(-1)?.id !== overlayId) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onDismiss();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [open, onDismiss, overlayId]);

  // 外点关闭（menu / popover；dialog 由遮罩 mousedown 关闭）
  // ⚠️ 必须监听 **capture** 阶段：富文本内核与 Univer 表格都会在自己的子树里
  //    `stopPropagation()` 掉 mousedown（实测：点表格画布时 document 的冒泡监听收不到，
  //    浮层就一直不关；点目录/外壳能关）。capture 先于它们执行，才拿得到这次点击。
  useEffect(() => {
    if (!open || kind === "dialog" || kind === "drawer") return;
    const onDown = (e: MouseEvent) => {
      const el = innerRef.current;
      const target = e.target as Node;
      if (ignoreOutside?.(target)) return;
      if (el && !el.contains(target)) {
        // 嵌套浮层（悬停子菜单）：点在另一层浮层表面时不关闭本层，交给那层处理。
        if (!closeOnNestedOverlay && isInsideOverlaySurface(target)) return;
        onDismiss();
      }
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open, kind, onDismiss, ignoreOutside, closeOnNestedOverlay]);

  // dialog：首焦点 + 滚动锁 + 关闭后恢复焦点
  useEffect(() => {
    if (!open || kind !== "dialog") return;
    const surface = innerRef.current;
    if (surface && openOverlayStack.at(-1)?.id === overlayId) {
      const first = initialFocus?.current ?? surface.querySelector<HTMLElement>(FOCUSABLE) ?? surface;
      first.focus({ preventScroll: true });
    }
    const unlock = lockPageScroll();
    const restoreInert = applyBackgroundInert(innerRef.current);
    return () => {
      restoreInert();
      unlock();
      const previous = restoreFocusRef.current;
      const top = openOverlayStack.at(-1);
      // 261116：触发器可能在同一批更新里被卸载（顶栏菜单项 → 设置对话框）⇒ 退到主区域，
      // 不再落 body（键盘用户会失去位置）。仍是「只有闭合时栈顶是本层」才归还。
      if (!top || top.surface?.contains(previous ?? null) || !previous?.isConnected) restoreFocus(previous);
    };
  }, [open, kind, initialFocus, overlayId]);

  // 对话框/抽屉：关闭即卸载（不参与退场；leaving 对它们恒为 false）。
  if (!open && !leaving) return null;

  // Tab 圈闭（dialog）
  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    onSurfaceKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (kind === "menu" && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      const surface = innerRef.current;
      const items = Array.from(surface?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled]):not([aria-disabled="true"])') ?? []).filter((item) => item.closest('[role="menu"]') === surface);
      if (!items.length) return;
      e.preventDefault(); e.stopPropagation();
      const index = items.indexOf(document.activeElement as HTMLElement);
      const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next].focus(); return;
    }
    if (kind !== "dialog" || e.key !== "Tab" || openOverlayStack.at(-1)?.id !== overlayId) return;
    const surface = innerRef.current;
    if (!surface) return;
    const items = Array.from(surface.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => el.offsetParent !== null || el === document.activeElement,
    );
    if (items.length === 0) {
      e.preventDefault();
      surface.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  if (kind === "dialog" || kind === "drawer") {
    const isDialog = kind === "dialog";
    return <OverlayScope.Provider value={scope}>{createPortal(
      <div className={"ln-scrim" + (isDialog ? "" : " ln-scrim--drawer") + (scrimClassName ? " " + scrimClassName : "")} data-prevent-swipe onMouseDown={(e) => { if (isDialog && e.target === e.currentTarget) onDismiss(); }}>
        <section
          ref={setSurface}
          data-prevent-swipe
          className={(surfaceClassName ?? "ln-dialog") + (className ? " " + className : "")}
          role="dialog"
          aria-modal={isDialog}
          aria-label={label}
          tabIndex={-1}
          style={style}
          onKeyDown={isDialog ? onKeyDown : undefined}
        >
          {children}
        </section>
      </div>,
      portalHostRef.current!,
    )}</OverlayScope.Provider>;
  }

  const surfaceClass = surfaceClassName ?? (kind === "menu" ? "ln-menu" : "ln-popover");
  return <OverlayScope.Provider value={scope}>{createPortal(
    <div
      ref={setSurface}
      className={"ln-overlay-surface " + surfaceClass + (raised || parent.modal ? " ln-overlay-surface--raised" : "") + (leaving ? " is-leaving" : "") + (className ? " " + className : "")}
      data-context-menu
      role={kind === "menu" ? "menu" : "dialog"}
      aria-label={label}
      style={style}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    portalHostRef.current!,
  )}</OverlayScope.Provider>;
}

/** 对话框预设：遮罩 + 居中 + 焦点圈闭 + Esc/外点关闭 + 滚动锁。 */
export function Dialog(props: Omit<OverlayProps, "kind">) {
  return <Overlay kind="dialog" {...props} />;
}

/**
 * 原生模态对话框（261115 A02 试点）：`<dialog>` + `showModal()`。
 *
 * 与 `<Dialog>` 的区别（只在这几件上）：
 * · 顶层 + 背景不可聚焦：由浏览器给（`showModal`），不再需要自绘 scrim / 焦点圈闭 / 手写 inert；
 * · Esc：浏览器发 `cancel` 事件 → 我们 preventDefault 后走同一个 onDismiss（保持调用方语义）；
 * · 背板点击：模态下点背板的事件目标就是 dialog 自身 ⇒ 判 `e.target === el` 即"点了外面"；
 * · 焦点：关闭后由我们显式还给触发元素（不依赖浏览器对"先前焦点"的记忆）。
 *
 * 仍然保留：`lockPageScroll`（原生模态不锁页面滚动）、`openOverlayStack`（Esc 只关栈顶、
 * 嵌套菜单/气泡的层级判定要它）、`OverlayScope`（内部菜单据此进 popover top layer）。
 * 老 WebView 没有 showModal 时退回 `open` 属性（仍是 dialog，只是不置顶）——不会白屏。
 */
export function NativeDialog({ open = true, onDismiss, label, className, surfaceClassName, children, initialFocus, align = "center" }: Omit<OverlayProps, "kind" | "style" | "surfaceRef" | "ignoreOutside" | "closeOnNestedOverlay" | "container" | "raised" | "scrimClassName" | "onKeyDown"> & { align?: "center" | "top" }) {
  const [overlayId] = useState(() => (overlaySeq += 1));
  const parent = useContext(OverlayScope);
  const scope = useMemo(() => ({ ancestors: [...parent.ancestors, overlayId], modal: true }), [parent, overlayId]);
  const ref = useRef<HTMLDialogElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const el = ref.current;
    restoreFocusRef.current = document.activeElement as HTMLElement | null;
    openOverlayStack.push({ id: overlayId, ancestors: parent.ancestors, surface: el });
    const unlock = lockPageScroll();
    if (el && !el.open) {
      if (typeof el.showModal === "function") {
        try { el.showModal(); } catch { el.setAttribute("open", ""); }
      } else {
        el.setAttribute("open", "");
      }
    }
    const first = initialFocus?.current ?? el?.querySelector<HTMLElement>(FOCUSABLE) ?? el;
    first?.focus?.({ preventScroll: true });
    return () => {
      const i = openOverlayStack.findIndex((item) => item.id === overlayId);
      if (i >= 0) openOverlayStack.splice(i, 1);
      unlock();
      if (el?.open) {
        // jsdom 30 没有 HTMLDialogElement.close（实测），老 WebView 也可能缺 ⇒ 退化成摘 open 属性。
        if (typeof el.close === "function") {
          try { el.close(); } catch { /* 已不可关闭 */ }
        } else {
          el.removeAttribute("open");
        }
      }
      const previous = restoreFocusRef.current;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open, overlayId, parent, initialFocus]);

  useEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    const onCancel = (event: Event) => { event.preventDefault(); onDismiss(); };
    const onPointerDown = (event: PointerEvent) => { if (event.target === el) onDismiss(); };
    el.addEventListener("cancel", onCancel);
    el.addEventListener("pointerdown", onPointerDown);
    // 老 WebView（无 showModal）不会发 cancel ⇒ 补一条 document Esc 兜底，保持「Esc 能关」的旧语义。
    const needsEscFallback = typeof el.showModal !== "function";
    const onEsc = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      onDismiss();
    };
    // 必须挂**冒泡**（不是 capture）：输入框自己的 Esc 处理器会先 preventDefault（如行内重命名 = 取消改名），
    // capture 阶段跑在我们前面会看到未 preventDefault 的事件 ⇒ 同一次 Esc 既取消改名又关弹窗（双触发）。
    if (needsEscFallback) document.addEventListener("keydown", onEsc);
    return () => {
      el.removeEventListener("cancel", onCancel);
      el.removeEventListener("pointerdown", onPointerDown);
      if (needsEscFallback) document.removeEventListener("keydown", onEsc);
    };
  }, [open, onDismiss]);

  if (!open) return null;
  return <OverlayScope.Provider value={scope}>{createPortal(
    <dialog
      ref={ref}
      className={"ln-native-dialog" + (align === "top" ? " ln-native-dialog--top" : "") + " " + (surfaceClassName ?? "ln-dialog") + (className ? " " + className : "")}
      aria-label={label}
    >
      {children}
    </dialog>,
    document.body,
  )}</OverlayScope.Provider>;
}

/** 抽屉预设：右侧停靠、无遮罩、不锁滚动/焦点（表格仍可交互），Esc 关闭；用于记录详情。 */
export function Drawer(props: Omit<OverlayProps, "kind">) {
  return <Overlay kind="drawer" {...props} />;
}

/** 菜单预设：锚定定位 + 外点/Esc 关闭（无遮罩）。 */
export function Menu(props: Omit<OverlayProps, "kind">) {
  return <Overlay kind="menu" {...props} />;
}

/** 气泡/面板预设：同菜单职责，表面为 .ln-popover。 */
export function Popover(props: Omit<OverlayProps, "kind">) {
  return <Overlay kind="popover" {...props} />;
}

export interface HoverPopoverProps extends Omit<OverlayProps, "kind" | "open" | "surfaceRef"> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 表面形态：popover（默认，.ln-popover）/ menu（.ln-menu，role=menu；用于子菜单）。 */
  kind?: "menu" | "popover";
  /** 触发元素（锚点按钮）：与浮层表面共享同一段悬停区（进入打开 / 离开关闭），光标可自由移入操作。 */
  anchorRef: RefObject<HTMLElement | null>;
  /** 外部获取表面元素（子菜单需要测量尺寸做定位）。 */
  panelRef?: Ref<HTMLElement>;
  /** 进入打开的延时（ms）；缺省 200，防误触。 */
  openDelayMs?: number;
  /** 离开关闭的延时（ms）；缺省 150，给「锚点 → 表面」的过渡留出时间。 */
  closeDelayMs?: number;
}

/**
 * 悬停可交互气泡（260926 标准化，补 Overlay 原语缺口）。
 *
 * 与 <Popover> 的差别：<Popover> 只按「点击/外点」开关，适合点开的菜单；
 * 而「指针悬停即展开详情，且允许把光标移进气泡里点按钮/看列表」是一类常用交互
 * （云同步状态、空间状态…），此前各组件手写 createPortal/内联浮层 + 各自的 hover 定时器，
 * 结果光标常常进不去气泡。这里把「锚点与表面共享悬停区 + 开/关延时」收敛成唯一入口；
 * portal / 外点 / Esc / 层序仍全部复用 Overlay。
 */
export function HoverPopover({ open, onOpenChange, anchorRef, kind = "popover", panelRef, openDelayMs = 200, closeDelayMs = 150, onDismiss, ...rest }: HoverPopoverProps) {
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const surfaceElRef = useRef<HTMLElement | null>(null);
  const setSurface = useCallback((el: HTMLElement | null) => {
    surfaceElRef.current = el;
    if (typeof panelRef === "function") panelRef(el);
    else if (panelRef) (panelRef as MutableRefObject<HTMLElement | null>).current = el;
  }, [panelRef]);
  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) { window.clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current !== null) { window.clearTimeout(closeTimer.current); closeTimer.current = null; }
  }, []);
  useEffect(() => clearTimers, [clearTimers]);

  const scheduleClose = useCallback(() => {
    if (openTimer.current !== null) { window.clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => { closeTimer.current = null; onOpenChange(false); }, closeDelayMs);
  }, [onOpenChange, closeDelayMs]);

  // 锚点悬停：进入延时打开（与表面共享同一段悬停区）
  useEffect(() => {
    const el = anchorRef.current;
    if (!el) return;
    const onEnter = () => {
      clearTimers();
      openTimer.current = window.setTimeout(() => { openTimer.current = null; onOpenChange(true); }, openDelayMs);
    };
    const onLeave = () => scheduleClose();
    el.addEventListener("mouseenter", onEnter);
    el.addEventListener("mouseleave", onLeave);
    return () => {
      el.removeEventListener("mouseenter", onEnter);
      el.removeEventListener("mouseleave", onLeave);
    };
  }, [anchorRef, clearTimers, scheduleClose, onOpenChange, openDelayMs]);

  // 表面悬停：原生 mouseenter/leave 直接挂到表面元素（portal 内 React 合成 enter/leave 不可靠，
  // 会导致「光标移进气泡就关闭」）。进入取消关闭，离开延时关闭。
  useEffect(() => {
    if (!open) return;
    const el = surfaceElRef.current;
    if (!el) return;
    const onEnter = () => clearTimers();
    const onLeave = () => scheduleClose();
    el.addEventListener("mouseenter", onEnter);
    el.addEventListener("mouseleave", onLeave);
    return () => {
      el.removeEventListener("mouseenter", onEnter);
      el.removeEventListener("mouseleave", onLeave);
    };
  }, [open, clearTimers, scheduleClose]);

  return (
    <Overlay
      kind={kind}
      open={open}
      surfaceRef={setSurface}
      onDismiss={onDismiss ?? (() => onOpenChange(false))}
      {...rest}
    />
  );
}

export interface SubmenuProps {
  /** 触发行内容（图标 + 文案）；外层 .context-menu-item-label 由本组件包好。 */
  label: ReactNode;
  /** 子菜单内容（按钮等菜单项）。 */
  children: ReactNode;
  disabled?: boolean;
  openDelayMs?: number;
  closeDelayMs?: number;
}

/**
 * 悬停子菜单（260926 标准化）：父菜单里一行「▸」，悬停时在相邻侧展开子菜单面板，光标可移入点选项。
 *
 * 复用 <HoverPopover>（portal + 外点/Esc/层序 + .ln-menu 表面）；本组件只负责：
 *  - 相邻侧定位：默认贴行右侧，放不下自动翻左；上下夹在视口内；
 *  - 行 UI（.context-menu-item.has-submenu + ▸）。
 * 点本行/子菜单都不会误关父菜单（Overlay 的嵌套浮层保护按 [data-context-menu] 放行）。
 */
export function Submenu({ label, children, disabled = false, openDelayMs = 120, closeDelayMs = 150 }: SubmenuProps) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties | null>(null);
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const keyboardOpenRef = useRef<"first" | "last" | null>(null);
  const dismiss = useCallback(() => {
    if (panelRef.current?.contains(document.activeElement)) rowRef.current?.focus();
    setOpen(false);
  }, []);
  const focusEdge = useCallback((edge: "first" | "last") => {
    const items = [...(panelRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled),[role="menuitem"]:not([aria-disabled="true"])') ?? [])];
    (edge === "last" ? items.at(-1) : items[0])?.focus();
  }, []);
  const openFromKeyboard = (edge: "first" | "last") => {
    if (open) focusEdge(edge);
    else { keyboardOpenRef.current = edge; setOpen(true); }
  };
  useEffect(() => {
    if (!open || !keyboardOpenRef.current) return;
    focusEdge(keyboardOpenRef.current);
    keyboardOpenRef.current = null;
  }, [open, focusEdge]);


  useLayoutEffect(() => {
    if (!open) { setPosition(null); return; }
    const row = rowRef.current;
    const panel = panelRef.current;
    if (!row || !panel) return;
    const margin = 8;
    const gap = 2;
    const rowRect = row.getBoundingClientRect();
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const openLeft = rowRect.right + gap + width + margin > window.innerWidth;
    const left = openLeft ? rowRect.left - gap - width : rowRect.right + gap;
    const top = Math.min(Math.max(margin, rowRect.top - 4), Math.max(margin, window.innerHeight - margin - height));
    setPosition({ left: Math.max(margin, left), top });
  }, [open]);

  return (
    <>
      <button type="button" role="menuitem" disabled={disabled}
        ref={rowRef}
        className={"ln-menu__item context-menu-item has-submenu" + (disabled ? " is-disabled" : "")}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => { if (event.detail === 0) openFromKeyboard("first"); else setOpen(true); }}
        onKeyDown={(event) => {
          if (!["ArrowRight", "ArrowDown", "ArrowUp"].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          openFromKeyboard(event.key === "ArrowUp" ? "last" : "first");
        }}
      >
        <span className="context-menu-item-label">{label}</span>
        <ChevronRight size={14} />
      </button>
      <HoverPopover
        kind="menu"
        open={disabled ? false : open}
        onOpenChange={setOpen}
        anchorRef={rowRef}
        panelRef={panelRef}
        onDismiss={dismiss}
        onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "Tab") { event.preventDefault(); event.stopPropagation(); dismiss(); } }}
        ignoreOutside={(target) => rowRef.current?.contains(target) ?? false}
        className="context-menu-submenu"
        style={position ?? undefined}
        openDelayMs={openDelayMs}
        closeDelayMs={closeDelayMs}
      >
        {children}
      </HoverPopover>
    </>
  );
}
