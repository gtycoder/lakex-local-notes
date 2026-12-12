/**
 * 回收站面板（对话框）：回收站树（组树/子树）、条目预览、恢复、彻底删除、清空、剩余天数提示；
 * 覆盖文档与小记两类条目（TrashItem / QuickNoteTrashItem）。
 *
 * 边界（不做什么）：生命周期语义不在本文件（electron/trashLifecycle 动作、core/trashPolicy 判据/天数）；
 * 预览只读（HistorySnapshotPreview/NoteDocPreview，与 HistoryPanel 共用同一预览口径：不落盘、不标脏）；
 * gone 判据不在本文件（core/syncDecisions.isGoneNote，任何打开入口先判，AGENTS §3#16）。
 * 单一来源指针：过期天数 = core/trashPolicy.trashDaysUntilPurge（默认 90 天，cloud_deleted 副本不豁免，
 * AGENTS §3#5）；浮层 = Overlay(Dialog)、确认 = useConfirm；「云端已删除·仅本地」副本只读、可恢复、
 * 不参与 S3（AGENTS §3#5）。红线：回收站 ≠ 墓碑（软删不删正文/附件、purge 才是墓碑，AGENTS §3#5/#15）。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog } from "../ui/Overlay";
import { Tooltip } from "../ui/Tooltip";
import { ChevronRight, Folder, File, RotateCcw, Trash, X } from "lucide-react";
import { native } from "../../lib/native";
import type { QuickNoteTrashItem } from "../../lib/types";
import { createRequestVersion } from "../../core/requestVersion";
import { useFloatingDialog } from "../hooks/useFloatingDialog";
import { useConfirm } from "../../hooks/useConfirm";
import { DialogResizeHandles } from "../ui/DialogResizeHandles";
import { SplitPane } from "../ui/SplitPane";
import { getNativeErrorMessage } from "../../lib/nativeErrors";
import { reportNativeActionError } from "../../lib/nativeErrors";
import { trashDaysUntilPurge, type TrashItem } from "../../core/trashPolicy";
import { formatDateTime } from "../../core/dateFormat";
import { cloudStateHint } from "../../core/cloudState";
import { HistorySnapshotPreview } from "./HistorySnapshotPreview";
import { NoteDocPreview } from "./NoteDocPreview";
import type { NoteKind } from "../../core/noteKind";

/** 组树：根 = parentId 为回收站笔记本或父不在列表内（旧数据/孤儿兜底）。 */
function buildTrashTree(items: TrashItem[]): TrashItem[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  const isRoot = (it: TrashItem) => !it.parentId || !byId.has(it.parentId);
  return items.filter(isRoot);
}

/** 行的类型名（标题/时间兜底共用，单一来源）。 */
function trashItemKindLabel(item: TrashItem): string {
  return item.nodeType === "note" ? "文档" : "目录";
}

/** 时间显示直连 core/dateFormat（D-12 删 lib/formatTime 转发壳）：不可解析时间回空串（见 trashItemMeta）。 */
function formatTrashTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : formatDateTime(date);
}

/** 标题兜底（task-89）：无标题文档/目录显示类型名，不留空白行。 */
function trashItemTitle(item: TrashItem): string {
  return item.title.trim() || trashItemKindLabel(item);
}

/** 时间兜底（task-89）：无 deletedAt 不留悬空分隔符；无标题时不再重复类型名（只显示「文档」）。 */
function trashItemMeta(item: TrashItem): string {
  const titled = item.title.trim().length > 0;
  const kind = trashItemKindLabel(item);
  // 时间不可解析时 formatDateTime 回空串：别拼出悬空的「文档，」。
  const when = item.deletedAt ? formatTrashTime(item.deletedAt) : "";
  if (!when) return titled ? kind : "";
  return titled ? `${kind}，${when}` : when;
}

/** 回收站小记行的标题（小记没有标题概念，行与预览头共用同一份文案，别在两处各写一个）。 */
const QUICK_TRASH_TITLE = "小记";

/** 正文文件不在本机（readNote.bodyMissing / hasFile=false）：回收站预览只给可操作说明，不挂空 viewer。 */
const TRASH_BODY_MISSING_HINT = "正文文件不在本机，无法预览；恢复后可从云端补回（若云端也没有，只能依靠本机历史快照）。";

/** 不可预览的可操作提示（task-89）：目录 / 缺正文引用绝不留空白占位。 */
function trashPreviewHint(item: TrashItem): string | null {
  if (item.nodeType !== "note") return "目录没有正文可预览；展开左侧查看子项，或恢复后回到原位置查看。";
  if (!item.noteFileId) return "这条记录缺少正文文件引用，无法预览；可先恢复再打开，或彻底删除。";
  if (!item.hasFile) return TRASH_BODY_MISSING_HINT;
  return null;
}

function TrashTreeRow({ item, items, selectedId, onSelect, onRestore, onPurge, trashAutoPurgeDays }: {
  item: TrashItem;
  items: TrashItem[];
  selectedId: string | null;
  onSelect: (item: TrashItem) => void;
  onRestore: (id: string) => void;
  onPurge: (id: string) => void;
  trashAutoPurgeDays: number | null;
}) {
  const children = useMemo(() => items.filter((it) => it.parentId === item.id), [items, item.id]);
  const isRoot = !item.parentId || !items.some((it) => it.id === item.parentId);
  const [open, setOpen] = useState(false);
  const fileMissing = item.nodeType === "note" && !(item.noteFileId && item.hasFile);
  const days = item.deletedAt ? trashDaysUntilPurge(item.deletedAt, trashAutoPurgeDays ?? 0) : null;
  const title = trashItemTitle(item);
  const meta = trashItemMeta(item);

  return (
    <div className="trash-tree-node">
      {/* 行 = 分组（task-105）：行内既有「恢复/彻底删除/展开」等真按钮 ⇒ 行本身不能再是 role="button"
          （ARIA 规定 role=button 的后代呈 presentational，读屏会丢子控件语义）。
          指针对整行可点（task-89 不回归）；键盘/读屏的「打开预览」= 文本区那个独立原生 <button>。 */}
      <div
        className={`ln-list-item ln-row2 trash-row${selectedId === item.id ? " ln-list-item--focus is-selected" : ""}`}
        role="group"
        aria-label={item.nodeType === "note" ? `${title}，文档` : `${title}，目录`}
        onClick={() => onSelect(item)}
      >
        <span
          className={`ln-list-item__toggle${children.length > 0 ? "" : " is-empty"}`}
          role="button"
          tabIndex={children.length > 0 ? 0 : -1}
          aria-label={open ? "折叠子项" : "展开子项"}
          aria-expanded={children.length > 0 ? open : undefined}
          onClick={(event) => { event.stopPropagation(); if (children.length > 0) setOpen((v) => !v); }}
          onKeyDown={(event) => { if (children.length > 0 && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); event.stopPropagation(); setOpen((v) => !v); } }}
        >
          {children.length > 0 ? <ChevronRight size={13} className={open ? "trash-caret-open" : ""} /> : null}
        </span>
        <span className="ln-list-item__graphic">{item.nodeType === "note" ? <File size={14} /> : <Folder size={14} />}</span>
        {/* 文本区 = 独立可点按键（原生 button ⇒ Enter/空格/读屏点击全走浏览器默认语义）。 */}
        <Tooltip label={item.nodeType === "note" ? "点击预览内容" : ""}>
          <button
            type="button"
            className="ln-list-item__text ln-row2__main ln-ellipsis trash-row-text"
            aria-current={selectedId === item.id ? "true" : undefined}
            aria-label={item.nodeType === "note" ? `预览「${title}」` : `「${title}」（目录，无正文预览）`}
            onClick={(event) => { event.stopPropagation(); onSelect(item); }}
          >
            <span className="ln-row2__title">{title}</span>
            {meta ? <span className="ln-row2__meta">{meta}</span> : null}
          </button>
        </Tooltip>
        {item.fromDiary && <span className="badge badge--muted" title="来源是日记本；原位置若已不在，恢复后回到日记空间">日记</span>}
        {item.purged && <span className="badge badge--warn" title="其他设备已彻底删除；本机仍保留可恢复副本，恢复后会重新上传">已被他端删除</span>}
        {item.cloudDeleted && <span className="badge badge--warn" title="云端已彻底删除，本机仅保留这份可恢复副本；恢复后会重新上传">云端已删除（仅本地）</span>}
        {fileMissing && <span className="badge badge--muted" title="正文文件已不在本机">正文已删</span>}
        {days !== null && (
          <span className={`badge trash-row-days ${days <= 7 ? "badge--warn" : "badge--muted"}`} title="自动过期彻底删除倒计时（含云端）">{days} 天后清除</span>
        )}
        <span className="ln-spacer" />
        {/* 261114 用户点单：动作浮在行右侧的覆盖层里，不占标题/时间的布局宽度。 */}
        <span className="trash-row-actions">
          {isRoot && (
            <Tooltip label="恢复（含全部内容）"><button className="ln-list-item__action" aria-label="恢复（含全部内容）" onClick={(event) => { event.stopPropagation(); onRestore(item.id); }}><RotateCcw size={14} /></button></Tooltip>
          )}
          <Tooltip label={isRoot ? "彻底删除（含全部内容）" : "彻底删除（含子项）"}>
            <button
              className="ln-list-item__action ln-list-item__action--warning"
              aria-label={isRoot ? "彻底删除（含全部内容）" : "彻底删除（含子项）"}
              onClick={(event) => { event.stopPropagation(); onPurge(item.id); }}
            >
              <Trash size={14} />
            </button>
          </Tooltip>
        </span>
      </div>
      {open && children.length > 0 && (
        <div className="trash-tree-children">
          {children.map((child) => (
            <TrashTreeRow key={child.id} item={child} items={items} selectedId={selectedId}
              trashAutoPurgeDays={trashAutoPurgeDays}
              onSelect={onSelect} onRestore={onRestore} onPurge={onPurge} />
          ))}
        </div>
      )}
    </div>
  );
}

export function TrashPanel({ open, embed = false, onClose, onChanged, onRestored }: {
  open: boolean;
  /** 成页嵌入工作区（空间形态）：布局与弹窗一致，只去掉遮罩/拖拽壳。 */
  embed?: boolean;
  onClose: () => void;
  /** 彻底删除/清空后通知外部清理与文档关联的本地草稿。 */
  onChanged?: () => void;
  /** 恢复/删除后通知外部刷新树 */
  /** 只读原因（本次恢复的条目 id）；清空回收站时可不传（表示批量恢复）。 */
  onRestored: (restoredId?: string, warnings?: string[]) => void;
}) {
  const [tab, setTab] = useState<"docs" | "quick">("docs");
  const [items, setItems] = useState<TrashItem[]>([]);
  const [quickItems, setQuickItems] = useState<QuickNoteTrashItem[]>([]);
  /** hint = 不可预览时的可操作说明（task-89：目录 / 缺正文引用 / 正文文件不在本机，绝不留空白占位）。 */
  const [selected, setSelected] = useState<{ id: string; title: string; noteId: string | null; html: string; kind?: NoteKind; hint?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 恢复后的资源告警（恢复成功但有的资源没拉回来）——内联提示：回收站空间里状态栏是隐藏的，
   *  走全局 notice 会看不见（261006 实测）。 */
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);
  // 回收站预览资源补拉中的加载态（大文档首次预览需从云端补缺失资源）
  const [previewing, setPreviewing] = useState(false);
  // C1：回收站自动过期配置（trashAutoPurgeDays；0=关闭不显示倒计时/提示条）
  const [trashAutoPurgeDays, setTrashAutoPurgeDays] = useState<number | null>(null);
  const floating = useFloatingDialog({ id: "trash", initialSize: { w: 1000, h: 640 }, minSize: { w: 740, h: 460 } });
  /** 确认浮层（DT-02）：替代 window.confirm；弹窗与成页共用同一份 body，所以渲染在 body 里。 */
  const { confirm, confirmElement } = useConfirm();
  const docsVersionRef = useRef(createRequestVersion());
  const previewVersionRef = useRef(createRequestVersion());
  const quickVersionRef = useRef(createRequestVersion());

  const refresh = async () => {
    const version = docsVersionRef.current.next();
    setLoading(true);
    setError(null);
    try {
      const nextItems = await native.listTrash();
      if (docsVersionRef.current.isCurrent(version)) setItems(nextItems);
    } catch (e) {
      if (docsVersionRef.current.isCurrent(version)) setError(getNativeErrorMessage(e));
    } finally {
      if (docsVersionRef.current.isCurrent(version)) setLoading(false);
    }
  };

  const refreshQuick = async () => {
    const version = quickVersionRef.current.next();
    try {
      const nextItems = await native.listQuickNoteTrash();
      if (quickVersionRef.current.isCurrent(version)) setQuickItems(nextItems);
    } catch (e) {
      if (quickVersionRef.current.isCurrent(version)) setError(getNativeErrorMessage(e));
    }
  };

  useEffect(() => {
    docsVersionRef.current.invalidate();
    quickVersionRef.current.invalidate();
    if (open) {
      void refresh();
      void refreshQuick();
      void native.getS3GcSettings().then((s) => setTrashAutoPurgeDays(s.trashAutoPurgeDays)).catch(() => setTrashAutoPurgeDays(null));
    }
    return () => {
      docsVersionRef.current.invalidate();
      quickVersionRef.current.invalidate();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !floating.interactionRef.current) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, floating.interactionRef]);

  const preview = async (item: TrashItem) => {
    const title = trashItemTitle(item);
    const blocked = trashPreviewHint(item);
    if (blocked) { setSelected({ id: item.id, title, noteId: null, html: "", hint: blocked }); return; }
    const noteFileId = item.noteFileId;
    if (!noteFileId) return; // trashPreviewHint 已挡掉空引用，这里只为收窄类型
    const version = previewVersionRef.current.next();
    setSelected(null); // 清空旧预览（销毁旧 viewer），避免加载期间显示上一篇内容
    setPreviewing(true);
    try {
      // 回收站惰性下载补偿：预览前按需补拉该笔记本地缺失的资源（best-effort，失败仍显示本地已有内容）。
      await native.ensureTrashNoteAssets(noteFileId).catch((error) => reportNativeActionError("预览回收站附件", error));
      const doc = await native.readNote(noteFileId);
      if (!previewVersionRef.current.isCurrent(version)) return;
      // 正文文件被手动删除（readNote 不抛错，回 bodyMissing + 空正文）：不挂空 viewer，给可操作说明。
      if (doc.bodyMissing) { setSelected({ id: item.id, title, noteId: null, html: "", hint: TRASH_BODY_MISSING_HINT }); return; }
      setSelected({ id: item.id, title, noteId: noteFileId, html: doc.content, kind: (doc.kind ?? "doc") as NoteKind });
    } catch (e) {
      if (!previewVersionRef.current.isCurrent(version)) return;
      setSelected({ id: item.id, title, noteId: null, html: "", hint: "读取正文失败，无法预览；可稍后重试，或先恢复该文档再打开。" });
      setError(getNativeErrorMessage(e));
    } finally {
      if (previewVersionRef.current.isCurrent(version)) setPreviewing(false);
    }
  };

  // 选中文档 → 文档只读预览（<NoteDocPreview>：与标签空间/历史面板/文档属性同一实现，同一排版与字号）。
  // ⚠️ 只给 **doc** 挂：表格/多维表/画板的正文是内部 JSON，塞给 doc viewer 会原样吐出 JSON
  //（用户 261006 报"多维表预览又坏了"）⇒ 其余的走 <HistorySnapshotPreview>（与历史面板同一实现）。

  /**
   * 选中小记 → 与文档**同一条**只读预览链（NoteDocPreview，policyKey="trash"；261124 用户点单）。
   * 回收站小记的行已离开 quick_notes ⇒ 读口走专用 `readTrashQuickNote`（墓碑 + 软删保留的正文文件，
   * 只读、零状态变化）；正文是内核 Lake 形态，交给同一个 viewer 渲染（图片走本地资产服务原图）。
   */
  const previewQuick = async (item: QuickNoteTrashItem) => {
    const version = previewVersionRef.current.next();
    setSelected(null); // 与文档预览同语义：销毁旧 viewer，加载期间不显示上一篇内容
    setPreviewing(true);
    try {
      const doc = await native.readTrashQuickNote(item.id);
      if (!previewVersionRef.current.isCurrent(version)) return;
      setSelected({ id: doc.id, title: QUICK_TRASH_TITLE, noteId: doc.id, html: doc.content.body, kind: "doc" });
    } catch (e) {
      if (!previewVersionRef.current.isCurrent(version)) return;
      setSelected({ id: item.id, title: QUICK_TRASH_TITLE, noteId: null, html: "", hint: "读取小记失败，无法预览；可稍后重试，或先恢复这条小记再查看。" });
      setError(getNativeErrorMessage(e));
    } finally {
      if (previewVersionRef.current.isCurrent(version)) setPreviewing(false);
    }
  };

  const restoreQuick = async (id: string) => {
    try {
      await native.restoreQuickNote(id);
      // 条目已离开回收站：撤销在途预览并收掉右侧预览（与文档恢复同口径）。
      previewVersionRef.current.invalidate();
      setPreviewing(false);
      if (selected?.id === id) setSelected(null);
      await refreshQuick();
    }
    catch (e) { setError(getNativeErrorMessage(e)); }
  };
  const purgeQuick = async (id: string) => {
    if (!(await confirm({
      title: "彻底删除这条小记？",
      body: "本机与云端的正文会立即删除且无法恢复（小记不备份）；其他设备保留的可恢复副本会在它们下次处理时一并清除。",
      confirmText: "彻底删除",
      danger: true,
    }))) return;
    try {
      await native.purgeQuickNote(id);
      previewVersionRef.current.invalidate();
      setPreviewing(false);
      if (selected?.id === id) setSelected(null);
      await refreshQuick();
    }
    catch (e) { setError(getNativeErrorMessage(e)); }
  };

  const restore = async (id: string) => {
    const item = items.find((it) => it.id === id);
    const label = item?.title || "该文档";
    if (!(await confirm({
      title: `恢复「${label}」？`,
      body: "将把该文档及其全部内容恢复到原位置。",
      confirmText: "恢复",
    }))) return;
    try {
      const res = await native.restoreTrash(id);
      // 261124：恢复必须**如实报落点**——原位置不可用时曾静默回落默认笔记本，用户按原位找不到 ⇒ 「恢复后消失」。
      const landing = res?.fellBack
        ? `已恢复到「${res.parentTitle || "默认笔记本"}」：原位置不可用（原父信息丢失），可手动移回。`
        : res?.parentTitle
          ? `已恢复到「${res.parentTitle}」。`
          : "已恢复。";
      setSelected(null);
      await refresh();
      onRestored(id);
      // 261006 B 方案：恢复**不等网络**（立刻可见）。缺失资源在后台补拉，先给说明、再按回执更新。
      setRestoreNotice(landing + " 正在从 S3 拉取缺失数据…");
      void native.ensureTrashNoteAssets(id)
        .then(({ warnings, skipped }) => {
          if (skipped) setRestoreNotice(landing + " " + (cloudStateHint(skipped) ?? "云同步未启用：按纯本地空间处理。"));
          else if (warnings.length > 0) setRestoreNotice(`${landing} 但有 ${warnings.length} 个资源未能下载（可能云端也没有）：附件/图片会显示为空，下次同步会自动重试。`);
          else setRestoreNotice(landing);
        })
        .catch(() => setRestoreNotice(landing + " 资源补拉失败（已保留恢复），下次同步会自动重试。"));
    } catch (e) {
      setError(getNativeErrorMessage(e));
    }
  };

  const purge = async (id: string) => {
    const item = items.find((it) => it.id === id);
    const isRoot = !item?.parentId || !items.some((it) => it.id === item.parentId);
    const label = item?.title || "该节点";
    const hint = isRoot ? `「${label}」及其全部内容` : `「${label}」及其子项`;
    if (!(await confirm({
      title: `彻底删除${hint}？`,
      body: "彻底删除后无法恢复：本机与云端的正文、资源会立即删除，文档历史快照也会一并清除。其他设备保留的可恢复副本会在它们下次处理时清除。",
      confirmText: "彻底删除",
      danger: true,
    }))) return;
    try {
      await native.purgeTrash(id);
      if (selected?.id === id) setSelected(null);
      await refresh();
      onChanged?.();
    } catch (e) {
      setError(getNativeErrorMessage(e));
    }
  };

  const empty = async () => {
    if (items.length === 0) return;
    if (!(await confirm({
      title: "清空回收站？",
      body: `将彻底删除 ${buildTrashTree(items).length} 项：本机与云端的正文、资源会立即删除，文档历史快照也会一并清除，且无法恢复。其他设备保留的可恢复副本会在它们下次处理时清除。此操作不可撤销。`,
      confirmText: "清空回收站",
      danger: true,
    }))) return;
    try {
      await native.emptyTrash();
      setSelected(null);
      await refresh();
      onChanged?.();
      onRestored();
    } catch (e) {
      setError(getNativeErrorMessage(e));
    }
  };

  const roots = useMemo(() => buildTrashTree(items), [items]);
  const canPreview = !!selected?.noteId;

  /**
   * 切页签 = 换一列数据（文档 / 小记共用右侧预览区）：必须撤销在途预览并清空选中，
   * 否则文档的预览会留在小记页签里（或反过来），选中态也跨页签错位。
   */
  const switchTab = (next: "docs" | "quick") => {
    if (next === tab) return;
    previewVersionRef.current.invalidate();
    setPreviewing(false);
    setSelected(null);
    setTab(next);
  };

  if (!open) return null;

  /** 主体（弹窗 / 成页共用；布局不改） */
  const body = (
    <>
      <header className={embed ? "trash-space-header" : "floating-dialog-header"} {...(embed ? {} : { onPointerDown: floating.startDrag })}>
        <div className="panel-title">
          <Trash size={16} />
          <h2>回收站</h2>
        </div>
        <div className="panel-actions">
          {items.length > 0 && (
            <button className="ln-btn ln-btn--secondary ln-btn--danger-text" onClick={() => void empty()}>
              <Trash size={14} /> 清空
            </button>
          )}
          {!embed && (
            <button className="ln-close" onClick={onClose} aria-label="关闭"><X size={16} /></button>
          )}
        </div>
      </header>
      {/* 页签走 kit 层原语（.ln-tabs：墨线 + 计数徽标） */}
      <div className="ln-tabs trash-panel-tabs">
        <div className="ln-tabs__track" role="tablist" aria-label="回收站">
          <button type="button" role="tab" aria-selected={tab === "docs"} className={`ln-tabs__item${tab === "docs" ? " is-active" : ""}`} onClick={() => switchTab("docs")}>
            文档<span className="ln-tabs__count">{items.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === "quick"} className={`ln-tabs__item${tab === "quick" ? " is-active" : ""}`} onClick={() => switchTab("quick")}>
            小记<span className="ln-tabs__count">{quickItems.length}</span>
          </button>
        </div>
      </div>
      <p className="trash-panel-hint">回收站会随云同步到所有设备。被删文档下的分组和文档会一起显示（可展开），恢复时整棵恢复，子项也可单独彻底删除。</p>
      {trashAutoPurgeDays != null && trashAutoPurgeDays > 0 && tab === "docs" && items.some((it) => {
        const d = it.deletedAt ? trashDaysUntilPurge(it.deletedAt, trashAutoPurgeDays) : null;
        return d != null && d <= 7;
      }) && (
        <p className="trash-panel-notice">
          开启自动过期（{trashAutoPurgeDays} 天）：部分条目将在 7 天内自动彻底删除（含云端）。需要保留请在到期前恢复。
        </p>
      )}
      {restoreNotice && (
        <p className="trash-panel-notice" role="status">{restoreNotice}</p>
      )}
      {error && <div className="trash-error">{error}</div>}
      {/* 左列 = 当前页签的数据（文档树 / 小记行），右列 = 共用预览区：小记与文档走**同一条**预览链（261124 用户点单）。 */}
      <SplitPane ariaLabel="调整回收站列表宽度" storageKey="trash" minRight={280}>
        <div className="history-list ln-list-panel ln-list-panel--background history-list-left">
          {tab === "docs" ? (
            <>
              {loading && <div className="ln-empty">加载中…</div>}
              {!loading && items.length === 0 && <div className="ln-empty">回收站是空的</div>}
              {!loading && roots.map((item) => (
                <TrashTreeRow key={item.id} item={item} items={items} selectedId={selected?.id ?? null}
                  trashAutoPurgeDays={trashAutoPurgeDays}
                  onSelect={(it) => void preview(it)} onRestore={(id) => void restore(id)} onPurge={(id) => void purge(id)} />
              ))}
            </>
          ) : quickItems.length === 0 ? (
            <div className="ln-empty">回收站是空的</div>
          ) : (
            // 小记行 = 文档行同一套结构与类（包 .trash-tree-node ⇒ 文本保底宽 / 徽标让位 / 按钮复位 /
            // 整行可点 / 动作浮层这些 task-89 与 task-105 的规则原样复用，不写第二份行样式）。
            quickItems.map((item) => {
              const meta = formatTrashTime(item.deletedAt);
              return (
                <div className="trash-tree-node" key={item.id}>
                  <div
                    className={`ln-list-item ln-row2 trash-row${selected?.id === item.id ? " ln-list-item--focus is-selected" : ""}`}
                    role="group"
                    aria-label={meta ? `${QUICK_TRASH_TITLE}，${meta}` : QUICK_TRASH_TITLE}
                    onClick={() => void previewQuick(item)}
                  >
                    <span className="ln-list-item__graphic"><File size={14} /></span>
                    {/* 文本区 = 独立原生按键（与文档行同语义：Enter/空格/读屏点击走浏览器默认路径）。 */}
                    <Tooltip label="点击预览内容">
                      <button
                        type="button"
                        className="ln-list-item__text ln-row2__main ln-ellipsis trash-row-text"
                        aria-current={selected?.id === item.id ? "true" : undefined}
                        aria-label={`预览「${QUICK_TRASH_TITLE}」`}
                        onClick={(event) => { event.stopPropagation(); void previewQuick(item); }}
                      >
                        <span className="ln-row2__title">{QUICK_TRASH_TITLE}</span>
                        {meta ? <span className="ln-row2__meta">{meta}</span> : null}
                      </button>
                    </Tooltip>
                    {item.cloudDeleted && <span className="badge badge--warn" title="云端已彻底删除，本机仅保留这份可恢复副本；恢复后会重新上传">云端已删除（仅本地）</span>}
                    <span className="ln-spacer" />
                    <span className="trash-row-actions">
                      <Tooltip label="恢复"><button className="ln-list-item__action" aria-label="恢复" onClick={(event) => { event.stopPropagation(); void restoreQuick(item.id); }}><RotateCcw size={14} /></button></Tooltip>
                      <Tooltip label="彻底删除"><button className="ln-list-item__action ln-list-item__action--warning" aria-label="彻底删除" onClick={(event) => { event.stopPropagation(); void purgeQuick(item.id); }}><Trash size={14} /></button></Tooltip>
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
        <div className="history-preview-inline trash-preview">
          {previewing ? (
            <div className="ln-empty">正在加载资源…</div>
          ) : selected ? (
            <>
              <div className="history-preview-inline-title">{selected.title}</div>
              {canPreview ? (
                selected.kind && selected.kind !== "doc" ? (
                  <HistorySnapshotPreview kind={selected.kind} noteId={selected.noteId ?? ""} body={selected.html} snapshotId={selected.id} />
                ) : (
                  <NoteDocPreview noteId={selected.noteId ?? ""} body={selected.html} className="trash-preview-viewer" policyKey="trash" onError={setError} />
                )
              ) : (
                <div className="ln-empty" role="status">{selected.hint ?? "该节点无可预览内容（目录或正文已删）"}</div>
              )}
            </>
          ) : (
            <div className="ln-empty">{tab === "docs" ? "选择左侧文档查看内容" : "选择左侧小记查看内容"}</div>
          )}
        </div>
      </SplitPane>
      {!embed && <DialogResizeHandles onResize={floating.startResize} />}
      {confirmElement}
    </>
  );

  if (embed) {
    // 成页空间（对齐小记 quick-notes-pane）：**不要**挂 floating-dialog（那是弹窗壳）
    return (
      <section className="trash-space-pane" role="region" aria-label="回收站">
        {body}
      </section>
    );
  }

  return (
    <Dialog
      open
      onDismiss={() => { if (!floating.interactionRef.current) onClose(); }}
      label="回收站"
      surfaceClassName="floating-dialog trash-panel"
      style={floating.panelStyle}
      surfaceRef={floating.panelRef}
    >
      {body}
    </Dialog>
  );
}
