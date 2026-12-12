// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { BitableField } from "../../../core/bitable/types.js";
import { createDataTableRecord, emptyDataTableValue, type DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { applySelectOptionDrafts } from "./model.js";

function selectTable(): DataTableCardValue {
  const base = emptyDataTableValue();
  const field: BitableField = {
    id: "fld_status",
    name: "状态",
    type: "select",
    options: [
      { id: "opt_a", name: "A", color: "#aaa" },
      { id: "opt_b", name: "B", color: "#bbb" },
    ],
  };
  const first = createDataTableRecord();
  first.values.fld_status = "opt_a";
  const second = createDataTableRecord();
  second.values.fld_status = "opt_b";
  return { ...base, fields: [...base.fields, field], records: [first, second] };
}

const optionsOf = (value: DataTableCardValue) =>
  (value.fields.find((field) => field.id === "fld_status")?.options ?? []).map((option) => ({ id: option.id, name: option.name }));

describe("dataTableCard model：选项草稿保存", () => {
  it("互相占名的环（A↔B）通过临时名一次落成，不因中间态重名被拒", () => {
    const value = selectTable();
    const next = applySelectOptionDrafts(value, "fld_status", [
      { id: "opt_a", name: "B" },
      { id: "opt_b", name: "A" },
    ]);

    expect(next).not.toBe(value);
    expect(optionsOf(next)).toEqual([
      { id: "opt_a", name: "B" },
      { id: "opt_b", name: "A" },
    ]);
    expect(next.records[0].values.fld_status).toBe("opt_a");
    expect(next.records[1].values.fld_status).toBe("opt_b");
    expect(value.fields[1].options?.map((option) => option.name)).toEqual(["A", "B"]);
  });

  it("删除 + 新增：删选项清掉引用单元格，新选项追加在末尾", () => {
    const value = selectTable();
    const next = applySelectOptionDrafts(value, "fld_status", [
      { id: "opt_a", name: "A" },
      { id: null, name: "C" },
    ]);

    expect(optionsOf(next)).toEqual([
      { id: "opt_a", name: "A" },
      { id: next.fields[1].options![1].id, name: "C" },
    ]);
    expect(next.records[0].values.fld_status).toBe("opt_a");
    expect(next.records[1].values.fld_status).toBeUndefined();
  });

  it("改名撞上其它选项 / 空名 / 非 select 字段：整批 no-op（原引用）", () => {
    const value = selectTable();
    expect(applySelectOptionDrafts(value, "fld_status", [
      { id: "opt_a", name: "B" },
      { id: "opt_b", name: "B" },
    ])).toBe(value);
    expect(applySelectOptionDrafts(value, "fld_status", [
      { id: "opt_a", name: "A" },
      { id: null, name: "  " },
    ])).toBe(value);
    expect(applySelectOptionDrafts(value, value.fields[0].id, [{ id: null, name: "C" }])).toBe(value);
  });
});
