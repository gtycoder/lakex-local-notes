// @vitest-environment jsdom
/**
 * 跨文档粘贴补全 · 纯数据层（assetCopyPlan）单测（261209 P2a）。
 *
 * 钉：
 *  ① 只收「url 里 noteId ≠ 宿主」且属于 note 空间的引用（外链 / 小记 / 同文档都不收）；
 *  ② 按 sourceNoteId + filename 去重、保持首次出现顺序；
 *  ③ 回写保持单元格内顺序，失败项丢弃，name/size/mime 沿用原引用；
 *  ④ 无命中 / 无变化返回原引用（调用方据此判 no-op）。
 */
import { describe, expect, it } from "vitest";
import { addFieldOfType, createDataTableValue } from "./model";
import { updateCell } from "../../../core/dataTableCard/ops";
import type { DataTableAttachmentRef, DataTableCardValue } from "../../../core/dataTableCard/value";
import {
  applyAttachmentCopyOutcome,
  collectCrossDocumentAssetRefs,
  crossDocumentAssetKey,
} from "./assetCopyPlan";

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

describe("collectCrossDocumentAssetRefs", () => {
  it("只收跨文档的 note 资产：同文档 / 外链 / 小记都不收，且保持首次出现顺序", () => {
    const local = ref("note-a", "a1.png");
    const external = { filename: "web.png", url: "https://example.com/web.png", name: "web.png", size: 1 };
    const quickNote = { filename: "q.png", url: "http://127.0.0.1:19876/quick-notes/qn-1/q.png", name: "q.png", size: 1 };
    const sameDoc = ref("host", "same.png");
    const { value } = valueWith([[local, external], [quickNote, sameDoc]]);

    const found = collectCrossDocumentAssetRefs(value, "host");
    expect(found.map((item) => item.ref.filename)).toEqual(["a1.png"]);
    expect(found[0].sourceNoteId).toBe("note-a");
    expect(found[0].key).toBe(crossDocumentAssetKey("note-a", "a1.png"));
  });

  it("同一源文件名在多个单元格出现只收一次（按 filename 去重）", () => {
    const shared = ref("note-a", "shared.png");
    const { value } = valueWith([[shared], [shared]]);
    expect(collectCrossDocumentAssetRefs(value, "host")).toHaveLength(1);
  });

  it("lake-asset:// 形态也认；宿主 id 为空时一个都不收", () => {
    const legacy = { filename: "l.png", url: "lake-asset://note-a/l.png", name: "l.png", size: 1 };
    const { value } = valueWith([[legacy]]);
    expect(collectCrossDocumentAssetRefs(value, "host").map((item) => item.ref.filename)).toEqual(["l.png"]);
    expect(collectCrossDocumentAssetRefs(value, undefined)).toEqual([]);
    expect(collectCrossDocumentAssetRefs(value, "  ")).toEqual([]);
  });

  it("旧数据只有 url 没有 filename 时用 url 末段补齐", () => {
    const legacy = { filename: "", url: "http://127.0.0.1:19876/note-a/from-url.png", name: "", size: 0 };
    const { value } = valueWith([[legacy]]);
    const found = collectCrossDocumentAssetRefs(value, "host");
    expect(found).toHaveLength(1);
    expect(found[0].ref.filename).toBe("from-url.png");
  });
});

describe("applyAttachmentCopyOutcome", () => {
  it("成功项就地换 filename/url（顺序保持），失败项整条丢弃，其它引用不动", () => {
    const a1 = ref("note-a", "a1.png", { name: "猫.png" });
    const a2 = ref("note-a", "a2.png");
    const keep = ref("host", "keep.png");
    const { value, fieldId } = valueWith([[a1, a2, keep]]);
    const nextA1 = { ...a1, filename: "new-a1.png", url: "http://127.0.0.1:19876/host/new-a1.png" };
    const rewrites = new Map([[crossDocumentAssetKey("note-a", "a1.png"), nextA1]]);
    const drops = new Set([crossDocumentAssetKey("note-a", "a2.png")]);

    const next = applyAttachmentCopyOutcome(value, rewrites, drops);
    expect(next).not.toBe(value);
    expect(refOfValue(next, 0, fieldId)).toEqual([nextA1, keep]);
    expect(refOfValue(next, 0, fieldId)[0].name).toBe("猫.png");
    // 入参不被修改
    expect(refOfValue(value, 0, fieldId)).toEqual([a1, a2, keep]);
  });

  it("无命中返回原引用（no-op 判据）", () => {
    const a1 = ref("note-a", "a1.png");
    const { value } = valueWith([[a1]]);
    expect(applyAttachmentCopyOutcome(value, new Map(), new Set())).toBe(value);
    expect(applyAttachmentCopyOutcome(
      value,
      new Map([[crossDocumentAssetKey("note-a", "other.png"), ref("host", "x.png")]]),
      new Set(),
    )).toBe(value);
  });

  it("旧数据单对象 / 纯 url 字符串也会被改写成数组引用", () => {
    let value = createDataTableValue("grid");
    value = addFieldOfType(value, "attachment");
    const fieldId = value.fields[value.fields.length - 1].id;
    value = updateCell(value, value.records[0].id, fieldId, {
      filename: "old.png",
      url: "http://127.0.0.1:19876/note-a/old.png",
      name: "old.png",
      size: 3,
    });
    const rewritten = ref("host", "new.png");
    const next = applyAttachmentCopyOutcome(
      value,
      new Map([[crossDocumentAssetKey("note-a", "old.png"), rewritten]]),
      new Set(),
    );
    // 只换 filename/url；name/size/mime 沿用**原引用**（复制不改变展示元数据）。
    expect(refOfValue(next, 0, fieldId)).toEqual([{
      filename: "new.png",
      url: "http://127.0.0.1:19876/host/new.png",
      name: "old.png",
      size: 3,
    }]);
  });
});
