import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { TreeRowFace } from "./TreeRowFace";
import type { TreeRowProps } from "./treeRowProps";

/**
 * 目录子树开合：**WAAPI 高度动画**（参照思源 `app/src/util/heightAnimation.ts` /
 * `layout/dock/fileTreeAnimation.ts` 的 200ms + decelerate 口径；本项目换成设计令牌 250ms/ease-out）。
 *
 * 为什么不用 CSS transition（261123 → 261208 两次翻车）：
 * - CSS transition + React 提交时序在做「收起收尾」时会出现「0 高度盒已不裁剪、子树还挂着」的一帧；
 * - 即便把裁剪留到卸载，旧实现仍在动画**中途**被屏捕到一帧双重曝光（60fps 实测 ~4300px 瞬时差异）。
 * 思源的做法是把整段动画交给 Web Animations API：`overflow: clip` + `fill: both` 由动画对象持有，
 * 收起结束时**先卸子树、再让动画对象随 DOM 一起消失**，不在「高度 0 / 未裁剪」的中间态里留给 React 提交；
 * 展开结束才 `cancel()` 把高度交还 auto。这里按同一顺序实现（收起结束只 setMounted(false)，不 cancel）。
 *
 * reduced-motion：a11y 层只能剥 CSS transition，剥不掉 WAAPI ⇒ 这里显式读 matchMedia，命中则瞬时开合
 * （与思源 getAnimationOptions 的 duration: 0 同口径）。
 * jsdom（护栏测试）没有 Element.animate ⇒ 自动退回瞬时开合，测试不依赖动画实现。
 */
const readRotation = (el: HTMLElement): number => {
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === "none" || typeof DOMMatrixReadOnly === "undefined") return 0;
  try {
    const m = new DOMMatrixReadOnly(transform);
    return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
  } catch {
    return 0;
  }
};

const TreeChildren = memo(function TreeChildren({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const heightAnimRef = useRef<Animation | null>(null);
  const chevronAnimRef = useRef<Animation | null>(null);
  const chevronAngleRef = useRef(open ? 90 : 0);
  const firstRef = useRef(true);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) {
      // 关闭态没有 DOM：首次展开先挂载，下一轮 effect 再起动画
      firstRef.current = false;
      if (open && !mounted) setMounted(true);
      return;
    }
    const chevron = el.parentElement?.querySelector<HTMLElement>(".tree-chevron") ?? null;
    const prevHeightAnim = heightAnimRef.current;
    const prevChevronAnim = chevronAnimRef.current;
    heightAnimRef.current = null;
    chevronAnimRef.current = null;
    // 打断续播：先量**当前**高度/角度，再 cancel（不落旧动画终态，也不跳回 auto 全高）
    const interruptedHeight = prevHeightAnim ? el.getBoundingClientRect().height : null;
    const currentAngle = prevChevronAnim && chevron ? readRotation(chevron) : chevronAngleRef.current;
    prevHeightAnim?.cancel();
    prevChevronAnim?.cancel();

    if (firstRef.current) {
      firstRef.current = false;
      if (open) return; // 初始即打开（启动恢复/搜索展开）：不播动画
    }

    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const animate = !reduced && typeof el.animate === "function";
    if (!animate) {
      // reduced-motion / 测试环境：瞬时开合（关=立即卸载；开=保持 auto 高度）
      if (!open) setMounted(false);
      return;
    }

    const cs = getComputedStyle(el);
    const duration = parseFloat(cs.getPropertyValue("--lake-motion-fast")) || 250;
    const easing = cs.getPropertyValue("--lake-ease-standard").trim() || "ease-out";
    const from = interruptedHeight ?? (open ? 0 : el.getBoundingClientRect().height);
    const to = open ? el.scrollHeight : 0;

    el.style.height = from + "px";
    el.style.overflow = "clip";
    const heightAnim = el.animate(
      [{ height: from + "px" }, { height: to + "px" }],
      { duration, easing, fill: "both" },
    );
    heightAnimRef.current = heightAnim;
    if (chevron) {
      const targetAngle = open ? 90 : 0;
      const chevronAnim = chevron.animate(
        [{ transform: "rotate(" + currentAngle + "deg)" }, { transform: "rotate(" + targetAngle + "deg)" }],
        { duration, easing, fill: "both" },
      );
      chevronAnimRef.current = chevronAnim;
      chevronAnim.finished.then(() => {
        if (chevronAnimRef.current !== chevronAnim) return;
        chevronAnimRef.current = null;
        chevronAngleRef.current = targetAngle;
        chevronAnim.cancel(); // 交还给 .tree-chevron.open 的 rotate(90deg) / 无旋转
      }, () => { /* 被打断由下一次 effect 接管 */ });
    }
    heightAnim.finished.then(() => {
      if (heightAnimRef.current !== heightAnim) return;
      heightAnimRef.current = null;
      if (open) {
        // 展开收尾：cancel 掉 fill ⇒ 高度回到 auto，再撤掉临时裁剪/行内高度
        heightAnim.cancel();
        el.style.removeProperty("height");
        el.style.removeProperty("overflow");
      } else {
        // 收起收尾：**保留 fill 的 height:0 + overflow:clip**，立即卸载子树；
        // 不 cancel —— 一旦 cancel，0 高度的盒在 React 提交卸载前会按全高绘出（一帧叠字）。
        setMounted(false);
      }
    }, () => { /* 被打断由下一次 effect 接管 */ });
    // 清理不 cancel：下一次 effect 需要读「当前高度」续播；组件卸载时动画随 DOM 丢弃。
  }, [open, mounted]);

  return mounted ? <div ref={boxRef} className="tree-children">{children}</div> : null;
});

export const TreeRow = memo(function TreeRow(props: TreeRowProps) {
  const children = (props.treeIndex.childrenByParent.get(props.node.id) ?? []).filter((node) => props.treeIndex.visibleIds.has(node.id));
  const expandable = children.length > 0 || props.node.nodeType !== "note";
  const open = props.expanded.has(props.node.id) || Boolean(props.query);

  const dropPosition = props.dropTarget?.id === props.node.id ? props.dropTarget.position : null;
  const isDragging = props.dragMoved === true && props.draggingId === props.node.id;
  const isDropParent = dropPosition === "inside" && props.dropParentId === props.node.id;
  const sameLevelLine = Boolean(dropPosition && dropPosition !== "inside");

  return <div className="tree-item">
    <TreeRowFace
      node={props.node} open={open} expandable={expandable}
      active={props.node.id === props.activeId}
      selected={props.selectedIds.has(props.node.id)}
      context={props.node.id === props.contextId && props.editingId !== props.node.id}
      dragging={isDragging} releasing={props.releasingId === props.node.id}
      dropParent={isDropParent} sameLevelLine={sameLevelLine} dropPosition={dropPosition}
      locked={Boolean(props.node.nodeType === "note" && props.node.noteFileId && props.lockedNoteIds.has(props.node.noteFileId))}
      onPointerDown={props.onPointerDown} onContextMenu={props.onContextMenu}
      onCreateMenu={props.onCreateMenu} onToggle={props.onToggle} onSelect={props.onSelect}
      onRowClick={props.onRowClick}
      onIconClick={props.onIconClick} onContext={props.onContext}
      consumeSuppressedClick={props.consumeSuppressedClick}
    />
    <TreeChildren open={open}>
      {children.map((child) => <TreeRow key={child.id} {...props} node={child} depth={props.depth + 1} />)}
    </TreeChildren>
  </div>;
});
