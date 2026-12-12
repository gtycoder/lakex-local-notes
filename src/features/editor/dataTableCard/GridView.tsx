/**
 * 表格视图（grid）：行号 + 表头改名 / 加字段 / 删字段 + 单元格编辑（五种类型）+ 加行 / 删行。
 *
 * 只读态（viewer）走同一套表格结构，但不渲染任何 input / button / select（编辑控件只在 mode=edit 出现）。
 *
 * 大卡虚拟化（P2）：只渲染滚动窗口内的行；滚动容器 = `.lake-data-table__tablewrap`
 * （桌面 max-height 60vh / 移动端沿用 50vh）。窗口几何见 ./gridWindow.ts（纯函数）：
 * - 行高固定（CSS `--lake-data-table-row-h`，桌面 40 / 移动 44），spacer 用行数 × 行高精确撑高；
 * - 上下 overscan 各 6 行；聚焦/编辑中的行额外 pin 住（滚出窗口也不卸载，输入不丢焦点）；
 * - 筛选/排序/清除筛选后按结果长度重算窗口，scrollTop 夹回合法区间；加行（尾部 +1）自动滚到末尾；
 * - 行号用**结果集绝对索引**（不是窗口内序号），筛选/排序后与原来一致。
 */
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type FocusEvent as ReactFocusEvent, type ReactNode } from "react";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import type { BitableField, BitableFieldType, BitableRecord } from "../../../core/bitable/types.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { EditableCell, ReadOnlyCell, type CellHandlers } from "./cells.js";
import { FieldMenu } from "./FieldMenu.js";
import { DATA_TABLE_FIELD_TYPES, DATA_TABLE_FIELD_TYPE_LABEL, type DataTableSelectOptionDraft } from "./model.js";
import { GRID_ROW_HEIGHT, computeGridWindow, sameGridWindow } from "./gridWindow.js";

export interface GridViewProps {
  value: DataTableCardValue;
  mode: "edit" | "view";
  noteId?: string;
  /** 移动端只读：附件只展示，不调桌面 preview（默认 true = 桌面行为不变）。 */
  previewEnabled?: boolean;
  /** 筛选把记录全过滤掉时的空态文案（缺省 = 「还没有记录」）。 */
  emptyNote?: string;
  onCellChange?: (recordId: string, fieldId: string, cellValue: unknown) => void;
  onFlush?: () => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onAddRow?: () => void;
  onDeleteRow?: (recordId: string) => void;
  onAddField?: (type: BitableFieldType) => void;
  onDeleteField?: (fieldId: string) => void;
  onRenameField?: (fieldId: string, name: string) => void;
  onChangeFieldType?: (fieldId: string, type: BitableFieldType) => boolean;
  onSaveFieldOptions?: (fieldId: string, options: DataTableSelectOptionDraft[]) => boolean;
  /** 桌面：打开多维表字段编辑器（null = 新增字段）。传了它就不再渲染本卡的字段菜单（移动端不传）。 */
  onOpenFieldEditor?: (fieldId: string | null) => void;
  onAddFiles?: (recordId: string, fieldId: string, files: File[]) => void;
  onPickFiles?: (recordId: string, fieldId: string) => void;
  onRemoveAttachment?: (recordId: string, fieldId: string, filename: string) => void;
}

function handlersFor(
  props: GridRowProps,
  record: BitableRecord,
  field: BitableField,
): CellHandlers {
  return {
    onCellChange: (value) => props.onCellChange?.(record.id, field.id, value),
    onFlush: props.onFlush,
    onCompositionStart: props.onCompositionStart,
    onCompositionEnd: props.onCompositionEnd,
    onAddFiles: (files) => props.onAddFiles?.(record.id, field.id, files),
    onPickFiles: () => props.onPickFiles?.(record.id, field.id),
    onRemoveAttachment: (filename) => props.onRemoveAttachment?.(record.id, field.id, filename),
  };
}

/** 行组件只接收行相关的 props（回调来自调用方，滚动时引用不变）⇒ memo 能把「窗口平移一行」的
 *  重渲染从「整窗 25×10 个受控 input」缩到「新挂载的 1–2 行」，滚动帧不再被 React 拖慢。 */
interface GridRowProps {
  record: BitableRecord;
  index: number;
  fields: BitableField[];
  readOnly: boolean;
  noteId?: string;
  previewEnabled: boolean;
  onCellChange?: GridViewProps["onCellChange"];
  onFlush?: () => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onDeleteRow?: (recordId: string) => void;
  onAddFiles?: GridViewProps["onAddFiles"];
  onPickFiles?: GridViewProps["onPickFiles"];
  onRemoveAttachment?: GridViewProps["onRemoveAttachment"];
}

const GridRow = memo(function GridRow(props: GridRowProps) {
  const { record, index, fields, readOnly, noteId, previewEnabled } = props;
  return (
    <tr data-record-id={record.id} data-row-index={index} aria-rowindex={index + 2}>
      <th scope="row" className="lake-data-table__rownum">
        <span className="lake-data-table__rownum-text">{index + 1}</span>
        {!readOnly && props.onDeleteRow && (
          <button
            type="button"
            className="lake-data-table__row-del"
            aria-label={"删除第 " + (index + 1) + " 行"}
            title={"删除第 " + (index + 1) + " 行"}
            onClick={() => props.onDeleteRow?.(record.id)}
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        )}
      </th>
      {fields.map((field) => (
        <td key={field.id} className="lake-data-table__cell" data-record-id={record.id} data-field-id={field.id}>
          {readOnly
            ? <ReadOnlyCell field={field} record={record} noteId={noteId} previewEnabled={previewEnabled} />
            : <EditableCell field={field} record={record} noteId={noteId} handlers={handlersFor(props, record, field)} />}
        </td>
      ))}
    </tr>
  );
});

interface ScrollViewport {
  height: number;
  scrollTop: number;
}

/**
 * 虚拟窗口的占位行：高度 = 跳过的行数 × 行高。
 * 动态几何通过 CSS 变量写进 DOM（组件里不写内联 style 字面量，见 AGENTS §3#14 / ui-metrics M-04）。
 */
function GridSpacer({ columns, height }: { columns: number; height: number }) {
  return (
    <tr className="lake-data-table__grid-spacer" aria-hidden="true">
      <td
        colSpan={columns}
        ref={(cell) => { cell?.style.setProperty("--lake-data-table-gap-h", height + "px"); }}
      />
    </tr>
  );
}

export function GridView(props: GridViewProps) {
  const { value, mode, noteId, previewEnabled = true } = props;
  const readOnly = mode === "view";
  const [addFieldOpen, setAddFieldOpen] = useState(false);
  const primaryId = value.fields[0]?.id;

  const wrapRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<ScrollViewport>({ height: 0, scrollTop: 0 });
  /** 实测行高（正常等于 CSS 变量；测量失败回落到常量）。 */
  const [rowHeight, setRowHeight] = useState(GRID_ROW_HEIGHT);
  /** sticky 表头在滚动内容流里的高度（窗口起点要扣掉它）。 */
  const [headerHeight, setHeaderHeight] = useState(0);
  /** 聚焦/编辑中的记录：窗口滚动时强制保留，避免输入框被卸载丢焦点。 */
  const [pinnedRecordId, setPinnedRecordId] = useState<string | null>(null);

  const records = value.records;
  const pinnedIndex = useMemo(() => {
    if (!pinnedRecordId) return null;
    const index = records.findIndex((record) => record.id === pinnedRecordId);
    return index >= 0 ? index : null;
  }, [pinnedRecordId, records]);

  const windowValue = useMemo(() => computeGridWindow({
    rowCount: records.length,
    rowHeight,
    viewportHeight: viewport.height,
    scrollTop: viewport.scrollTop,
    pinnedIndex,
    headerHeight,
  }), [records.length, rowHeight, viewport.height, viewport.scrollTop, pinnedIndex, headerHeight]);
  /** 滚动事件里与上一帧比较，窗口没变就不重渲染。 */
  const windowRef = useRef(windowValue);
  windowRef.current = windowValue;

  // 量滚动容器 / sticky 表头 / 实际行高；ResizeObserver 跟随窗口大小与卡片显隐。
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const measure = () => {
      const height = wrap.clientHeight;
      const scrollTop = wrap.scrollTop;
      setViewport((prev) => (
        Math.abs(prev.height - height) < 0.5 && Math.abs(prev.scrollTop - scrollTop) < 0.5
          ? prev
          : { height, scrollTop }
      ));
      const head = wrap.querySelector<HTMLElement>("thead");
      const measuredHeader = head?.getBoundingClientRect().height ?? 0;
      if (measuredHeader > 0) {
        setHeaderHeight((prev) => (Math.abs(prev - measuredHeader) < 0.5 ? prev : measuredHeader));
      }
      const row = wrap.querySelector<HTMLTableRowElement>("tbody tr[data-row-index]");
      const measuredRow = row?.getBoundingClientRect().height ?? 0;
      if (measuredRow > 1) {
        setRowHeight((prev) => (Math.abs(prev - measuredRow) < 0.5 ? prev : measuredRow));
      }
    };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(wrap);
    // 表头高度会随字段名换行 / 字段增删变化（移动端编辑态表头可多行）：一起观察，窗口起点才不漂。
    const head = wrap.querySelector("thead");
    if (head) observer?.observe(head);
    return () => observer?.disconnect();
  }, []);

  // 结果集变化：
  // - 只在**尾部 +1**（加行）时滚到末尾，保证新行在窗口里；
  // - 筛选 / 清除筛选 / 排序 / 删行（可见 id 序列变了）⇒ scrollTop 夹回合法区间，不悬空、不误跳末尾。
  //   「清除筛选」也会变长且旧 id 可能是新序列的前缀，所以必须同时要求只多了 1 条。
  const previousRecordIdsRef = useRef<readonly string[] | null>(null);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const previousIds = previousRecordIdsRef.current;
    const nextIds = records.map((record) => record.id);
    previousRecordIdsRef.current = nextIds;
    if (!wrap) return;
    const maxScrollTop = Math.max(0, wrap.scrollHeight - wrap.clientHeight);
    let nextScrollTop = wrap.scrollTop;
    const appended = previousIds !== null
      && nextIds.length === previousIds.length + 1
      && previousIds.every((id, index) => nextIds[index] === id);
    if (appended) nextScrollTop = maxScrollTop;
    else if (nextScrollTop > maxScrollTop) nextScrollTop = maxScrollTop;
    if (Math.abs(nextScrollTop - wrap.scrollTop) > 0.5) wrap.scrollTop = nextScrollTop;
    setViewport((prev) => (
      Math.abs(prev.height - wrap.clientHeight) < 0.5 && Math.abs(prev.scrollTop - nextScrollTop) < 0.5
        ? prev
        : { height: wrap.clientHeight, scrollTop: nextScrollTop }
    ));
  }, [records]);

  const handleScroll = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const next = computeGridWindow({
      rowCount: records.length,
      rowHeight,
      viewportHeight: wrap.clientHeight,
      scrollTop: wrap.scrollTop,
      pinnedIndex,
      headerHeight,
    });
    if (!sameGridWindow(next, windowRef.current)) {
      setViewport({ height: wrap.clientHeight, scrollTop: wrap.scrollTop });
    }
  }, [records.length, rowHeight, pinnedIndex, headerHeight]);

  /** 焦点进入某行 ⇒ pin 住；焦点仍在本表内移动时保持（换行由下一个 focusin 覆盖）。 */
  const handleFocusCapture = useCallback((event: ReactFocusEvent<HTMLTableSectionElement>) => {
    const row = (event.target as HTMLElement | null)?.closest?.("tr[data-record-id]");
    const recordId = row instanceof HTMLElement ? row.dataset.recordId : undefined;
    if (recordId) setPinnedRecordId(recordId);
  }, []);

  const handleBlurCapture = useCallback((event: ReactFocusEvent<HTMLTableSectionElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setPinnedRecordId(null);
  }, []);

  const rows: ReactNode[] = [];
  let cursor = 0;
  for (const index of windowValue.indexes) {
    const record = records[index];
    if (!record) continue;
    if (index > cursor) {
      rows.push(
        <GridSpacer key={"gap-" + cursor + "-" + index} columns={value.fields.length + 1} height={(index - cursor) * rowHeight} />,
      );
    }
    rows.push(
      <GridRow
        key={record.id}
        record={record}
        index={index}
        fields={value.fields}
        readOnly={readOnly}
        noteId={noteId}
        previewEnabled={previewEnabled}
        onCellChange={props.onCellChange}
        onFlush={props.onFlush}
        onCompositionStart={props.onCompositionStart}
        onCompositionEnd={props.onCompositionEnd}
        onDeleteRow={props.onDeleteRow}
        onAddFiles={props.onAddFiles}
        onPickFiles={props.onPickFiles}
        onRemoveAttachment={props.onRemoveAttachment}
      />,
    );
    cursor = index + 1;
  }
  if (cursor < records.length) {
    rows.push(
      <GridSpacer key="gap-tail" columns={value.fields.length + 1} height={(records.length - cursor) * rowHeight} />,
    );
  }

  return (
    <div className="lake-data-table__gridblock">
      <div className="lake-data-table__tablewrap" ref={wrapRef} onScroll={handleScroll}>
        <table className="lake-data-table__table">
          <thead>
            <tr>
              <th scope="col" className="lake-data-table__rownum-head" aria-label="行号">#</th>
              {value.fields.map((field) => (
                <th key={field.id} scope="col" className="lake-data-table__head" data-field-id={field.id}>
                  <div className="lake-data-table__head-inner">
                    {readOnly
                      ? <span className="lake-data-table__headname-text" title={field.name}>{field.name}</span>
                      : (
                        <input
                          key={field.name}
                          className="lake-data-table__headname"
                          defaultValue={field.name}
                          aria-label={"字段名：" + field.name}
                          title="点一下改字段名"
                          autoComplete="off"
                          spellCheck={false}
                          onBlur={(event) => props.onRenameField?.(field.id, event.target.value)}
                          onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                        />
                      )}
                    {readOnly || (!props.onOpenFieldEditor && !props.onChangeFieldType)
                      ? (
                        <span className="lake-data-table__headtype" title="字段类型">
                          {DATA_TABLE_FIELD_TYPE_LABEL[field.type as BitableFieldType] ?? field.type}
                        </span>
                      )
                      : props.onOpenFieldEditor
                        ? (
                          <button
                            type="button"
                            className="lake-data-table__headtype-trigger"
                            aria-label={"字段设置：" + field.name}
                            aria-haspopup="dialog"
                            title="字段名称 / 类型 / 选项"
                            onClick={() => props.onOpenFieldEditor?.(field.id)}
                          >
                            <span className="lake-data-table__headtype">{DATA_TABLE_FIELD_TYPE_LABEL[field.type as BitableFieldType] ?? field.type}</span>
                            <ChevronDown className="lake-data-table__headtype-chevron" size={11} aria-hidden="true" />
                          </button>
                        )
                        : (
                          <FieldMenu
                            value={value}
                            field={field}
                            isPrimary={field.id === primaryId}
                            onChangeType={(type) => props.onChangeFieldType?.(field.id, type) ?? false}
                            onSaveOptions={(options) => props.onSaveFieldOptions?.(field.id, options) ?? false}
                          />
                        )}
                    {!readOnly && field.id !== primaryId && props.onDeleteField && (
                      <button
                        type="button"
                        className="lake-data-table__head-del"
                        aria-label={"删除字段 " + field.name}
                        title={"删除字段 " + field.name}
                        onClick={() => props.onDeleteField?.(field.id)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody
            data-record-count={records.length}
            data-virtual-row-count={windowValue.indexes.length}
            onFocusCapture={handleFocusCapture}
            onBlurCapture={handleBlurCapture}
          >
            {records.length === 0 && (
              <tr>
                <td className="lake-data-table__empty" colSpan={value.fields.length + 1}>{props.emptyNote ?? "还没有记录"}</td>
              </tr>
            )}
            {rows}
          </tbody>
        </table>
      </div>

      {!readOnly && (
        <div className="lake-data-table__actions">
          <button type="button" className="ln-btn ln-btn--ghost ln-btn--compact" onClick={props.onAddRow}>
            <Plus size={14} aria-hidden="true" /> 行
          </button>
          <button
            type="button"
            className="ln-btn ln-btn--ghost ln-btn--compact"
            aria-expanded={addFieldOpen}
            aria-haspopup={props.onOpenFieldEditor ? "dialog" : "menu"}
            onClick={() => {
              if (props.onOpenFieldEditor) { props.onOpenFieldEditor(null); return; }
              setAddFieldOpen((open) => !open);
            }}
          >
            <Plus size={14} aria-hidden="true" /> 字段
          </button>
          {addFieldOpen && !props.onOpenFieldEditor && (
            <div className="lake-data-table__addfield" role="menu" aria-label="选择字段类型">
              {DATA_TABLE_FIELD_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  role="menuitem"
                  className="ln-btn ln-btn--secondary ln-btn--compact"
                  onClick={() => { setAddFieldOpen(false); props.onAddField?.(type); }}
                >
                  {DATA_TABLE_FIELD_TYPE_LABEL[type]}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
