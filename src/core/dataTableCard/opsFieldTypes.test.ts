import { describe, expect, it } from "vitest";
import type { BitableField, BitableFieldOption } from "../bitable/types.js";
import {
  DATA_TABLE_MAX_SELECT_OPTIONS,
  addSelectOption,
  changeFieldType,
  deleteSelectOption,
  renameSelectOption,
  typeChangeImpact,
} from "./ops.js";
import {
  createDataTableRecord,
  emptyDataTableValue,
  type DataTableCardValue,
} from "./value.js";

function tableWithField(
  type: string,
  values: unknown[] = [],
  options?: BitableFieldOption[],
): { value: DataTableCardValue; field: BitableField } {
  const base = emptyDataTableValue();
  const field: BitableField = { id: "fld_target", name: "目标", type };
  if (type === "select") {
    field.options = options ?? [{ id: "opt_a", name: "A" }, { id: "opt_b", name: "B" }];
  }
  const records = values.map((raw) => {
    const record = createDataTableRecord();
    return raw === undefined ? record : { ...record, values: { [field.id]: raw } };
  });
  return {
    value: { ...base, fields: [...base.fields, field], records },
    field,
  };
}

function optionNames(value: DataTableCardValue): string[] {
  return (value.fields.find((field) => field.id === "fld_target")?.options ?? []).map((option) => option.name);
}

describe("dataTableCard：改字段类型", () => {
  it("text → number：只转可解析的十进制文本，其余清空（不猜千分位/单位/十六进制）", () => {
    const { value } = tableWithField("text", ["42", " 3.5 ", "abc", "1,234", "", "1e3", "-2"]);
    const next = changeFieldType(value, "fld_target", "number");

    expect(next).not.toBe(value);
    expect(next.fields[1].type).toBe("number");
    expect(next.fields[0]).toBe(value.fields[0]);
    expect(next.views).toBe(value.views);
    expect(next.records.map((record) => record.values.fld_target)).toEqual([
      42, 3.5, undefined, undefined, undefined, 1000, -2,
    ]);
    expect(value.fields[1].type).toBe("text");
    expect(value.records[0].values.fld_target).toBe("42");
  });

  it("text → select：trim + 去重 + 按首次出现顺序建选项，值写成 option id", () => {
    const { value } = tableWithField("text", ["待办", "进行中", " 待办 ", "", "已完成"]);
    const next = changeFieldType(value, "fld_target", "select");
    const options = next.fields[1].options ?? [];

    expect(options.map((option) => option.name)).toEqual(["待办", "进行中", "已完成"]);
    expect(new Set(options.map((option) => option.id)).size).toBe(3);
    expect(options.every((option) => option.id.startsWith("opt"))).toBe(true);
    expect(options.every((option) => Boolean(option.color))).toBe(true);
    expect(next.records[0].values.fld_target).toBe(options[0].id);
    expect(next.records[1].values.fld_target).toBe(options[1].id);
    expect(next.records[2].values.fld_target).toBe(options[0].id);
    expect(next.records[3].values.fld_target).toBeUndefined();
    expect(next.records[4].values.fld_target).toBe(options[2].id);
  });

  it("text → select：选项上限 50，超出部分截断（对应单元格清空）", () => {
    const values = Array.from({ length: 55 }, (_, index) => "值" + index);
    const { value } = tableWithField("text", values);
    const next = changeFieldType(value, "fld_target", "select");
    const options = next.fields[1].options ?? [];

    expect(options).toHaveLength(DATA_TABLE_MAX_SELECT_OPTIONS);
    expect(options.map((option) => option.name)).toEqual(values.slice(0, 50));
    expect(next.records.slice(0, 50).every((record) => typeof record.values.fld_target === "string")).toBe(true);
    expect(next.records.slice(50).every((record) => !("fld_target" in record.values))).toBe(true);

    expect(typeChangeImpact(value, "fld_target", "select")).toEqual({
      changed: true,
      clearedCells: 5,
      affectedRecords: 5,
      totalRecords: 55,
      createdOptions: 50,
      truncatedValues: 5,
    });
  });

  it("text → date：只保留恰好 YYYY-MM-DD 的值，其余清空", () => {
    const { value } = tableWithField("text", ["2026-12-09", " 2026-01-02 ", "2026-2-9", "2026-12-09T10:00", "abc"]);
    const next = changeFieldType(value, "fld_target", "date");

    expect(next.fields[1].type).toBe("date");
    expect(next.records.map((record) => record.values.fld_target)).toEqual([
      "2026-12-09", "2026-01-02", undefined, undefined, undefined,
    ]);
  });

  it("→ attachment 清空所有单元格；→ text 按来源类型转字符串（select 选项名 / 附件文件名列表）", () => {
    const text = tableWithField("text", ["a", ""]);
    const cleared = changeFieldType(text.value, "fld_target", "attachment");
    expect(cleared.fields[1].type).toBe("attachment");
    expect(cleared.records[0].values.fld_target).toBeUndefined();
    expect(cleared.records[1].values.fld_target).toBeUndefined();

    const select = tableWithField("select", ["opt_a", "B", "unknown"]);
    const fromSelect = changeFieldType(select.value, "fld_target", "text");
    expect(fromSelect.records.map((record) => record.values.fld_target)).toEqual(["A", "B", "unknown"]);

    const attachment = tableWithField("attachment", [
      [
        { filename: "disk-a.png", url: "/a.png", name: "猫.png", size: 1 },
        { filename: "disk-b.pdf", url: "/b.pdf", name: "狗.pdf", size: 2 },
      ],
      [],
    ]);
    const fromAttachment = changeFieldType(attachment.value, "fld_target", "text");
    expect(fromAttachment.records[0].values.fld_target).toBe("猫.png, 狗.pdf");
    expect(fromAttachment.records[1].values.fld_target).toBeUndefined();

    const number = tableWithField("number", [42, 0]);
    const fromNumber = changeFieldType(number.value, "fld_target", "text");
    expect(fromNumber.records.map((record) => record.values.fld_target)).toEqual(["42", "0"]);
  });

  it("主字段只允许 text；同类型 / 非法类型 / 不存在的字段 / 未知目标类型都是 no-op（原引用）", () => {
    const primary = emptyDataTableValue();
    const primaryId = primary.fields[0].id;
    expect(changeFieldType(primary, primaryId, "number")).toBe(primary);
    expect(changeFieldType(primary, primaryId, "select")).toBe(primary);
    expect(changeFieldType(primary, primaryId, "text")).toBe(primary);

    const { value } = tableWithField("text", ["x"]);
    expect(changeFieldType(value, "fld_missing", "number")).toBe(value);
    expect(changeFieldType(value, "fld_target", "text")).toBe(value);
    expect(changeFieldType(value, "fld_target", "multiSelect")).toBe(value);

    const source = tableWithField("attachment", []).value;
    expect(changeFieldType(source, "fld_target", "attachment")).toBe(source);
  });

  it("改类型不可变：只换目标字段与需要改写的记录；视图配置 / 其它字段保持原引用", () => {
    const { value } = tableWithField("text", ["1", undefined, "2"]);
    const next = changeFieldType(value, "fld_target", "number");
    expect(next).not.toBe(value);
    expect(next.fields).not.toBe(value.fields);
    expect(next.fields[0]).toBe(value.fields[0]);
    expect(next.views).toBe(value.views);
    expect(next.records).not.toBe(value.records);
    expect(next.records[1]).toBe(value.records[1]);
    const empty = tableWithField("text", []).value;
    expect(changeFieldType(empty, "fld_target", "select").records).toBe(empty.records);
  });
});

describe("dataTableCard：单选选项增删改", () => {
  it("添加：trim、拒绝空/重复、追加在末尾（带 id 与颜色）", () => {
    const { value } = tableWithField("select", []);
    const added = addSelectOption(value, "fld_target", "  新选项 ");
    const options = added.fields[1].options ?? [];

    expect(options.map((option) => option.name)).toEqual(["A", "B", "新选项"]);
    const option = options[2];
    expect(option.id.startsWith("opt")).toBe(true);
    expect(Boolean(option.color)).toBe(true);
    expect(addSelectOption(added, "fld_target", "新选项")).toBe(added);
    expect(addSelectOption(added, "fld_target", "   ")).toBe(added);
    expect(addSelectOption(added, "fld_target", "A")).toBe(added);
    expect(addSelectOption(added, "missing", "x")).toBe(added);
    expect(addSelectOption(added, value.fields[0].id, "x")).toBe(added);
  });

  it("添加：50 个选项触顶后 no-op（原引用）", () => {
    const options = Array.from({ length: DATA_TABLE_MAX_SELECT_OPTIONS }, (_, index) => ({
      id: "opt_" + index,
      name: "选项 " + index,
    }));
    const { value } = tableWithField("select", [], options);
    expect(addSelectOption(value, "fld_target", "溢出")).toBe(value);
  });

  it("改名前 trim；空名 / 与其它选项重复 / 未变化 / 不存在都是 no-op", () => {
    const { value } = tableWithField("select", []);
    const renamed = renameSelectOption(value, "fld_target", "opt_a", "  待办  ");
    expect(optionNames(renamed)).toEqual(["待办", "B"]);
    expect(renamed.records).toBe(value.records);

    expect(renameSelectOption(renamed, "fld_target", "opt_a", "B")).toBe(renamed);
    expect(renameSelectOption(renamed, "fld_target", "opt_a", "   ")).toBe(renamed);
    expect(renameSelectOption(renamed, "fld_target", "opt_a", "待办")).toBe(renamed);
    expect(renameSelectOption(renamed, "fld_target", "opt_missing", "x")).toBe(renamed);
    expect(renameSelectOption(renamed, "missing", "opt_a", "x")).toBe(renamed);
    expect(renameSelectOption(renamed, value.fields[0].id, "opt_a", "x")).toBe(renamed);
  });

  it("删除：移除选项并清掉等于该 option id / 旧选项名的单元格；未命中的记录保持原引用", () => {
    const { value } = tableWithField("select", ["opt_a", "B", "opt_missing"]);
    const deleted = deleteSelectOption(value, "fld_target", "opt_b");

    expect(optionNames(deleted)).toEqual(["A"]);
    expect(deleted.records[0].values.fld_target).toBe("opt_a");
    expect(deleted.records[0]).toBe(value.records[0]);
    expect(deleted.records[1].values.fld_target).toBeUndefined();
    expect(deleted.records[1]).not.toBe(value.records[1]);
    expect(deleted.records[2]).toBe(value.records[2]);
    expect(deleteSelectOption(deleted, "fld_target", "opt_b")).toBe(deleted);
    expect(deleteSelectOption(deleted, "missing", "opt_a")).toBe(deleted);
    expect(deleteSelectOption(deleted, value.fields[0].id, "opt_a")).toBe(deleted);
  });

  it("改类型不能绕过行/字段上限：→select 自动建选项会让卡值增长但仍允许", () => {
    const base = emptyDataTableValue();
    const field: BitableField = { id: "fld_target", name: "目标", type: "text" };
    const values = Array.from({ length: 50 }, (_, index) => index + "x".repeat(1150));
    const records = values.map((raw) => {
      const record = createDataTableRecord();
      record.values[field.id] = raw;
      return record;
    });
    const value: DataTableCardValue = { ...base, fields: [...base.fields, field], records };

    const changed = changeFieldType(value, "fld_target", "select");
    expect(changed).not.toBe(value);
    const target = changed.fields.find((item) => item.id === "fld_target");
    expect(target?.options?.length ?? 0).toBeGreaterThan(0);
  });
});
