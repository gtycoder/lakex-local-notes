import { describe, expect, it, vi } from "vitest";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { parseBitableBody } from "../../../core/bitableDoc.js";
import { executeDataTableConversion, type DataTableConvertDeps } from "./convertExecution.js";

const HOST = "note-host";
const OTHER = "note-other";
const FILE_A = "1700000000000_abcdef12.png";
const FILE_B = "1700000000001_1234abcd.pdf";

function urlOf(noteId: string, filename: string): string {
  return "http://127.0.0.1:19877/" + noteId + "/" + filename;
}

function fixture(): DataTableCardValue {
  return {
    version: 1,
    tableId: "tbl-demo",
    name: "项目数据",
    fields: [
      { id: "f-name", name: "任务", type: "text" },
      { id: "f-file", name: "附件", type: "attachment" },
    ],
    records: [
      {
        id: "r1",
        values: {
          "f-name": "写方案",
          "f-file": [
            { filename: FILE_A, url: urlOf(HOST, FILE_A), name: "方案.png", size: 10 },
            { filename: FILE_B, url: urlOf(OTHER, FILE_B), name: "复盘.pdf", size: 20 },
          ],
        },
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
    ],
    views: [{ id: "v1", name: "表格", type: "grid" }],
    activeViewId: "v1",
  };
}

interface Harness {
  deps: DataTableConvertDeps;
  create: ReturnType<typeof vi.fn>;
  copy: ReturnType<typeof vi.fn>;
  save: ReturnType<typeof vi.fn>;
  discard: ReturnType<typeof vi.fn>;
  replace: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<{ createError: Error; copyFailures: boolean; saveError: Error; replaceResult: boolean }> = {}): Harness {
  const create = vi.fn(async (_parentId: string | null, title: string) => ({ id: "new-bit", title }));
  const copy = vi.fn(async (_sourceNoteId: string, _targetNoteId: string, refs: Array<{ filename: string; url: string; name: string; size: number }>) => ({
    refs: refs.map((ref, index) => ({
      sourceFilename: ref.filename,
      filename: "copy-" + index + "-" + ref.filename,
      url: urlOf("new-bit", "copy-" + index + "-" + ref.filename),
      name: ref.name,
      size: 100 + index,
      mime: "image/png",
    })),
    failures: [] as Array<{ filename: string; name: string; reason: string }>,
  }));
  if (overrides.createError) create.mockRejectedValueOnce(overrides.createError);
  if (overrides.copyFailures) {
    copy.mockResolvedValueOnce({
      refs: [],
      failures: [{ filename: FILE_A, name: "方案.png", reason: "源资产文件不存在（可能已清理）" }],
    });
  }
  const save = vi.fn(async (_noteId: string, _title: string, _body: string) => undefined);
  if (overrides.saveError) save.mockRejectedValueOnce(overrides.saveError);
  const discard = vi.fn(async (_noteId: string) => undefined);
  const replace = vi.fn((_editor: unknown, _card: unknown, _noteId: string, _title: string) => overrides.replaceResult ?? true);
  const open = vi.fn((_noteId: string) => undefined);
  return {
    deps: {
      createBitable: create,
      copyAssets: copy,
      saveNote: save,
      discardDocument: discard,
      replaceCard: replace,
      openNote: open,
    },
    create,
    copy,
    save,
    discard,
    replace,
    open,
  };
}

const input = () => ({
  value: fixture(),
  hostNoteId: HOST,
  hostTitle: "宿主文档",
  parentId: "group-1",
  editor: {},
  cardElement: { id: "card-1", isConnected: true } as unknown as HTMLElement,
});

describe("executeDataTableConversion", () => {
  it("成功：同目录创建 → 按源文档分组复制 → 保存改写后的表 → 一次性替换卡 → 打开新文档", async () => {
    const h = harness();
    const request = input();
    const result = await executeDataTableConversion(request, h.deps);
    expect(result).toEqual({ ok: true, noteId: "new-bit", title: "项目数据", attachmentCount: 2 });

    expect(h.create).toHaveBeenCalledWith("group-1", "项目数据");
    expect(h.copy).toHaveBeenCalledTimes(2);
    expect(h.copy.mock.calls.map((call) => call[0])).toEqual([HOST, OTHER]);
    expect(h.save).toHaveBeenCalledTimes(1);

    const body = h.save.mock.calls[0][2] as string;
    const doc = parseBitableBody(body);
    expect(doc).not.toBeNull();
    expect(doc!.tables[0].records[0].values["f-file"]).toEqual([
      { file: "copy-0-" + FILE_A, name: "方案.png", size: 100 },
      { file: "copy-0-" + FILE_B, name: "复盘.pdf", size: 100 },
    ]);
    expect(h.replace).toHaveBeenCalledWith({}, request.cardElement, "new-bit", "项目数据");
    expect(h.open).toHaveBeenCalledWith("new-bit");
    expect(h.discard).not.toHaveBeenCalled();
  });

  it("附件复制失败：取消转换、回滚新文档、不替换原卡", async () => {
    const h = harness({ copyFailures: true });
    const card = input().cardElement;
    const result = await executeDataTableConversion({ ...input(), cardElement: card }, h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("assets");
      expect(result.error).toContain("原卡未改动");
      expect(result.error).toContain("方案.png");
    }
    expect(h.discard).toHaveBeenCalledWith("new-bit");
    expect(h.save).not.toHaveBeenCalled();
    expect(h.replace).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
    expect(card?.isConnected).toBe(true);
  });

  it("保存失败：回滚新文档、不替换原卡", async () => {
    const h = harness({ saveError: new Error("磁盘已满") });
    const result = await executeDataTableConversion(input(), h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("save");
      expect(result.error).toContain("磁盘已满");
    }
    expect(h.discard).toHaveBeenCalledWith("new-bit");
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("创建失败：不产生回滚、不动原卡", async () => {
    const h = harness({ createError: new Error("日记本空间不能新建多维表") });
    const result = await executeDataTableConversion(input(), h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("create");
      expect(result.error).toContain("原卡未改动");
    }
    expect(h.discard).not.toHaveBeenCalled();
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("替换失败：保留已写入的新文档（不丢数据），不动原卡、不打开", async () => {
    const h = harness({ replaceResult: false });
    const result = await executeDataTableConversion(input(), h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("replace");
      expect(result.keptDocument).toBe(true);
      expect(result.noteId).toBe("new-bit");
      expect(result.error).toContain("原卡保留");
    }
    expect(h.discard).not.toHaveBeenCalled();
    expect(h.open).not.toHaveBeenCalled();
  });

  it("不可迁移附件：在创建文档之前拒绝（原卡与引用保持原样）", async () => {
    const h = harness();
    const value = fixture();
    value.records[0].values["f-file"] = [{ filename: "远端.png", url: "https://example.com/a.png", name: "远端.png", size: 1 }];
    const result = await executeDataTableConversion({ ...input(), value }, h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("plan");
      expect(result.error).toContain("无法随转换迁移");
      expect(result.error).toContain("原卡与附件引用保持原样");
    }
    expect(h.create).not.toHaveBeenCalled();
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("没有附件时不调复制通道", async () => {
    const h = harness();
    const value = fixture();
    value.fields = value.fields.filter((field) => field.id !== "f-file");
    value.records[0].values = { "f-name": "写方案" };
    const result = await executeDataTableConversion({ ...input(), value }, h.deps);
    expect(result.ok).toBe(true);
    expect(h.copy).not.toHaveBeenCalled();
  });
});
