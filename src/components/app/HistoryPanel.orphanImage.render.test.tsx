// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getNoteInfo: vi.fn(async () => ({ contentHash: "hash" })),
  listNoteHistory: vi.fn(async (): Promise<unknown[]> => []),
  listNoteOrphans: vi.fn(async () => [{ filename: "shot.png", size: 1234, mimeType: "image/png", protectedByHistory: false }]),
  previewNoteOrphan: vi.fn(async () => ({ kind: "image", data: "data:image/png;base64,AAAA", size: 1234 })),
  previewHistorySnapshot: vi.fn(async () => null),
  createHistorySnapshot: vi.fn(),
  restoreHistory: vi.fn(),
  deleteHistory: vi.fn(),
  cleanNoteOrphans: vi.fn(),
}));
vi.mock("../../lib/native", () => ({ native: h }));
vi.mock("./HistorySnapshotPreview", () => ({ HistorySnapshotPreview: () => null }));
vi.mock("./NoteDocPreview", () => ({ NoteDocPreview: () => null }));

import { HistoryPanel } from "./HistoryPanel";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const flush = (ms = 20) => act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, ms)); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  (h as unknown as { assetToken?: string }).assetToken = "tok";
  (window as unknown as { lakeNative?: unknown }).lakeNative = h;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (window as unknown as { lakeNative?: unknown }).lakeNative;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("HistoryPanel · 回收站孤儿图片预览（task-31）", () => {
  it("图片预览走资源服务 ?w=1024 缩略档（含 token），不读 base64；失败回落原图一次后占位", async () => {
    act(() => root.render(createElement(HistoryPanel, { open: true, noteId: "n1", onClose: vi.fn(), onRestored: vi.fn() })));
    await flush();
    const orphanTab = [...document.querySelectorAll<HTMLButtonElement>(".ln-tabs__item")].find((b) => b.textContent?.includes("未引用文件"))!;
    act(() => orphanTab.click());
    await flush();
    const file = [...document.querySelectorAll< HTMLElement >(".ln-list-item__text")].find((e) => e.textContent === "shot.png")!;
    act(() => file.click());
    await flush();

    expect(h.previewNoteOrphan).not.toHaveBeenCalled();
    const img = document.querySelector<HTMLImageElement>(".history-preview-image")!;
    expect(img).not.toBeNull();
    const url = new URL(img.src);
    expect(url.searchParams.get("w")).toBe("1024");
    expect(url.searchParams.get("token")).toBe("tok");

    act(() => img.dispatchEvent(new Event("error", { bubbles: true })));
    const fallback = document.querySelector<HTMLImageElement>(".history-preview-image")!;
    const fallbackUrl = new URL(fallback.src);
    expect(fallbackUrl.searchParams.get("w")).toBeNull();
    expect(fallbackUrl.searchParams.get("token")).toBe("tok");

    act(() => fallback.dispatchEvent(new Event("error", { bubbles: true })));
    await flush();
    expect(document.querySelector(".history-preview-image")).toBeNull();
    expect(document.querySelector(".history-preview-text")?.textContent).toBe("图片加载失败");
  });

  it("D3 提示迁移：动作按钮/预览行走 Tooltip（原生 title 摘除、aria-label 保留），快照徽标说明仍是原生 title", async () => {
    h.listNoteHistory.mockResolvedValueOnce([{
      id: 7, createdAt: "2026-11-10T10:00:00.000Z", size: 2048, contentHash: "hash",
      refCount: 1, filePath: "/tmp/snap", protectedUntil: null, kind: "doc",
    }]);
    act(() => root.render(createElement(HistoryPanel, { open: true, noteId: "n1", onClose: vi.fn(), onRestored: vi.fn() })));
    await flush();

    const create = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("创建快照"))!;
    expect(create.hasAttribute("title")).toBe(false);

    // 快照行预览主区 = div：迁到 Tooltip 后用提示文字补可访问名（原 aria-label 不存在）
    const main = document.querySelector<HTMLElement>(".ln-row2__main")!;
    expect(main.getAttribute("aria-label")).toContain("预览快照：");
    expect(main.hasAttribute("title")).toBe(false);

    const restore = document.querySelector<HTMLButtonElement>('button[aria-label="恢复此版本"]')!;
    expect(restore.hasAttribute("title")).toBe(false);
    expect(restore.getAttribute("aria-label")).toBe("恢复此版本");
    const remove = document.querySelector<HTMLButtonElement>('button[aria-label="删除快照"]')!;
    expect(remove.hasAttribute("title")).toBe(false);

    // 快照徽标 = 长说明、非交互 ⇒ 保留原生 title（由全局 NativeTitleTips 转气泡）
    const current = [...document.querySelectorAll<HTMLElement>(".badge")].find((el) => el.textContent?.trim() === "当前")!;
    expect(current.getAttribute("title")).toContain("正文与当前已保存版本一致");

    const orphanTab = [...document.querySelectorAll<HTMLButtonElement>(".ln-tabs__item")].find((b) => b.textContent?.includes("未引用文件"))!;
    act(() => orphanTab.click());
    await flush();
    const file = [...document.querySelectorAll<HTMLElement>(".ln-list-item__text")].find((e) => e.textContent === "shot.png")!;
    expect(file.hasAttribute("title")).toBe(false);
    expect(file.getAttribute("aria-label")).toBe("预览文件 shot.png");
    const clean = document.querySelector<HTMLButtonElement>('button[aria-label="清理该文件"]')!;
    expect(clean.hasAttribute("title")).toBe(false);
  });
});
