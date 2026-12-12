/**
 * 表格「删除行/列」悬停高亮的宿主兜底清理（261211 用户报障）。
 *
 * 内核（闭源 bundle）在删除按钮上挂 `mouseenter` → 给 `ne-table-wrap` 加
 * `ne-ui-selection-highlight-row` 并显示 `.ne-table-highlight`，`mouseleave` → 移除。
 * 但 Electron 44 的 Chromium 实测**不会给表格 UI 内的这些元素派发 mouseleave**
 * （同一场景 pointerleave / mouseout 正常；普通 DOM 的 mouseleave 正常），于是移开鼠标后
 * 类名永久留在 wrap 上：
 *   ① 之后任何行/列被选中，都会命中
 *      `.ne-ui-selection-highlight-row .ne-ui-table-row-bar.ne-ui-selected { background: danger !important }`
 *      ⇒ 选中条永远是「删除红」，用户看到的就是「碰过删除后所有行都选不中/选不对」；
 *   ② 行/列条的拖拽手柄（`.ne-ui-table-row-bar-move`）也被同一类名 display:none。
 * 关闭文档再打开能恢复，正是因为 wrap 被重建。
 *
 * 内核 mouseleave 修不了（vendor 是构建产物），所以在这里用**可靠派发**的 pointerout /
 * mouseout 清理与内核 mouseleave 完全相同的 DOM 状态；另外 click 前（pointerdown）、滚动、
 * 窗口失焦/隐藏也兜一次，覆盖「指针没移开但高亮已失效」的路径。只做 DOM 状态清理，
 * 不碰内核 selection context（下一次 hover 的 show() 会重新建立，行为与内核一致）。
 */

const HIGHLIGHT_CLASSES = [
  "ne-ui-selection-highlight",
  "ne-ui-selection-highlight-table",
  "ne-ui-selection-highlight-row",
  "ne-ui-selection-highlight-column",
] as const;

const DELETE_BUTTON_SELECTOR =
  ".ne-ui-table-row-delete-button, .ne-ui-table-column-delete-button";

/** 清掉容器内所有残留的表格悬停高亮（类名 + 覆盖层显示）。幂等。 */
function clearTableHoverHighlights(root: ParentNode): void {
  for (const wrap of root.querySelectorAll<HTMLElement>("ne-table-wrap.ne-ui-selection-highlight")) {
    wrap.classList.remove(...HIGHLIGHT_CLASSES);
    for (const overlay of wrap.querySelectorAll<HTMLElement>(".ne-table-highlight")) {
      overlay.style.display = "none";
    }
  }
}

/**
 * 在编辑器宿主编排层挂载清理器，返回 dispose。
 * 只监听删除按钮边界事件 + 点击/滚动/失焦等低频信号，不做 rAF/全局 pointermove。
 */
export function setupTableSelectionHighlightGuard(host: HTMLElement): () => void {
  const clearAll = () => clearTableHoverHighlights(host);

  const onPointerOut = (event: Event): void => {
    const target = event.target as Element | null;
    const button = target?.closest?.(DELETE_BUTTON_SELECTOR);
    if (!button) return;
    const related = (event as MouseEvent).relatedTarget as Node | null;
    if (related && button.contains(related)) return;
    clearAll();
  };

  const onPointerDown = (event: Event): void => {
    const target = event.target as Element | null;
    if (target?.closest?.(DELETE_BUTTON_SELECTOR)) return;
    clearAll();
  };

  const onScroll = (): void => {
    if (host.querySelector("ne-table-wrap.ne-ui-selection-highlight")) clearAll();
  };

  const onWindowBlur = (): void => clearAll();
  const onVisibilityChange = (): void => {
    if (document.visibilityState === "hidden") clearAll();
  };

  // pointerout / mouseout 用捕获：内核在删除按钮上 stopPropagation 的是 mousemove，
  // 但捕获能保证即使以后内核再拦冒泡也收得到。
  host.addEventListener("pointerout", onPointerOut, true);
  host.addEventListener("mouseout", onPointerOut, true);
  host.addEventListener("pointerdown", onPointerDown, true);
  host.addEventListener("scroll", onScroll, true);
  window.addEventListener("blur", onWindowBlur);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    host.removeEventListener("pointerout", onPointerOut, true);
    host.removeEventListener("mouseout", onPointerOut, true);
    host.removeEventListener("pointerdown", onPointerDown, true);
    host.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("blur", onWindowBlur);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
