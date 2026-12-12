/**
 * 画册 / 看板「记录面板」（261209 起；261210 用户点单对齐多维表记录详情）。
 *
 * 形态（对齐多维表记录抽屉，图 2）：
 * - 头部 = 上一条 / 下一条 + 记录标题（主字段）+ 关闭；桌面右侧浮层（宽 420，无遮罩），
 *   移动端底部 Sheet + 遮罩（`data-mobile` + CSS 的 `body.lake-mobile` 分支），
 *   输入跟随复用 installMobileInputReveal（键盘 / dock 不遮挡当前输入）。
 * - 字段行 = 类型图标 + 字段名（左）+ 控件（右）；**图片/附件字段直接复用多维表的 AttachmentCell**
 *   （选文件 / 拖入 / 粘贴 / 预览 / 展开 / 排序 / 改名，见 RecordAttachmentField 的懒加载说明）。
 *
 * 数据流：面板只接收**当前草稿**与父层已接好的写回调，不改卡值副本 —— 每次字段改动仍走
 * DataTableCardEditor 的 applyDraft（300ms 防抖 / 上限检查 / 一次撤销事务），关闭时父层 flush 未落盘的输入。
 *
 * 不做的：每行正文（用户确认只对齐字段编辑）。表格视图仍是行内编辑（不挂本面板）：
 * 只有画册 / 看板在编辑态把卡片主体点击接到 onOpenRecord。
 *
 * 内核快捷键：面板是 portal，不在卡壳 / 卡根的 DOM 子树里 ⇒ 自己打 `data-event-boundary="card"`
 * （内核按该边界判定「卡内输入」，与卡根同一机制），并在面板根上截住按键冒泡。
 * Esc / 外点关闭由面板自己接管（Esc 走 document capture，避免被面板根的按键截断抢先）。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, Plus, X } from "lucide-react";
import type { BitableField, BitableFieldType } from "../../../core/bitable/types.js";
import type { DataTableCardValue } from "../../../core/dataTableCard/value.js";
import { FieldTypeIcon } from "../../bitable/fieldTypeIcon.js";
import { isInsideOverlaySurface } from "../../../components/ui/Overlay";
import { EditableCell, type CellHandlers } from "./cells.js";
import { DATA_TABLE_FIELD_TYPES, DATA_TABLE_FIELD_TYPE_LABEL, recordTitleOf as recordTitleText } from "./model.js";
import { installMobileInputReveal } from "./mobileInputReveal.js";

/** P1：记录字段行复用多维表 CellEditor（懒加载；失败回退到本卡原有控件）。 */
const RecordFields = lazy(() => import("./RecordFields.js"));

/** 父层（DataTableCardEditor）的写入口：与 GridView 的 ViewCallbacks 同形，只为面板裁出用到的部分。 */
export interface RecordPanelCallbacks {
  onCellChange?: (recordId: string, fieldId: string, cellValue: unknown) => void;
  onFlush?: () => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onAddFiles?: (recordId: string, fieldId: string, files: File[]) => void;
  onPickFiles?: (recordId: string, fieldId: string) => void;
  onRemoveAttachment?: (recordId: string, fieldId: string, filename: string) => void;
  /** 「+ 字段」走卡组件现有的 addField 流程（字段数上限 / 默认名 / 单选默认选项都由它保证）。 */
  onAddField?: (type: BitableFieldType) => void;
  /** 桌面：打开多维表字段编辑器（null = 新增字段；传了就不再走类型小菜单）。 */
  onOpenFieldEditor?: (fieldId: string | null) => void;
  /** 单选字段：单元格里新建选项（多维表 OptionPicker 的同款能力）。 */
  onAddOption?: (recordId: string, fieldId: string, name: string) => void;
  /** 上一条 / 下一条 = 切到同卡的另一条记录（父层 flush + 换 recordId）。 */
  onOpenRecord?: (recordId: string) => void;
}

export interface RecordPanelProps {
  /** 卡值草稿（**未筛选**的完整记录；筛选只影响视图，不应让面板里的记录消失）。 */
  value: DataTableCardValue;
  /** 当前视图的可见记录顺序（筛选/排序后）；缺省 = 卡内原始顺序。用于上一条/下一条。 */
  recordOrder?: readonly string[];
  recordId: string;
  noteId?: string;
  /** 移动端形态：底部 Sheet + 遮罩；桌面 = 右侧浮层。 */
  mobile?: boolean;
  callbacks: RecordPanelCallbacks;
  onClose: () => void;
}

export function RecordPanel({ value, recordOrder, recordId, noteId, mobile = false, callbacks, onClose }: RecordPanelProps) {
  const rootRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const [addFieldOpen, setAddFieldOpen] = useState(false);

  const record = useMemo(() => value.records.find((item) => item.id === recordId), [recordId, value.records]);
  const primary = value.fields[0];

  /**
   * 关闭 = 先 flush 防抖窗口内的输入（父层 applyDraft 的待写值），再交给父层卸载面板。
   * 面板不另存一份卡值 —— 关闭前最后一次输入也必须已经交给 applyDraft。
   */
  const close = useCallback(() => {
    const active = document.activeElement;
    callbacks.onFlush?.();
    // 只有焦点还在面板里才归还焦点；点外关闭时把焦点抢回来反而打断用户刚点的控件。
    if (rootRef.current && active instanceof HTMLElement && rootRef.current.contains(active)) {
      previousFocusRef.current?.focus?.({ preventScroll: true });
    }
    onClose();
  }, [callbacks, onClose]);

  /** 事件监听只注册一次（close 可能随父层 render 变化，用 ref 取最新）。 */
  const closeRef = useRef(close);
  closeRef.current = close;

  // Esc / 外点关闭：
  // - Esc 挂 document **capture**：面板根会在 keydown 冒泡阶段截住按键（防止落到内核快捷键），
  //   冒泡阶段等不到 Esc；capture 阶段先跑，且不再向面板内继续传播（面板里没有需要先处理的 Esc）。
  // - 点画册 / 看板卡片不算外点：那一下由卡片自己的 click 负责打开 / 切换记录（同卡不闪）。
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".lake-data-table__gallery-card, .lake-data-table__kanban-card")) return;
      // 面板里打开的浮层是**独立 body 层 portal**（附件展开面板 / 日期选择 / 图片预览…）：
      // 点它们不算「点外面」。此前漏了这条，点「添加本地文件」会先被这里关掉面板 ⇒ 系统文件框永远不弹。
      if (isInsideOverlaySurface(target)) return;
      if (target instanceof Element && target.closest("dialog")) return;
      closeRef.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (event.target instanceof Element && event.target.closest("[data-escape-reset]")) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, []);

  // 面板内按键不冒泡到内核：与卡根同一条 data-event-boundary 之外，再在面板根截断冒泡。
  // 只截冒泡（不 preventDefault）⇒ 输入法 / 原生控件行为不受影响；Esc 走上面的 document capture。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const stopKeys = (event: KeyboardEvent) => {
      if (event.key === "Escape") return;
      event.stopPropagation();
    };
    root.addEventListener("keydown", stopKeys);
    return () => root.removeEventListener("keydown", stopKeys);
  }, []);

  // 桌面：把焦点移进面板（不触发软键盘）；移动端不主动 focus，避免一开面板就弹键盘。
  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!mobile) rootRef.current?.focus?.({ preventScroll: true });
  }, [mobile]);

  // 移动端：键盘 / 底部 dock 不遮挡面板里的输入（与卡内表格同一套跟随）。
  useEffect(() => {
    if (!mobile) return;
    const root = rootRef.current;
    if (!root) return;
    return installMobileInputReveal(root);
  }, [mobile]);

  // 切换记录时回到面板顶部（否则新记录的字段停在上一张的滚动位置）。
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    setAddFieldOpen(false);
  }, [recordId]);

  if (!record || !primary) return null;

  const cellHandlersFor = (field: BitableField): CellHandlers => ({
    onCellChange: (cellValue) => callbacks.onCellChange?.(record.id, field.id, cellValue),
    onFlush: callbacks.onFlush,
    onCompositionStart: callbacks.onCompositionStart,
    onCompositionEnd: callbacks.onCompositionEnd,
    onAddFiles: (files) => callbacks.onAddFiles?.(record.id, field.id, files),
    onPickFiles: () => callbacks.onPickFiles?.(record.id, field.id),
    onRemoveAttachment: (filename) => callbacks.onRemoveAttachment?.(record.id, field.id, filename),
  });

  const otherFields = value.fields.filter((field) => field.id !== primary.id);
  // 上一条/下一条跟**当前视图的筛选/排序**走（记录被筛掉时退回卡内原始顺序，按钮不至于全灰）。
  const visibleOrder = recordOrder && recordOrder.includes(record.id) ? recordOrder : value.records.map((item) => item.id);
  const recordById = new Map(value.records.map((item) => [item.id, item]));
  const recordIndex = visibleOrder.indexOf(record.id);
  const previousRecord = recordIndex > 0 ? recordById.get(visibleOrder[recordIndex - 1]) ?? null : null;
  const nextRecord = recordIndex >= 0 && recordIndex < visibleOrder.length - 1 ? recordById.get(visibleOrder[recordIndex + 1]) ?? null : null;
  const title = recordTitleText(value, record) || "未命名记录";

  /** 懒加载落地前的同期回退（本卡原有控件；加载完成后换成多维表 CellEditor）。 */
  const simpleDesktopRow = (field: BitableField) => (
    <div key={field.id} className="lake-data-table__record-row" data-field-id={field.id}>
      <span className="lake-data-table__record-label" title={field.name}>
        <FieldTypeIcon type={field.type} size={13} />
        <span className="lake-data-table__record-label-text">{field.name}</span>
      </span>
      <div className="lake-data-table__record-control">
        <EditableCell field={field} record={record} noteId={noteId} handlers={cellHandlersFor(field)} />
      </div>
    </div>
  );

  const addField = (
    <div className="lake-data-table__record-addfield">
      <button
        type="button"
        className="lake-data-table__record-addbtn"
        aria-expanded={callbacks.onOpenFieldEditor ? undefined : addFieldOpen}
        onClick={() => {
          if (callbacks.onOpenFieldEditor) { callbacks.onOpenFieldEditor(null); return; }
          setAddFieldOpen((open) => !open);
        }}
      >
        <Plus size={14} aria-hidden="true" /> 新增字段
      </button>
      {addFieldOpen && !callbacks.onOpenFieldEditor && (
        <div className="lake-data-table__record-addmenu" role="menu" aria-label="选择字段类型">
          {DATA_TABLE_FIELD_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              role="menuitem"
              className="lake-data-table__record-addtype"
              onClick={() => { setAddFieldOpen(false); callbacks.onAddField?.(type); }}
            >
              {DATA_TABLE_FIELD_TYPE_LABEL[type] ?? type}
            </button>
          ))}
        </div>
      )}
    </div>
  );

  return createPortal(
    <>
      {mobile && (
        <div
          className="lake-data-table__record-scrim"
          aria-hidden="true"
          onMouseDown={(event) => { event.stopPropagation(); close(); }}
        />
      )}
      <section
        ref={rootRef}
        className="lake-data-table__record-panel"
        data-mobile={mobile ? "true" : undefined}
        data-event-boundary="card"
        role="dialog"
        aria-modal={mobile ? true : undefined}
        aria-label="记录面板"
        tabIndex={-1}
      >
        <header className="lake-data-table__record-head">
          {!mobile && (
            <div className="lake-data-table__record-nav">
              <button
                type="button"
                className="lake-data-table__record-navbtn"
                aria-label="上一条记录"
                title="上一条"
                disabled={!previousRecord}
                onClick={() => { if (previousRecord) callbacks.onOpenRecord?.(previousRecord.id); }}
              >
                <ChevronUp size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="lake-data-table__record-navbtn"
                aria-label="下一条记录"
                title="下一条"
                disabled={!nextRecord}
                onClick={() => { if (nextRecord) callbacks.onOpenRecord?.(nextRecord.id); }}
              >
                <ChevronDown size={15} aria-hidden="true" />
              </button>
            </div>
          )}
          <span className="lake-data-table__record-heading" title={title}>{title}</span>
          <button
            type="button"
            className="lake-data-table__record-close"
            aria-label="关闭记录面板"
            title="关闭（Esc）"
            onClick={close}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="lake-data-table__record-body" ref={bodyRef}>
          {mobile ? (
            <>
              {/* 移动端沿用原有 Sheet 版面：主字段 = 可编辑标题行，其余字段逐个列出。 */}
              <div className="lake-data-table__record-title">
                <span className="lake-data-table__record-label">{primary.name}</span>
                <EditableCell field={primary} record={record} noteId={noteId} handlers={cellHandlersFor(primary)} />
              </div>
              {otherFields.map((field) => (
                <div key={field.id} className="lake-data-table__record-row" data-field-id={field.id}>
                  <span className="lake-data-table__record-label" title={field.name}>{field.name}</span>
                  <div className="lake-data-table__record-control">
                    <EditableCell field={field} record={record} noteId={noteId} handlers={cellHandlersFor(field)} />
                  </div>
                </div>
              ))}
            </>
          ) : (
            <>
              {/* 桌面 = 多维表记录抽屉的字段行：类型图标 + 字段名（左）+ 控件（右）；主字段也是一个普通字段行。 */}
              <Suspense fallback={<>{value.fields.map(simpleDesktopRow)}</>}>
                <RecordFields
                  value={value}
                  record={record}
                  noteId={noteId}
                  callbacks={{
                    onCellChange: (recordId, fieldId, next) => callbacks.onCellChange?.(recordId, fieldId, next),
                    onAddFiles: (recordId, fieldId, files) => callbacks.onAddFiles?.(recordId, fieldId, files),
                    onAddOption: (recordId, fieldId, name) => callbacks.onAddOption?.(recordId, fieldId, name),
                    onOpenFieldEditor: callbacks.onOpenFieldEditor,
                  }}
                />
              </Suspense>
            </>
          )}
          {callbacks.onAddField && addField}
        </div>
      </section>
    </>,
    document.body,
  );
}
