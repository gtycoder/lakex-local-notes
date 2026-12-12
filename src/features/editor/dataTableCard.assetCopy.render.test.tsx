// @vitest-environment jsdom
/**
 * 「内联数据表卡」跨文档粘贴补全（P2a）· 组件行为护栏（261209）。
 *
 * 钉：
 *  ① 同文档（url noteId = 宿主）不调 IPC；
 *  ② 跨文档：按 filename 去重调一次 copyDataTableAssetsToDocument，成功项就地重写、顺序不变；
 *  ③ 失败项丢弃引用 + 卡内可读提示；
 *  ④ 复制期间不重复触发；写回后重复渲染不再调；
 *  ⑤ 卸载后不再写值；
 *  ⑥ viewer 只读不复制，只给静态提示。
 */
import { act, createElement, type ComponentType, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./dataTableAssetCopy", () => ({ copyDataTableAssetsToDocument: vi.fn() }));

import { copyDataTableAssetsToDocument, type DataTableAssetCopyResult } from "./dataTableAssetCopy";
import { dataTableCardConfig } from "./dataTableCard";
import { addFieldOfType, createDataTableValue } from "./dataTableCard/model";
import { updateCell } from "../../core/dataTableCard/ops";
import type { DataTableAttachmentRef, DataTableCardValue } from "../../core/dataTableCard/value";

type CardProps = { editor?: unknown; cardValue?: unknown; updateCardValue?: (value: DataTableCardValue) => void };
const Editor = dataTableCardConfig.editorComponent as unknown as ComponentType<CardProps>;
const Viewer = dataTableCardConfig.viewerComponent as unknown as ComponentType<CardProps>;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let mounted = true;

const ref = (noteId: string, filename: string, overrides: Partial<DataTableAttachmentRef> = {}): DataTableAttachmentRef => ({
  filename,
  url: "http://127.0.0.1:19876/" + noteId + "/" + filename,
  name: filename,
  size: 10,
  mime: "image/png",
  ...overrides,
});

const refOfValue = (value: DataTableCardValue, recordIndex: number, fieldId: string) =>
  value.records[recordIndex].values[fieldId] as DataTableAttachmentRef[];

/** grid 模板（2 行）+ 一个附件字段；cells[recordIndex] 是该行附件引用。 */
function valueWith(cells: DataTableAttachmentRef[][]): { value: DataTableCardValue; fieldId: string } {
  let value = createDataTableValue("grid");
  value = addFieldOfType(value, "attachment");
  const fieldId = value.fields[value.fields.length - 1].id;
  value.records.forEach((record, index) => {
    if (cells[index]?.length) value = updateCell(value, record.id, fieldId, cells[index]);
  });
  return { value, fieldId };
}

const mount = (node: ReactElement, noteId: string | null = "note-b"): HTMLElement => {
  act(() => {
    root.render(createElement("div", noteId ? { "data-note-id": noteId } : null, node));
  });
  return host;
};

/** 冲掉 effect + 复制 promise 的微任务（组件不用防抖计时器）。 */
const flush = async (): Promise<void> => {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(copyDataTableAssetsToDocument).mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  mounted = true;
});

afterEach(() => {
  if (mounted) act(() => { root.unmount(); });
  host.remove();
  vi.unstubAllGlobals();
});

describe("数据表卡：跨文档粘贴补全", () => {
  it("同文档（引用 noteId = 宿主）直接跳过，不调 IPC、不写卡值", async () => {
    const { value } = valueWith([[ref("note-b", "same.png")], [ref("note-b", "other.png")]]);
    const onUpdate = vi.fn();
    mount(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    await flush();
    expect(copyDataTableAssetsToDocument).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("跨文档：按 filename 去重调一次，成功项就地重写（顺序不变），同文档引用不动", async () => {
    const a1 = ref("note-a", "a1.png", { name: "猫.png" });
    const a2 = ref("note-a", "a2.png");
    const b1 = ref("note-b", "b1.png");
    const { value, fieldId } = valueWith([[a1, a2], [b1]]);
    const nextA1 = { ...a1, filename: "new-a1.png", url: "http://127.0.0.1:19876/note-b/new-a1.png" };
    const nextA2 = { ...a2, filename: "new-a2.png", url: "http://127.0.0.1:19876/note-b/new-a2.png" };
    vi.mocked(copyDataTableAssetsToDocument).mockResolvedValue({ refs: [nextA1, nextA2], failures: [] });

    const onUpdate = vi.fn();
    const el = mount(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    await flush();

    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);
    expect(copyDataTableAssetsToDocument).toHaveBeenCalledWith("note-a", "note-b", [a1, a2]);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const written = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(refOfValue(written, 0, fieldId)).toEqual([nextA1, nextA2]);
    expect(refOfValue(written, 1, fieldId)).toEqual([b1]);
    expect(refOfValue(written, 0, fieldId)[0].name).toBe("猫.png");
    expect(el.textContent).not.toContain("复制失败");

    // 写回后的值再次渲染：引用已指向本文档 ⇒ 不再重复调 IPC / 不再写值。
    act(() => { root.render(createElement("div", { "data-note-id": "note-b" }, createElement(Editor, { cardValue: written, updateCardValue: onUpdate }))); });
    await flush();
    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("同一源文件出现在多个单元格：只请求一次，两个单元格都重写", async () => {
    const shared = ref("note-a", "shared.png");
    const { value, fieldId } = valueWith([[shared], [shared]]);
    const rewritten = { ...shared, filename: "new-shared.png", url: "http://127.0.0.1:19876/note-b/new-shared.png" };
    vi.mocked(copyDataTableAssetsToDocument).mockResolvedValue({ refs: [rewritten], failures: [] });

    const onUpdate = vi.fn();
    mount(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    await flush();

    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);
    expect(vi.mocked(copyDataTableAssetsToDocument).mock.calls[0][2]).toEqual([shared]);
    const written = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(refOfValue(written, 0, fieldId)).toEqual([rewritten]);
    expect(refOfValue(written, 1, fieldId)).toEqual([rewritten]);
  });

  it("失败项丢弃引用并在卡内提示（成功项仍写回）", async () => {
    const ok = ref("note-a", "ok.png");
    const bad = ref("note-a", "bad.png", { name: "坏图.png" });
    const { value, fieldId } = valueWith([[ok, bad]]);
    const rewrittenOk = { ...ok, filename: "new-ok.png", url: "http://127.0.0.1:19876/note-b/new-ok.png" };
    vi.mocked(copyDataTableAssetsToDocument).mockResolvedValue({
      refs: [rewrittenOk],
      failures: [{ filename: bad.filename, name: bad.name, reason: "目标磁盘已满" }],
    });

    const onUpdate = vi.fn();
    const el = mount(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    await flush();

    expect(onUpdate).toHaveBeenCalledTimes(1);
    const written = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(refOfValue(written, 0, fieldId)).toEqual([rewrittenOk]);
    expect(el.textContent).toContain("1 个附件复制失败");
    expect(el.textContent).toContain("坏图.png");
    expect(el.textContent).toContain("目标磁盘已满");
    // 丢弃后不再有跨文档引用 ⇒ 不重试、不循环
    await flush();
    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it("复制期间重复渲染 / 卡值变化不重复触发；落地后只写一次", async () => {
    const a1 = ref("note-a", "a1.png");
    const { value, fieldId } = valueWith([[a1]]);
    let resolveCopy!: (result: DataTableAssetCopyResult) => void;
    vi.mocked(copyDataTableAssetsToDocument).mockReturnValue(new Promise<DataTableAssetCopyResult>((resolve) => {
      resolveCopy = resolve;
    }));

    const onUpdate = vi.fn();
    mount(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    await flush();
    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);

    // 复制还没落地时卡值被外部改动（撤销/他端）且仍带同一跨文档引用：仍然只飞一次。
    const changed = updateCell(value, value.records[1].id, value.fields[0].id, "同时编辑");
    act(() => {
      root.render(createElement("div", { "data-note-id": "note-b" }, createElement(Editor, { cardValue: changed, updateCardValue: onUpdate })));
    });
    await flush();
    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);

    const rewritten = { ...a1, filename: "new-a1.png", url: "http://127.0.0.1:19876/note-b/new-a1.png" };
    await act(async () => { resolveCopy({ refs: [rewritten], failures: [] }); });
    await flush();

    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const written = onUpdate.mock.calls[0][0] as DataTableCardValue;
    expect(refOfValue(written, 0, fieldId)).toEqual([rewritten]);
    // 复制期间的外部编辑没有丢
    expect(written.records[1].values[value.fields[0].id]).toBe("同时编辑");
  });

  it("组件卸载后复制才完成：不再回写卡值", async () => {
    const a1 = ref("note-a", "a1.png");
    const { value } = valueWith([[a1]]);
    let resolveCopy!: (result: DataTableAssetCopyResult) => void;
    vi.mocked(copyDataTableAssetsToDocument).mockReturnValue(new Promise<DataTableAssetCopyResult>((resolve) => {
      resolveCopy = resolve;
    }));

    const onUpdate = vi.fn();
    mount(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }));
    await flush();
    expect(copyDataTableAssetsToDocument).toHaveBeenCalledTimes(1);

    act(() => { root.unmount(); });
    mounted = false;
    await act(async () => {
      resolveCopy({ refs: [{ ...a1, filename: "new-a1.png", url: "http://127.0.0.1:19876/note-b/new-a1.png" }], failures: [] });
    });
    await flush();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("viewer 只读：跨文档引用只给静态提示，绝不调 IPC、不写值（无按钮）", async () => {
    const { value } = valueWith([[ref("note-a", "a1.png"), ref("note-a", "a2.png")]]);
    const el = mount(createElement(Viewer, { cardValue: value }));
    await flush();
    expect(copyDataTableAssetsToDocument).not.toHaveBeenCalled();
    expect(el.textContent).toContain("2 个附件来自其它文档");
    expect(el.querySelectorAll("button")).toHaveLength(0);
  });

  it("找不到宿主文档 id 时不做检测（不猜 noteId、不调 IPC）", async () => {
    const { value } = valueWith([[ref("note-a", "a1.png")]]);
    const onUpdate = vi.fn();
    mount(createElement(Editor, { cardValue: value, updateCardValue: onUpdate }), null);
    await flush();
    expect(copyDataTableAssetsToDocument).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();
  });
});
