/**
 * 表格视图的行窗口（纯计算）—— 大卡虚拟化的唯一几何来源。
 *
 * 口径：
 * - **行高固定**（CSS `--lake-data-table-row-h`，低档 40px / 移动端 44px）。固定行高才能用
 *   `rowCount × rowHeight` 精确算出 spacer 高度；行内容超出一行时由 CSS 裁切（见 dataTableCard.css），
 *   不允许某一行把表格撑高（否则滚动位置会跳）。
 * - 渲染窗口 = 视口行 + 上下各 `overscan` 行；聚焦/编辑中的行额外保留（可能不在连续窗口里，
 *   由组件用 gap spacer 跳过去渲染，不会把中间几百行一起挂上）。
 * - `viewportHeight <= 0`（jsdom / 卡片在隐藏标签页里）按 `fallbackViewportRows` 行估，
 *   保证首帧也能渲染出一屏可交互的行，而不是只渲染 overscan。
 * - 表头 sticky 在滚动容器里占普通文档流的头部高度：窗口从 `scrollTop - headerHeight` 开始算，
 *   否则会差一行；spacer / 总高度不变。
 * - 滚动位置始终夹在 `[0, totalHeight - viewportHeight]`。
 *
 * 纯函数、无 DOM 依赖；边界全部容错（NaN / 负数 / 非整数一律回落到安全值）。
 */

/** 桌面行高（与 CSS `--lake-data-table-row-h` 默认值一致；仅作测量前后的兜底）。 */
export const GRID_ROW_HEIGHT = 40;
/** 视口上下各多渲染的行数（滚动时提前挂载，避免空白条）。 */
export const GRID_OVERSCAN = 6;
/** 量不到视口高度时（jsdom / 隐藏标签页）按多少行估一屏。 */
export const GRID_FALLBACK_VIEWPORT_ROWS = 10;

export interface GridWindowInput {
  /** 结果集行数（筛选/排序后的 records.length）。 */
  rowCount: number;
  /** 单行高度（测量值优先，缺省 GRID_ROW_HEIGHT）。 */
  rowHeight: number;
  /** 滚动容器可视高度（clientHeight；<= 0 走 fallback）。 */
  viewportHeight: number;
  /** 滚动容器 scrollTop。 */
  scrollTop: number;
  /** 上下缓冲行数，缺省 GRID_OVERSCAN。 */
  overscan?: number;
  /** 聚焦/编辑中的行索引：即使滚出窗口也保留渲染。 */
  pinnedIndex?: number | null;
  /** sticky 表头高度（滚动容器内容流里的头部高度）。 */
  headerHeight?: number;
  /** 量不到视口高度时按多少行估一屏，缺省 GRID_FALLBACK_VIEWPORT_ROWS。 */
  fallbackViewportRows?: number;
}

export interface GridWindow {
  /** 连续窗口 [start, end)。 */
  start: number;
  /** 连续窗口右开边界。 */
  end: number;
  /** 实际需要渲染的行索引（升序；含 pinned，可能不连续）。 */
  indexes: number[];
  /** 第一行之前的 spacer 高度。 */
  paddingTop: number;
  /** 最后一行之后的 spacer 高度（含 pinned 之后的缺口由组件自行插入）。 */
  paddingBottom: number;
  /** 整个表体（不含表头）的滚动高度。 */
  totalHeight: number;
  /** 参与计算的视口高度（fallback 后的值）。 */
  viewportHeight: number;
  /** 夹取后的 scrollTop。 */
  scrollTop: number;
  maxScrollTop: number;
  /** 窗口第一行的可见索引（未加 overscan）。 */
  firstVisible: number;
  /** 一屏大约能放下的行数。 */
  visibleRows: number;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 滚动位置夹到合法区间（内容变短 / 筛选后复位）。 */
export function clampGridScrollTop(scrollTop: number, totalHeight: number, viewportHeight: number): number {
  const total = Math.max(0, finite(totalHeight) ?? 0);
  const viewport = Math.max(0, finite(viewportHeight) ?? 0);
  const top = Math.max(0, finite(scrollTop) ?? 0);
  return clamp(top, 0, Math.max(0, total - viewport));
}

/** 计算行窗口。空表返回空窗口，不抛错。 */
export function computeGridWindow(input: GridWindowInput): GridWindow {
  const rawRowCount = finite(input.rowCount);
  const rowCount = rawRowCount === null ? 0 : Math.max(0, Math.floor(rawRowCount));
  const measuredRowHeight = finite(input.rowHeight);
  const rowHeight = measuredRowHeight && measuredRowHeight > 0 ? measuredRowHeight : GRID_ROW_HEIGHT;
  const rawHeaderHeight = finite(input.headerHeight);
  const headerHeight = rawHeaderHeight && rawHeaderHeight > 0 ? rawHeaderHeight : 0;
  const fallbackRows = Math.max(1, Math.floor(finite(input.fallbackViewportRows) ?? GRID_FALLBACK_VIEWPORT_ROWS));
  const measuredViewport = finite(input.viewportHeight);
  const viewportHeight = measuredViewport && measuredViewport > 0 ? measuredViewport : rowHeight * fallbackRows;
  const requestedOverscan = finite(input.overscan);
  const overscan = requestedOverscan === null ? GRID_OVERSCAN : Math.max(0, Math.floor(requestedOverscan));
  const totalHeight = rowCount === 0 ? 0 : headerHeight + rowCount * rowHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const scrollTop = clampGridScrollTop(input.scrollTop, totalHeight, viewportHeight);

  if (rowCount === 0) {
    return {
      start: 0,
      end: 0,
      indexes: [],
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight,
      viewportHeight,
      scrollTop,
      maxScrollTop,
      firstVisible: 0,
      visibleRows: 0,
    };
  }

  const bodyTop = Math.max(0, scrollTop - headerHeight);
  const firstVisible = clamp(Math.floor(bodyTop / rowHeight), 0, rowCount - 1);
  const visibleRows = Math.max(1, Math.min(rowCount, Math.ceil(viewportHeight / rowHeight)));
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(rowCount, firstVisible + visibleRows + overscan);

  const indexes: number[] = [];
  for (let index = start; index < end; index += 1) indexes.push(index);

  const pinned = finite(input.pinnedIndex);
  if (pinned !== null && Number.isInteger(pinned) && pinned >= 0 && pinned < rowCount) {
    if (pinned < start || pinned >= end) {
      let at = 0;
      while (at < indexes.length && indexes[at] < pinned) at += 1;
      indexes.splice(at, 0, pinned);
    }
  }

  const first = indexes[0] ?? 0;
  const last = indexes[indexes.length - 1] ?? -1;
  return {
    start,
    end,
    indexes,
    paddingTop: first * rowHeight,
    paddingBottom: last >= 0 ? (rowCount - last - 1) * rowHeight : rowCount * rowHeight,
    totalHeight,
    viewportHeight,
    scrollTop,
    maxScrollTop,
    firstVisible,
    visibleRows,
  };
}

/** 两次窗口是否等价（滚动事件里用来跳过无意义的重渲染）。 */
export function sameGridWindow(a: GridWindow, b: GridWindow): boolean {
  if (
    a.start !== b.start ||
    a.end !== b.end ||
    a.indexes.length !== b.indexes.length ||
    a.paddingTop !== b.paddingTop ||
    a.paddingBottom !== b.paddingBottom ||
    a.totalHeight !== b.totalHeight ||
    a.viewportHeight !== b.viewportHeight
  ) {
    return false;
  }
  for (let index = 0; index < a.indexes.length; index += 1) {
    if (a.indexes[index] !== b.indexes[index]) return false;
  }
  return true;
}
