/**
 * 「内联数据表卡」三个插入入口的**初始卡值 / 注册名**（261209 P1 轻模块）。
 *
 * 为什么单独一层：卡注册（dataTableCard.tsx）是**重模块**（整套卡 UI + 三个视图 + 附件/转换依赖），
 * 而「插入一张新卡」只需要 ① 卡注册名 ② 一份 initValue JSON。移动端 dock 是**入口静态图**的一部分
 *（AGENTS §4「移动端 Lake 输入面 = 底部 dock」），把卡 UI 静态拖进去会让入口多背一大坨（modulepreload / gzip 双预算）。
 * ⇒ 本文件只依赖 core/dataTableCard（纯卡值）与 core/bitable 的纯工厂，**禁止** import 任何 React / DOM /
 *   内核接线 / 卡视图 / 附件层；model.ts 从这里 re-export（对外 API 不变），dataTableCard.tsx 也从这里取。
 *
 * 内核的 initValue 是**共享对象**（vendor customCard 插入 = Object.assign({ $name, $htmlStr: "" }, initValue)）
 * ⇒ 卡组件首帧发现卡值等于该入口的 initValue 时重新生成 field/record/view id（见 dataTableCard.tsx 头注释）；
 *   插入方只需浅拷贝一份卡值，**不要**克隆/改写这份常量（会被其它卡看到）。
 */
import type { BitableView, BitableViewType } from "../../../core/bitable/types.js";
import { createBitableField, createBitableFieldOptions } from "../../../core/bitableDoc.js";
import {
  createDataTableRecord,
  createDataTableView,
  decodeDataTableValue,
  emptyDataTableValue,
  encodeDataTableValue,
  type DataTableCardValue,
} from "../../../core/dataTableCard/value.js";

/** 卡片注册名（写进卡值 $name；改它旧正文会渲染成 fallback）。 */
export const DATA_TABLE_CARD_NAME = "lake-data-table";
export const DATA_TABLE_GALLERY_CARD_NAME = "lake-data-table-gallery";
export const DATA_TABLE_KANBAN_CARD_NAME = "lake-data-table-kanban";

/** 三个插入入口（同一张卡的三种初始视图）。 */
export type DataTableTemplate = "grid" | "gallery" | "kanban";
export const DATA_TABLE_TEMPLATES: readonly DataTableTemplate[] = ["grid", "gallery", "kanban"];

export const DATA_TABLE_TEMPLATE_CARD_NAME: Record<DataTableTemplate, string> = {
  grid: DATA_TABLE_CARD_NAME,
  gallery: DATA_TABLE_GALLERY_CARD_NAME,
  kanban: DATA_TABLE_KANBAN_CARD_NAME,
};

/** initValue 用的初始值（每种入口一份；**内核复用同一对象** ⇒ 组件首帧必须重新生成 id）。 */
export function createDataTableValue(template: DataTableTemplate = "grid"): DataTableCardValue {
  let value = emptyDataTableValue();
  // 主字段之外的初始列：表格 = 第 2 个文本列；画册 = 图片/附件；看板 = 单选分组。
  const extra = template === "gallery"
    ? createBitableField("attachment", "图片")
    : template === "kanban"
      ? createBitableField("select", "分组")
      : createBitableField("text", "字段 2");
  if (extra.type === "select") extra.options = createBitableFieldOptions(["待办", "进行中", "已完成"]);
  value = { ...value, fields: [...value.fields, extra] };

  const rowCount = template === "grid" ? 2 : 3;
  value = { ...value, records: Array.from({ length: rowCount }, () => createDataTableRecord()) };

  // 画册 = 卡片墙：三张卡默认带名字「卡片 1/2/3」（261210 用户点单：不要一进来全是「未命名记录」；
  // 名字写在主字段（文本列）里，跟其它字段一样可随时改）。表格 / 看板模板仍留空表结构。
  if (template === "gallery") {
    const nameFieldId = value.fields[0].id;
    value = {
      ...value,
      records: value.records.map((record, index) => ({
        ...record,
        values: { ...record.values, [nameFieldId]: "卡片 " + (index + 1) },
      })),
    };
  }

  // 每个入口**只建自己的视图**（/table 只有表格、/gallery 只有画册、/kanban 只有看板）：
  // emptyDataTableValue 自带一个 grid 视图，非表格入口必须把它丢掉，而不是在后面追加一个。
  if (template === "gallery") {
    value = addTemplateView(withoutViews(value), "gallery", { galleryCoverFieldId: extra.id });
  } else if (template === "kanban") {
    value = addTemplateView(withoutViews(value), "kanban", { kanbanGroupFieldId: extra.id });
  }
  return value;
}

/** 丢掉 emptyDataTableValue 自带的 grid 视图（非表格入口只保留自己的那一个视图）。 */
function withoutViews(value: DataTableCardValue): DataTableCardValue {
  return { ...value, views: [], activeViewId: "" };
}

function addTemplateView(
  value: DataTableCardValue,
  type: BitableViewType,
  patch: Partial<BitableView>,
): DataTableCardValue {
  const view: BitableView = { ...createDataTableView(type), ...patch };
  return { ...value, views: [...value.views, view], activeViewId: view.id };
}

export const DATA_TABLE_INITIAL_VALUE = createDataTableValue("grid");
export const DATA_TABLE_GALLERY_INITIAL_VALUE = createDataTableValue("gallery");
export const DATA_TABLE_KANBAN_INITIAL_VALUE = createDataTableValue("kanban");

export const DATA_TABLE_TEMPLATE_VALUE: Record<DataTableTemplate, DataTableCardValue> = {
  grid: DATA_TABLE_INITIAL_VALUE,
  gallery: DATA_TABLE_GALLERY_INITIAL_VALUE,
  kanban: DATA_TABLE_KANBAN_INITIAL_VALUE,
};

/** 已解码的卡值是否**恰好等于**某入口的共享 initValue。 */
export function isTemplateValueOf(value: DataTableCardValue, template: DataTableTemplate): boolean {
  return encodeDataTableValue(value) === encodeDataTableValue(DATA_TABLE_TEMPLATE_VALUE[template]);
}

/** 原始卡值（未知形状）是否等于某入口的共享 initValue（内核插入时复用同一对象）。 */
export function isTemplateValue(raw: unknown, template: DataTableTemplate): boolean {
  return isTemplateValueOf(decodeDataTableValue(raw), template);
}

/**
 * 插入用卡值：内核 customCard 的正式形状（{ $name, $htmlStr, ...卡字段 }，见 dataTableCard.tsx 头注释）。
 * 值本身**复制一份**（字段/选项/记录/视图逐层浅拷贝）：模板常量是全进程共享的，插进去的卡必须自己持有
 * 一份可写值，任何就地改写都不会串到下一张卡（模板相等性判据见 isTemplateValueOf）。
 */
export function dataTableInsertValue(template: DataTableTemplate = "grid"): Record<string, unknown> {
  return {
    $name: DATA_TABLE_TEMPLATE_CARD_NAME[template],
    $htmlStr: "",
    ...cloneTemplateValue(DATA_TABLE_TEMPLATE_VALUE[template]),
  };
}

function cloneTemplateValue(value: DataTableCardValue): DataTableCardValue {
  return {
    ...value,
    fields: value.fields.map((field) => ({
      ...field,
      ...(field.options ? { options: field.options.map((option) => ({ ...option })) } : {}),
    })),
    records: value.records.map((record) => ({ ...record, values: { ...record.values } })),
    views: value.views.map((view) => ({ ...view })),
  };
}
