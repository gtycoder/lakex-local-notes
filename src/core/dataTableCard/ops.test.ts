import { describe, expect, it } from "vitest";
import type { BitableField, BitableRecord, BitableView } from "../bitable/types.js";
import {
  addAttachment,
  addRecord,
  addTextField,
  addView,
  deleteField,
  deleteRecord,
  deleteView,
  galleryCoverOf,
  kanbanGroupFieldOf,
  removeAttachment,
  renameField,
  renameView,
  setActiveView,
  updateCell,
} from "./ops.js";
import { DATA_TABLE_MAX_FIELDS, DATA_TABLE_MAX_RECORDS, emptyDataTableValue, type DataTableCardValue } from "./value.js";

const TS = "2026-12-09T00:00:00.000Z";

const IMAGE_FIELD: BitableField = { id: "fld_image", name: "封面", type: "image" };
const ATTACHMENT_FIELD: BitableField = { id: "fld_file", name: "附件", type: "attachment" };

function baseTable(): DataTableCardValue {
  let value = emptyDataTableValue();
  value = addTextField(value, "备注");
  value = addRecord(value);
  return value;
}

function attachmentTable(): DataTableCardValue {
  const value = baseTable();
  return { ...value, fields: [...value.fields, IMAGE_FIELD, ATTACHMENT_FIELD] };
}

describe("dataTableCard ops", () => {
  it("keeps row updates immutable and returns the original reference on no-ops", () => {
    const value = baseTable();
    const recordId = value.records[0].id;
    const fieldId = value.fields[1].id;

    const added = addRecord(value);
    expect(added).not.toBe(value);
    expect(added.records).toHaveLength(2);
    expect(value.records).toHaveLength(1);
    expect(added.fields).toBe(value.fields);
    expect(added.views).toBe(value.views);

    const updated = updateCell(value, recordId, fieldId, "hello");
    expect(updated).not.toBe(value);
    expect(updated.fields).toBe(value.fields);
    expect(updated.views).toBe(value.views);
    expect(updated.records).not.toBe(value.records);
    expect(updated.records[0]).not.toBe(value.records[0]);
    expect(updated.records[0].values[fieldId]).toBe("hello");
    expect(value.records[0].values[fieldId]).toBeUndefined();
    expect(updateCell(updated, recordId, fieldId, "hello")).toBe(updated);
    expect(updateCell(updated, recordId, "fld_missing", "x")).toBe(updated);
    expect(updateCell(updated, "rec_missing", fieldId, "x")).toBe(updated);

    const cleared = updateCell(updated, recordId, fieldId, undefined);
    expect(cleared).not.toBe(updated);
    expect(cleared.records[0].values[fieldId]).toBeUndefined();
    expect(updateCell(cleared, recordId, fieldId, undefined)).toBe(cleared);

    const arrayValue = [{ filename: "a.png", url: "/a.png", name: "a.png", size: 1 }];
    const withArray = updateCell(value, recordId, fieldId, arrayValue);
    expect(updateCell(withArray, recordId, fieldId, [{ ...arrayValue[0] }])).toBe(withArray);

    expect(deleteRecord(value, "rec_missing")).toBe(value);
    expect(deleteRecord(value, recordId).records).toHaveLength(0);
  });

  it("protects the primary field and cleans records / views when deleting a column", () => {
    const value = baseTable();
    const primaryId = value.fields[0].id;
    const extraId = value.fields[1].id;
    const recordId = value.records[0].id;

    expect(deleteField(value, primaryId)).toBe(value);
    expect(deleteField(value, "fld_missing")).toBe(value);

    const withCell = updateCell(value, recordId, extraId, "x");
    const view: BitableView = {
      ...value.views[0],
      fieldOrder: [primaryId, extraId],
      hiddenFieldIds: [extraId],
      kanbanGroupFieldId: extraId,
      columnStats: { [extraId]: "count" },
      sorts: [{ fieldId: extraId, desc: true }],
      filters: [
        { id: "flt_1", fieldId: extraId, operator: "contains", value: "x" },
        {
          id: "grp_1",
          operator: "and",
          filters: [
            { id: "flt_2", fieldId: extraId, operator: "isNotEmpty" },
            { id: "flt_3", fieldId: primaryId, operator: "isNotEmpty" },
          ],
        },
      ],
      fillRules: [
        { id: "fill_1", mode: "cell", color: "#ffffff", condition: { fieldId: extraId, operator: "isNotEmpty" } },
        { id: "fill_2", mode: "column", color: "#eeeeee", fieldId: extraId },
      ],
    };
    const withView: DataTableCardValue = { ...withCell, views: [view] };
    const next = deleteField(withView, extraId);

    expect(next.fields.map((field) => field.id)).toEqual([primaryId]);
    expect(next.records[0].values[extraId]).toBeUndefined();
    expect(next.views[0].fieldOrder).toEqual([primaryId]);
    expect(next.views[0].hiddenFieldIds).toEqual([]);
    expect(next.views[0].kanbanGroupFieldId).toBeUndefined();
    expect(next.views[0].columnStats).toBeUndefined();
    expect(next.views[0].sorts).toEqual([]);
    expect(next.views[0].fillRules).toBeUndefined();
    expect(next.views[0].filters).toHaveLength(1);
    expect(next.views[0].filters?.[0]).toMatchObject({
      id: "grp_1",
      filters: [{ id: "flt_3", fieldId: primaryId }],
    });
    expect(next.views[0].id).toBe(view.id);
  });

  it("stops adding records at the 200-row cap (returns the original reference)", () => {
    let value = emptyDataTableValue();
    for (let index = 0; index < DATA_TABLE_MAX_RECORDS; index += 1) value = addRecord(value);
    expect(value.records).toHaveLength(DATA_TABLE_MAX_RECORDS);
    expect(addRecord(value)).toBe(value);
    expect(deleteRecord(value, value.records[0].id).records).toHaveLength(DATA_TABLE_MAX_RECORDS - 1);
  });

  it("adds uniquely named text fields and respects the field cap", () => {
    const value = baseTable();
    const added = addTextField(value);
    expect(added.fields).toHaveLength(3);
    expect(added.fields[2].type).toBe("text");
    expect(added.fields[2].name).toBe("字段 3");
    expect(added.fields[0]).toBe(value.fields[0]);
    expect(addTextField(value, "   ").fields[2].name).toBe("字段 3");
    expect(addTextField(value, "  备注  ").fields[2].name).toBe("备注");

    let full = emptyDataTableValue();
    for (let index = 1; index < DATA_TABLE_MAX_FIELDS; index += 1) full = addTextField(full);
    expect(full.fields).toHaveLength(DATA_TABLE_MAX_FIELDS);
    expect(addTextField(full)).toBe(full);
    expect(addTextField(full, "溢出")).toBe(full);
  });

  it("renames fields and ignores blank / missing / unchanged input", () => {
    const value = baseTable();
    const fieldId = value.fields[1].id;
    expect(renameField(value, fieldId, " 备注2 ").fields[1].name).toBe("备注2");
    expect(value.fields[1].name).toBe("备注");
    expect(renameField(value, fieldId, "备注")).toBe(value);
    expect(renameField(value, fieldId, "   ")).toBe(value);
    expect(renameField(value, "fld_missing", "x")).toBe(value);
  });

  it("adds / deletes / renames views and keeps at least one", () => {
    const value = baseTable();
    const firstViewId = value.views[0].id;
    const withKanban = addView(value, "kanban");
    const kanban = withKanban.views[1];

    expect(withKanban.views).toHaveLength(2);
    expect(kanban.type).toBe("kanban");
    expect(kanban.name).toBe("看板");
    expect(withKanban.activeViewId).toBe(kanban.id);
    expect(addView(value, "gallery", " 画册墙 ").views[1].name).toBe("画册墙");

    expect(renameView(withKanban, kanban.id, " 进行中 ").views[1].name).toBe("进行中");
    expect(renameView(withKanban, kanban.id, "看板")).toBe(withKanban);
    expect(renameView(withKanban, kanban.id, "   ")).toBe(withKanban);
    expect(renameView(withKanban, "vew_missing", "x")).toBe(withKanban);

    expect(setActiveView(withKanban, firstViewId).activeViewId).toBe(firstViewId);
    expect(setActiveView(withKanban, "vew_missing")).toBe(withKanban);
    expect(setActiveView(withKanban, kanban.id)).toBe(withKanban);

    const back = deleteView(withKanban, kanban.id);
    expect(back.views).toHaveLength(1);
    expect(back.activeViewId).toBe(back.views[0].id);
    expect(deleteView(back, back.views[0].id)).toBe(back);
    expect(deleteView(withKanban, "vew_missing")).toBe(withKanban);
  });

  it("adds / replaces / removes attachments by filename", () => {
    const value = attachmentTable();
    const recordId = value.records[0].id;
    const ref = {
      filename: "a.png",
      url: "/assets/a.png",
      name: "a.png",
      size: 10,
      mime: "image/png",
    };

    expect(addAttachment(value, recordId, value.fields[0].id, ref)).toBe(value);
    expect(addAttachment(value, "rec_missing", IMAGE_FIELD.id, ref)).toBe(value);
    expect(addAttachment(value, recordId, "fld_missing", ref)).toBe(value);
    expect(addAttachment(value, recordId, IMAGE_FIELD.id, { ...ref, url: "" })).toBe(value);

    const added = addAttachment(value, recordId, IMAGE_FIELD.id, ref);
    expect(added).not.toBe(value);
    expect(added.records[0].values[IMAGE_FIELD.id]).toEqual([ref]);
    expect(value.records[0].values[IMAGE_FIELD.id]).toBeUndefined();
    expect(addAttachment(added, recordId, IMAGE_FIELD.id, { ...ref })).toBe(added);

    const replaced = addAttachment(added, recordId, IMAGE_FIELD.id, { ...ref, name: "新名字" });
    expect(replaced.records[0].values[IMAGE_FIELD.id]).toEqual([{ ...ref, name: "新名字" }]);

    const second = addAttachment(replaced, recordId, IMAGE_FIELD.id, {
      filename: "b.png",
      url: "/assets/b.png",
      name: "b.png",
      size: 20,
    });
    expect(second.records[0].values[IMAGE_FIELD.id] as unknown[]).toHaveLength(2);

    const removed = removeAttachment(second, recordId, IMAGE_FIELD.id, "a.png");
    expect(removed.records[0].values[IMAGE_FIELD.id]).toEqual([
      { filename: "b.png", url: "/assets/b.png", name: "b.png", size: 20 },
    ]);
    expect(removeAttachment(second, recordId, IMAGE_FIELD.id, "missing.png")).toBe(second);

    const emptied = removeAttachment(added, recordId, IMAGE_FIELD.id, "a.png");
    expect(emptied.records[0].values[IMAGE_FIELD.id]).toEqual([]);
    expect(removeAttachment(emptied, recordId, IMAGE_FIELD.id, "a.png")).toBe(emptied);
  });

  it("resolves gallery covers from configured or auto-detected attachment fields", () => {
    const fields: BitableField[] = [
      { id: "fld_title", name: "标题", type: "text" },
      { id: "fld_img", name: "图片", type: "image" },
      { id: "fld_att", name: "附件", type: "attachment" },
      { id: "fld_empty", name: "空附件", type: "attachment" },
    ];
    const record = (values: Record<string, unknown>): BitableRecord => ({
      id: "rec_cover",
      values,
      createdAt: TS,
      updatedAt: TS,
    });
    const full = record({
      fld_img: [{ filename: "a.png", url: "/assets/a.png", name: "a.png", size: 1 }],
      fld_att: [{ filename: "b.pdf", url: "/assets/b.pdf", name: "b.pdf", size: 2 }],
    });
    const galleryView = (coverFieldId?: string): BitableView => ({
      id: "vew_gallery",
      name: "画册",
      type: "gallery",
      galleryCoverFieldId: coverFieldId,
    });

    expect(galleryCoverOf(galleryView("fld_img"), full, fields)).toBe("/assets/a.png");
    expect(galleryCoverOf(galleryView("fld_att"), full, fields)).toBe("/assets/b.pdf");
    expect(galleryCoverOf(galleryView("fld_empty"), full, fields)).toBeNull();
    expect(galleryCoverOf(galleryView("fld_title"), full, fields)).toBeNull();
    expect(galleryCoverOf(galleryView("fld_missing"), full, fields)).toBeNull();
    expect(galleryCoverOf(galleryView(), full, fields)).toBe("/assets/a.png");
    expect(galleryCoverOf(galleryView(), record({ fld_img: [], fld_att: [{ url: "/assets/b.pdf" }] }), fields)).toBe(
      "/assets/b.pdf",
    );
    expect(galleryCoverOf(galleryView("fld_img"), record({ fld_img: [] }), fields)).toBeNull();
    expect(galleryCoverOf(galleryView("fld_img"), undefined, fields)).toBeNull();
    expect(galleryCoverOf(galleryView("fld_img"), record({ fld_img: ["/direct.png"] }), fields)).toBe("/direct.png");
  });

  it("resolves kanban grouping only for a configured select field", () => {
    const fields: BitableField[] = [
      { id: "fld_title", name: "标题", type: "text" },
      { id: "fld_select", name: "状态", type: "select" },
      { id: "fld_multi", name: "标签", type: "multiSelect" },
    ];
    const kanban = (kanbanGroupFieldId?: string): BitableView => ({
      id: "vew_kanban",
      name: "看板",
      type: "kanban",
      kanbanGroupFieldId,
    });

    expect(kanbanGroupFieldOf(kanban("fld_select"), fields)?.id).toBe("fld_select");
    expect(kanbanGroupFieldOf(kanban("fld_title"), fields)).toBeNull();
    expect(kanbanGroupFieldOf(kanban("fld_multi"), fields)).toBeNull();
    expect(kanbanGroupFieldOf(kanban("fld_missing"), fields)).toBeNull();
    expect(kanbanGroupFieldOf(kanban(), fields)).toBeNull();
    expect(kanbanGroupFieldOf(undefined, fields)).toBeNull();
  });
});
