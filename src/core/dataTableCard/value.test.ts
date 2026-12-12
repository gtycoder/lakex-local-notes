import { describe, expect, it } from "vitest";
import type { BitableField, BitableView } from "../bitable/types.js";
import {
  DATA_TABLE_CAPS,
  DATA_TABLE_CARD_VERSION,
  DATA_TABLE_DEFAULT_NAME,
  DATA_TABLE_DEFAULT_VIEW_NAME,
  DATA_TABLE_MAX_FIELDS,
  DATA_TABLE_MAX_RECORDS,
  DATA_TABLE_PRIMARY_FIELD_NAME,
  checkDataTableCaps,
  countDataTableNonEmptyCells,
  createDataTableRecord,
  createDataTableTextField,
  dataTableValueBytes,
  decodeDataTableValue,
  emptyDataTableValue,
  encodeDataTableValue,
  isNonEmptyDataTableCell,
  type DataTableCardValue,
} from "./value.js";
import { addAttachment, addRecord, addTextField, addView, updateCell } from "./ops.js";

const TS = "2026-12-09T00:00:00.000Z";

function expectEmptyTable(value: DataTableCardValue): void {
  expect(value.version).toBe(DATA_TABLE_CARD_VERSION);
  expect(value.name).toBe(DATA_TABLE_DEFAULT_NAME);
  expect(value.tableId).toBeTruthy();
  expect(value.fields).toHaveLength(1);
  expect(value.fields[0].type).toBe("text");
  expect(value.fields[0].name).toBe(DATA_TABLE_PRIMARY_FIELD_NAME);
  expect(value.records).toEqual([]);
  expect(value.views).toHaveLength(1);
  expect(value.views[0].type).toBe("grid");
  expect(value.views[0].name).toBe(DATA_TABLE_DEFAULT_VIEW_NAME);
  expect(value.activeViewId).toBe(value.views[0].id);
}

describe("dataTableCard value", () => {
  it("starts as a valid one-column empty table", () => {
    expectEmptyTable(emptyDataTableValue());
    // 261209 用户裁决：卡值字节 / 非空单元格上限放宽，只限行数与字段数。
    expect(DATA_TABLE_CAPS).toEqual({ fields: 10, records: 200 });
    expect(DATA_TABLE_MAX_FIELDS).toBe(10);
    expect(DATA_TABLE_MAX_RECORDS).toBe(200);
  });

  it("roundtrips through encode/decode and ignores unknown top-level keys", () => {
    let value = emptyDataTableValue();
    value = addTextField(value, "备注");
    value = addRecord(value);
    const recordId = value.records[0].id;
    value = updateCell(value, recordId, value.fields[0].id, "你好");
    value = updateCell(value, recordId, value.fields[1].id, 42);
    value = addView(value, "gallery", "画册墙");

    const attachmentField: BitableField = { id: "fld_attach", name: "附件", type: "attachment" };
    value = { ...value, fields: [...value.fields, attachmentField] };
    value = addAttachment(value, recordId, attachmentField.id, {
      filename: "a.png",
      url: "/assets/a.png",
      name: "a.png",
      size: 12,
      mime: "image/png",
    });

    const encoded = encodeDataTableValue(value);
    expect(decodeDataTableValue(encoded)).toEqual(value);
    expect(decodeDataTableValue(JSON.parse(encoded) as unknown)).toEqual(value);
    expect(dataTableValueBytes(value)).toBe(new TextEncoder().encode(encoded).length);

    const withExtra = { ...value, extra: "should not persist" } as DataTableCardValue;
    expect(Object.keys(JSON.parse(encodeDataTableValue(withExtra)) as object)).toEqual([
      "version",
      "tableId",
      "name",
      "fields",
      "records",
      "views",
      "activeViewId",
    ]);
  });

  it("falls back to an empty table for bad JSON / wrong shapes", () => {
    for (const raw of [null, undefined, 42, true, [], {}, "not json", "", "null", { fields: "nope" }]) {
      expectEmptyTable(decodeDataTableValue(raw));
    }
  });

  it("keeps usable parts and repairs the primary field", () => {
    const view: BitableView = { id: "vew_keep", name: "表格", type: "grid" };
    const value = decodeDataTableValue({
      version: 99,
      fields: [
        { id: "fld_bad" },
        { id: "fld_keep", name: "数量", type: "number" },
      ],
      records: [
        { id: "rec_keep", values: { fld_keep: 7 }, createdAt: TS, updatedAt: TS },
        { values: { fld_keep: 1 } },
      ],
      views: [view, { id: "vew_bad" }],
      activeViewId: "vew_missing",
    });

    expect(value.version).toBe(DATA_TABLE_CARD_VERSION);
    expect(value.fields).toHaveLength(2);
    expect(value.fields[0].type).toBe("text");
    expect(value.fields[1]).toEqual({ id: "fld_keep", name: "数量", type: "number" });
    expect(value.records).toHaveLength(1);
    expect(value.records[0].id).toBe("rec_keep");
    expect(value.records[0].values.fld_keep).toBe(7);
    expect(value.views).toEqual([view]);
    expect(value.activeViewId).toBe("vew_keep");
  });

  it("moves an existing text field to the front and only synthesizes one when needed", () => {
    const reordered = decodeDataTableValue({
      fields: [
        { id: "fld_n", name: "数量", type: "number" },
        { id: "fld_t", name: "标题", type: "text" },
      ],
    });
    expect(reordered.fields.map((field) => field.id)).toEqual(["fld_t", "fld_n"]);

    const repaired = decodeDataTableValue({ fields: [{ id: "fld_n", name: "数量", type: "number" }] });
    expect(repaired.fields).toHaveLength(2);
    expect(repaired.fields[0].type).toBe("text");
    expect(repaired.fields[1].id).toBe("fld_n");
  });

  it("解码时把超限字段 / 行数截到上限（无历史数据，不做旧解码兼容）", () => {
    const fields = Array.from({ length: DATA_TABLE_MAX_FIELDS + 1 }, (_, index) => ({
      id: `fld_${index}`,
      name: `字段 ${index}`,
      type: "text",
    }));
    const records = Array.from({ length: DATA_TABLE_MAX_RECORDS + 1 }, (_, index) => ({
      id: `rec_${index}`,
      values: {},
      createdAt: TS,
      updatedAt: TS,
    }));
    const value = decodeDataTableValue({ fields, records, views: [] });
    expect(value.fields).toHaveLength(DATA_TABLE_MAX_FIELDS);
    expect(value.records).toHaveLength(DATA_TABLE_MAX_RECORDS);
  });

  it("只报字段 / 行数上限；字节与非空单元格不再拦", () => {
    let atFields = emptyDataTableValue();
    for (let index = 1; index < DATA_TABLE_MAX_FIELDS; index += 1) atFields = addTextField(atFields);
    expect(atFields.fields).toHaveLength(DATA_TABLE_MAX_FIELDS);
    expect(checkDataTableCaps(atFields)).toEqual({ ok: true });
    const overFields = { ...atFields, fields: [...atFields.fields, createDataTableTextField("溢出")] };
    expect(checkDataTableCaps(overFields)).toEqual({
      ok: false,
      reason: "fields",
      limit: DATA_TABLE_MAX_FIELDS,
      actual: DATA_TABLE_MAX_FIELDS + 1,
    });

    let atRecords = emptyDataTableValue();
    for (let index = 0; index < DATA_TABLE_MAX_RECORDS; index += 1) atRecords = addRecord(atRecords);
    expect(atRecords.records).toHaveLength(DATA_TABLE_MAX_RECORDS);
    expect(checkDataTableCaps(atRecords)).toEqual({ ok: true });
    const overRecords = { ...atRecords, records: [...atRecords.records, createDataTableRecord()] };
    expect(checkDataTableCaps(overRecords)).toEqual({
      ok: false,
      reason: "records",
      limit: DATA_TABLE_MAX_RECORDS,
      actual: DATA_TABLE_MAX_RECORDS + 1,
    });

    // 非空单元格 / 卡值字节都不再拦：1000 格（100 行 × 10 列）、远超 64 KiB 仍 ok。
    const shortFields = Array.from({ length: DATA_TABLE_MAX_FIELDS }, (_, index) => ({
      id: "f" + index,
      name: "F" + index,
      type: "text",
    }));
    const cellRecords = Array.from({ length: 100 }, () => ({
      ...createDataTableRecord(),
      values: Object.fromEntries(shortFields.map((field) => [field.id, 1])),
    }));
    const cellBase = emptyDataTableValue();
    const atCells: DataTableCardValue = { ...cellBase, fields: shortFields, records: cellRecords };
    expect(countDataTableNonEmptyCells(atCells)).toBe(1000);
    expect(checkDataTableCaps(atCells)).toEqual({ ok: true });
    const overCells: DataTableCardValue = {
      ...atCells,
      records: [...atCells.records, { ...createDataTableRecord(), values: { [shortFields[0].id]: 2 } }],
    };
    expect(checkDataTableCaps(overCells)).toEqual({ ok: true });

    const base = addRecord(emptyDataTableValue());
    const recordId = base.records[0].id;
    const fieldId = base.fields[0].id;
    const emptyCell = updateCell(base, recordId, fieldId, "");
    const huge = updateCell(emptyCell, recordId, fieldId, "a".repeat(200 * 1024));
    expect(dataTableValueBytes(huge)).toBeGreaterThan(64 * 1024);
    expect(checkDataTableCaps(huge)).toEqual({ ok: true });
  });

  it("counts non-empty cells only (empty string / whitespace / empty attachment array are empty)", () => {
    expect(isNonEmptyDataTableCell(undefined)).toBe(false);
    expect(isNonEmptyDataTableCell(null)).toBe(false);
    expect(isNonEmptyDataTableCell("")).toBe(false);
    expect(isNonEmptyDataTableCell("   ")).toBe(false);
    expect(isNonEmptyDataTableCell([])).toBe(false);
    expect(isNonEmptyDataTableCell({})).toBe(false);
    expect(isNonEmptyDataTableCell("x")).toBe(true);
    expect(isNonEmptyDataTableCell(0)).toBe(true);
    expect(isNonEmptyDataTableCell(false)).toBe(true);
    expect(isNonEmptyDataTableCell([{ filename: "a.png", url: "/a.png", name: "a.png", size: 1 }])).toBe(true);

    let value = addRecord(emptyDataTableValue());
    const recordId = value.records[0].id;
    const fieldId = value.fields[0].id;
    value = updateCell(value, recordId, fieldId, "  ");
    expect(countDataTableNonEmptyCells(value)).toBe(0);
    value = updateCell(value, recordId, fieldId, "有内容");
    expect(countDataTableNonEmptyCells(value)).toBe(1);
  });
});
