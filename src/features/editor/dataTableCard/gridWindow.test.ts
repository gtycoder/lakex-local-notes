/**
 * 表格行窗口纯函数（大卡虚拟化）：区间 / overscan / 夹取 / pinned 聚焦行保留。
 *
 * 这些数字就是组件 spacer 与 DOM 行数的唯一来源：改动窗口算法必须先让这里过。
 */
import { describe, expect, it } from "vitest";
import {
  GRID_FALLBACK_VIEWPORT_ROWS,
  GRID_OVERSCAN,
  GRID_ROW_HEIGHT,
  clampGridScrollTop,
  computeGridWindow,
  sameGridWindow,
} from "./gridWindow";

const base = {
  rowCount: 200,
  rowHeight: 40,
  viewportHeight: 400,
  scrollTop: 0,
} as const;

describe("computeGridWindow：区间与 spacer", () => {
  it("顶部：首行 + overscan 起算；底部 spacer 补齐剩余行", () => {
    const win = computeGridWindow(base);
    expect(win.start).toBe(0);
    expect(win.end).toBe(10 + GRID_OVERSCAN);
    expect(win.indexes).toHaveLength(10 + GRID_OVERSCAN);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe((200 - (10 + GRID_OVERSCAN)) * 40);
    expect(win.totalHeight).toBe(200 * 40);
    expect(win.firstVisible).toBe(0);
    expect(win.visibleRows).toBe(10);
  });

  it("中部：上下各 overscan，spacer 高度与总高一致", () => {
    const win = computeGridWindow({ ...base, scrollTop: 4000 });
    expect(win.firstVisible).toBe(100);
    expect(win.start).toBe(100 - GRID_OVERSCAN);
    expect(win.end).toBe(100 + 10 + GRID_OVERSCAN);
    expect(win.paddingTop).toBe((100 - GRID_OVERSCAN) * 40);
    expect(win.paddingBottom).toBe((200 - (100 + 10 + GRID_OVERSCAN)) * 40);
    // 行不重叠不缺口：窗口 + 上下 spacer = 总高。
    expect(win.paddingTop + win.indexes.length * 40 + win.paddingBottom).toBe(win.totalHeight);
  });

  it("底部：scrollTop 夹到 maxScrollTop，窗口贴底且 bottom spacer = 0", () => {
    const win = computeGridWindow({ ...base, scrollTop: 999999 });
    expect(win.scrollTop).toBe(200 * 40 - 400);
    expect(win.firstVisible).toBe(190);
    expect(win.end).toBe(200);
    expect(win.indexes[win.indexes.length - 1]).toBe(199);
    expect(win.paddingBottom).toBe(0);
  });

  it("行数不足一屏：全部渲染，spacer 归零", () => {
    const win = computeGridWindow({ ...base, rowCount: 3, scrollTop: 999 });
    expect(win.indexes).toEqual([0, 1, 2]);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe(0);
    expect(win.scrollTop).toBe(0);
    expect(win.maxScrollTop).toBe(0);
  });

  it("空表：空窗口、零高度，不抛错", () => {
    const win = computeGridWindow({ ...base, rowCount: 0 });
    expect(win.indexes).toEqual([]);
    expect(win.totalHeight).toBe(0);
    expect(win.visibleRows).toBe(0);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe(0);
  });

  it("overscan 可配；0 时只渲染视口行", () => {
    const win = computeGridWindow({ ...base, overscan: 0 });
    expect(win.indexes).toHaveLength(10);
    expect(win.start).toBe(0);
    expect(win.end).toBe(10);
  });
});

describe("computeGridWindow：pinned 聚焦行保留", () => {
  it("聚焦行在下方视野外 ⇒ 索引里额外保留，窗口本体不变", () => {
    const win = computeGridWindow({ ...base, scrollTop: 4000, pinnedIndex: 199 });
    expect(win.indexes[0]).toBe(100 - GRID_OVERSCAN);
    expect(win.indexes[win.indexes.length - 1]).toBe(199);
    // 中间的空洞由组件用 gap spacer 跳过；窗口本体仍然只有一行缓冲。
    expect(win.paddingBottom).toBe(0);
    expect(win.paddingTop).toBe((100 - GRID_OVERSCAN) * 40);
  });

  it("聚焦行在上方视野外（顶部编辑、滚到底）⇒ 仍保留索引 0", () => {
    const win = computeGridWindow({ ...base, scrollTop: 7600, pinnedIndex: 0 });
    expect(win.indexes[0]).toBe(0);
    expect(win.indexes[1]).toBe(184);
    expect(win.paddingTop).toBe(0);
  });

  it("聚焦行已在窗口内：不重复添加", () => {
    const win = computeGridWindow({ ...base, scrollTop: 4000, pinnedIndex: 100 });
    expect(win.indexes.filter((index) => index === 100)).toHaveLength(1);
    expect(win.indexes).toHaveLength(10 + GRID_OVERSCAN * 2);
  });

  it("非法 pinned（越界 / 非整数）忽略", () => {
    expect(computeGridWindow({ ...base, pinnedIndex: -1 }).indexes).toHaveLength(16);
    expect(computeGridWindow({ ...base, pinnedIndex: 200 }).indexes).toHaveLength(16);
    expect(computeGridWindow({ ...base, pinnedIndex: 1.5 }).indexes).toHaveLength(16);
  });
});

describe("computeGridWindow：视口、表头与容错", () => {
  it("viewportHeight=0（jsdom / 隐藏标签页）按 fallback 行数估一屏", () => {
    const win = computeGridWindow({ ...base, viewportHeight: 0 });
    expect(win.visibleRows).toBe(GRID_FALLBACK_VIEWPORT_ROWS);
    expect(win.indexes).toHaveLength(GRID_FALLBACK_VIEWPORT_ROWS + GRID_OVERSCAN);
    expect(win.viewportHeight).toBe(GRID_FALLBACK_VIEWPORT_ROWS * 40);
  });

  it("sticky 表头占内容流：窗口起点扣表头高度，总高含表头", () => {
    const win = computeGridWindow({ ...base, headerHeight: 30, scrollTop: 30 + 4000 });
    expect(win.totalHeight).toBe(30 + 200 * 40);
    expect(win.firstVisible).toBe(100);
    expect(win.start).toBe(100 - GRID_OVERSCAN);
    expect(win.paddingTop).toBe((100 - GRID_OVERSCAN) * 40);
  });

  it("非法 rowCount / rowHeight / scrollTop 回落安全值", () => {
    const win = computeGridWindow({
      rowCount: Number.NaN,
      rowHeight: Number.NaN,
      viewportHeight: Number.NaN,
      scrollTop: Number.NaN,
    });
    expect(win.indexes).toEqual([]);
    expect(win.totalHeight).toBe(0);

    const fallback = computeGridWindow({ ...base, rowCount: -5, rowHeight: 0 });
    expect(fallback.totalHeight).toBe(0);

    const negativeScroll = computeGridWindow({ ...base, scrollTop: -100 });
    expect(negativeScroll.scrollTop).toBe(0);
    expect(negativeScroll.firstVisible).toBe(0);
  });

  it("实测行高（移动端 44）参与所有几何计算", () => {
    const win = computeGridWindow({ ...base, rowHeight: 44, viewportHeight: 440 });
    expect(win.visibleRows).toBe(10);
    expect(win.totalHeight).toBe(200 * 44);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe((200 - 16) * 44);
  });
});

describe("clampGridScrollTop / sameGridWindow", () => {
  it("夹取到 [0, 内容高 - 视口高]", () => {
    expect(clampGridScrollTop(-10, 8000, 400)).toBe(0);
    expect(clampGridScrollTop(7999, 8000, 400)).toBe(7600);
    expect(clampGridScrollTop(120, 8000, 400)).toBe(120);
    expect(clampGridScrollTop(120, 200, 400)).toBe(0);
    expect(clampGridScrollTop(Number.NaN, 8000, 400)).toBe(0);
  });

  it("窗口等价判断：滚动范围内同窗口 = true，换窗口 / pinned 变化 = false", () => {
    const a = computeGridWindow(base);
    const b = computeGridWindow({ ...base, scrollTop: 3 });
    expect(sameGridWindow(a, b)).toBe(true);
    const moved = computeGridWindow({ ...base, scrollTop: 400 });
    expect(sameGridWindow(a, moved)).toBe(false);
    const pinned = computeGridWindow({ ...base, pinnedIndex: 150 });
    expect(sameGridWindow(a, pinned)).toBe(false);
    expect(GRID_ROW_HEIGHT).toBe(40);
    expect(GRID_OVERSCAN).toBe(6);
  });
});
