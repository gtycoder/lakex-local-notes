import { describe, expect, it } from "vitest";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import {
  collectDataTableAttachmentPlan,
  dataTableAttachmentKey,
  dataTableBitableTitle,
  dataTableConversionInfo,
  dataTableConvertedBody,
  dataTableTableName,
  dataTableValueToBitable,
} from "./convertToBitable.js";
import { parseBitableBody } from "../../../core/bitableDoc.js";

const HOST = "note-host";
const OTHER = "note-other";
const FILE_A = "1700000000000_abcdef12.png";
const FILE_B = "1700000000001_1234abcd.pdf";
const urlOf = (noteId: string, filename: string) => "http://127.0.0.1:19877/" + noteId + "/" + filename;

function attachment(filename: string, name: string, source = HOST, size = 123): Record<string, unknown> {
  return { filename, url: urlOf(source, filename), name, size, mime: "image/png" };
}

function fixture(): DataTableCardValue {
  return {
    version: 1,
    tableId: "tbl-demo",
    name: "项目数据",
    fields: [
      { id: "f-name", name: "任务", type: "text" },
      { id: "f-num", name: "工时", type: "number" },
      { id: "f-status", name: "状态", type: "select", options: [{ id: "o1", name: "进行中", color: "#e2f0fd" }] },
      { id: "f-file", name: "附件", type: "attachment" },
    ],
    records: [
      {
        id: "r1",
        values: { "f-name": "写方案", "f-num": 3, "f-status": "o1", "f-file": [attachment(FILE_A, "方案.png")] },
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
      {
        id: "r2",
        values: { "f-name": "复盘", "f-file": [attachment(FILE_A, "方案.png"), attachment(FILE_B, "复盘.pdf")] },
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
      {
        id: "r3",
        values: { "f-name": "空行" },
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
    ],
    views: [
      { id: "v-grid", name: "表格", type: "grid", rowHeight: "low", hiddenFieldIds: ["f-num"] },
      { id: "v-kanban", name: "看板", type: "kanban", kanbanGroupFieldId: "f-status", kanbanFieldIds: ["f-name"] },
    ],
    activeViewId: "v-kanban",
  };
}

describe("dataTableValueToBitable（纯映射）", () => {
  it("字段 / 记录 / 视图原样映射，表名用卡名，activeViewId 保留", () => {
    const value = fixture();
    const table = dataTableValueToBitable(value);
    expect(table.id).toBe("tbl-demo");
    expect(table.name).toBe("项目数据");
    expect(table.fields).toEqual(value.fields);
    expect(table.views).toEqual(value.views);
    expect(table.activeViewId).toBe("v-kanban");
    expect(table.records).toHaveLength(3);
    expect(table.records[0].values["f-name"]).toBe("写方案");
    expect(table.records[0].createdAt).toBe(value.records[0].createdAt);
  });

  it("附件改成 BitableAttachment（file/name/size），复制结果按源文档+磁盘名改写", () => {
    const value = fixture();
    const targetFile = "1790000000000_deadbeef.png";
    const files = new Map([[dataTableAttachmentKey(HOST, FILE_A), { file: targetFile, size: 456 }]]);
    const table = dataTableValueToBitable(value, { attachmentFiles: files });
    expect(table.records[0].values["f-file"]).toEqual([{ file: targetFile, name: "方案.png", size: 456 }]);
    // 未提供复制结果的文件仍保留源磁盘名（同时证明不会误用别的键）。
    expect(table.records[1].values["f-file"]).toEqual([
      { file: targetFile, name: "方案.png", size: 456 },
      { file: FILE_B, name: "复盘.pdf", size: 123 },
    ]);
  });

  it("无附件字段的卡不会凭空多出字段；空单元格不产出附件", () => {
    const value = fixture();
    const table = dataTableValueToBitable(value);
    expect(Object.keys(table.records[2].values)).toEqual(["f-name"]);
  });

  it("不修改入参（字段/记录/视图/附件引用都保持原样）", () => {
    const value = fixture();
    const before = JSON.stringify(value);
    dataTableValueToBitable(value, { attachmentFiles: new Map([[dataTableAttachmentKey(HOST, FILE_A), { file: "x.png" }]]) });
    expect(JSON.stringify(value)).toBe(before);
  });

  it("表名缺省回落「数据表」，可显式覆盖", () => {
    expect(dataTableValueToBitable({ ...fixture(), name: "  " }).name).toBe("数据表");
    expect(dataTableTableName("  ", "覆盖名")).toBe("覆盖名");
  });

  it("不可迁移附件不会被静默丢弃：映射层直接抛错（执行层会先用 plan 拒绝）", () => {
    const value = fixture();
    value.records[0].values["f-file"] = [{ filename: "远端.png", url: "https://example.com/a.png", name: "远端.png", size: 1 }];
    expect(() => dataTableValueToBitable(value)).toThrow(/不是本地资产/);
  });
});

describe("附件计划（可迁移 / 不可迁移）", () => {
  it("同一源文件只收集一次；跨文档附件单独成项并保留源文档", () => {
    const value = fixture();
    value.records[1].values["f-file"] = [
      attachment(FILE_A, "方案.png"),
      attachment(FILE_B, "复盘.pdf", OTHER),
      attachment(FILE_B, "复盘.pdf", OTHER),
    ];
    const plan = collectDataTableAttachmentPlan(value);
    expect(plan.items.map((item) => [item.sourceNoteId, item.filename, item.name])).toEqual([
      [HOST, FILE_A, "方案.png"],
      [OTHER, FILE_B, "复盘.pdf"],
    ]);
    expect(plan.unsupported).toEqual([]);
  });

  it("外链 / data: 引用进 unsupported（绝不静默丢）", () => {
    const value = fixture();
    value.records[0].values["f-file"] = [
      { filename: "远端.png", url: "https://example.com/a.png", name: "远端.png", size: 1 },
      { filename: "内联.png", url: "data:image/png;base64,AAAA", name: "内联.png", size: 1 },
      attachment(FILE_A, "方案.png"),
    ];
    value.records[1].values["f-file"] = [];
    const plan = collectDataTableAttachmentPlan(value);
    expect(plan.items).toHaveLength(1);
    expect(plan.unsupported).toHaveLength(2);
    expect(plan.unsupported.map((item) => item.name)).toEqual(["远端.png", "内联.png"]);
    expect(plan.unsupported[0].reason).toContain("不是本地资产");
  });

  it("展示信息：行/字段/视图数与可复制附件数", () => {
    const info = dataTableConversionInfo(fixture(), "宿主文档");
    expect(info).toMatchObject({ rows: 3, fields: 4, views: 2, attachmentCount: 2, unsupportedCount: 0 });
    expect(info.title).toBe("项目数据");
  });
});

describe("标题 / 正文", () => {
  it("有辨识度的卡名直接做标题；默认卡名回落「数据表 - 宿主标题」", () => {
    expect(dataTableBitableTitle({ name: "客户名单" }, "宿主")).toBe("客户名单");
    expect(dataTableBitableTitle({ name: "数据表" }, "宿主")).toBe("数据表 - 宿主");
    expect(dataTableBitableTitle({ name: "" }, "")).toBe("数据表");
    expect(dataTableBitableTitle({ name: "x".repeat(260) })).toHaveLength(200);
  });

  it("生成的正文可被多维表解析，附件仍是 file/name/size 形状", () => {
    const value = fixture();
    const files = new Map([
      [dataTableAttachmentKey(HOST, FILE_A), { file: "copy-a.png", size: 10 }],
      [dataTableAttachmentKey(HOST, FILE_B), { file: "copy-b.pdf", size: 20 }],
    ]);
    const body = dataTableConvertedBody(value, files);
    const doc = parseBitableBody(body);
    expect(doc).not.toBeNull();
    expect(doc!.tables).toHaveLength(1);
    expect(doc!.tables[0].name).toBe("项目数据");
    expect(doc!.tables[0].records[1].values["f-file"]).toEqual([
      { file: "copy-a.png", name: "方案.png", size: 10 },
      { file: "copy-b.pdf", name: "复盘.pdf", size: 20 },
    ]);
    expect(doc!.tables[0].views.map((view) => view.type)).toEqual(["grid", "kanban"]);
  });
});
