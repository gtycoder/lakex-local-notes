/**
 * 移动端卡内输入跟随（键盘 / 底部 dock 不遮挡当前输入）。
 *
 * 为什么不用 `scrollIntoView`：它会把**窗口**一起滚（WebView 里表现为整页乱跳，见
 * `src/mobile/hooks/useCaretIntoView` 的实测结论）。这里只调「目标所在的那条滚动链」的
 * scrollLeft / scrollTop：卡内表格的横向容器、正文纵向容器各滚各的。
 *
 * 为什么需要单独一份：卡内输入是真实 `<input>/<select>`（不是 contenteditable 光标），
 * 移动端 `useCaretIntoView` 只处理正文选区；键盘弹出 / dock 面板展开后浏览器自己的
 * 「把焦点滚进视口」是按**整页视口**算的，会把它停在 dock 或键盘后面（261124 同类现场）。
 *
 * 边界：只在卡根上装（移动端编辑态），聚焦/视口变化才排一次（280ms 等键盘动画、120ms 等面板稳定），
 * 不监听滚动 —— 不跟用户的手势抢滚动。桌面不加载（调用方按 isMobileHost 决定）。
 */

/** 聚焦后等键盘动画结束再滚（键盘弹起 ≈ 250–300ms）。 */
export const MOBILE_INPUT_REVEAL_DELAY_MS = 280;
/** 键盘 / 面板改变视口后再复核一次的合并窗口。 */
const VIEWPORT_SETTLE_MS = 120;
/** 距滚动容器边缘的安全边距（不能让控件顶着边框）。 */
const EDGE_MARGIN = 16;
/** 只对表单控件做跟随（卡内按钮不需要键盘让位）。 */
const CONTROL_TAGS = new Set(["INPUT", "SELECT", "TEXTAREA"]);

export interface BoxLike {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** 纯几何：目标盒相对容器可视盒要滚多少（正数 = 往右下滚）。 */
export function revealDeltaOf(target: BoxLike, container: BoxLike, margin = EDGE_MARGIN): { left: number; top: number } {
  let left = 0;
  let top = 0;
  if (target.right > container.right - margin) left = target.right - (container.right - margin);
  else if (target.left < container.left + margin) left = target.left - (container.left + margin);
  if (target.bottom > container.bottom - margin) top = target.bottom - (container.bottom - margin);
  else if (target.top < container.top + margin) top = target.top - (container.top + margin);
  return { left, top };
}

/** 是否是卡内表单控件（大写 tagName，兼容 SVG 目标）。 */
export function isCardControl(el: Element | null): el is HTMLElement {
  return !!el && CONTROL_TAGS.has(el.tagName);
}

function scrollableOf(el: HTMLElement): { x: boolean; y: boolean } | null {
  const style = window.getComputedStyle(el);
  const x = (style.overflowX === "auto" || style.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 2;
  const y = (style.overflowY === "auto" || style.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 2;
  return x || y ? { x, y } : null;
}

/**
 * 当前「真正看得见」的底边：可视化视口（键盘弹起后 Chrome 会缩它）与编辑 dock 上沿取更近者。
 * dock 是 fixed 悬浮在键盘上方的一层，浏览器不知道它，必须自己让出来。
 */
function visibleViewportBottom(): number {
  const vv = window.visualViewport;
  let bottom = (vv?.offsetTop ?? 0) + (vv?.height ?? window.innerHeight);
  const dock = document.querySelector<HTMLElement>(".mobile-editor-dock");
  if (dock) {
    const rect = dock.getBoundingClientRect();
    if (rect.height > 0 && rect.top > 0 && rect.top < bottom) bottom = rect.top;
  }
  return bottom;
}

/**
 * 把元素滚进它自己的滚动链可视区。**每层重新量一次目标矩形**（上一步滚完目标就动了），
 * 由内向外处理；返回是否真的滚过（便于测试/排障）。
 */
export function revealElement(el: HTMLElement): boolean {
  const bottom = visibleViewportBottom();
  const viewportWidth = window.innerWidth;
  let moved = false;
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const can = scrollableOf(node);
    if (can) {
      const rect = node.getBoundingClientRect();
      const box: BoxLike = {
        top: Math.max(rect.top, 0),
        bottom: Math.min(rect.bottom, bottom),
        left: Math.max(rect.left, 0),
        right: Math.min(rect.right, viewportWidth),
      };
      const delta = revealDeltaOf(el.getBoundingClientRect(), box);
      if (can.x && delta.left !== 0) {
        node.scrollLeft += delta.left;
        moved = true;
      }
      if (can.y && delta.top !== 0) {
        node.scrollTop += delta.top;
        moved = true;
      }
    }
    node = node.parentElement;
  }
  return moved;
}

/**
 * 在卡根上安装移动端输入跟随：聚焦 / 键盘或面板改变视口时，把当前控件滚进可视区。
 * 返回卸载函数（组件卸载或退出编辑态时调用）。
 */
export function installMobileInputReveal(root: HTMLElement): () => void {
  let timer = 0;
  const revealActive = () => {
    const active = document.activeElement;
    if (active && root.contains(active) && isCardControl(active)) revealElement(active);
  };
  const schedule = (delay: number) => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = 0;
      revealActive();
    }, delay);
  };
  const onFocusIn = (event: Event) => {
    if (isCardControl(event.target as Element | null)) schedule(MOBILE_INPUT_REVEAL_DELAY_MS);
  };
  const onViewportChange = () => {
    const active = document.activeElement;
    if (active && root.contains(active) && isCardControl(active)) schedule(VIEWPORT_SETTLE_MS);
  };
  root.addEventListener("focusin", onFocusIn);
  window.addEventListener("resize", onViewportChange);
  const visualViewport = window.visualViewport;
  visualViewport?.addEventListener("resize", onViewportChange);
  return () => {
    if (timer) window.clearTimeout(timer);
    root.removeEventListener("focusin", onFocusIn);
    window.removeEventListener("resize", onViewportChange);
    visualViewport?.removeEventListener("resize", onViewportChange);
  };
}
