/**
 * 历史快照面板（对话框）：单文档历史列表、快照预览、恢复、删除快照、当前快照标定
 * （core/historyCurrent.pickCurrentHistorySnapshotId）。
 *
 * 边界（不做什么）：恢复历史 = 只写回内容、**不改生命周期**（不动 trashed_at/parent_id，AGENTS §3#24；
 * 桌面落点 noteContentRepository.restoreHistory、移动 saveRestoredSnapshot）；快照生成/保护期不在本文件
 * （Store 历史域）；小记**没有历史快照**（恢复走云端镜像/搜索索引全文缓存，AGENTS §4 缺正文条目）。
 * 单一来源指针：资产显示 URL = core/assetUrl + lib/assetPort（token 口径）；文件类型 = core/assetNaming.fileKindOf；
 * 预览分包与 MultiTabEditor/HistorySnapshotPreview 共用同一份动态 import（prefetchPreviewChunk）；
 * 浮层 = Overlay(Dialog)、确认 = useConfirm。
 */

import { useEffect, useRef, useState } from "react";
import { Dialog } from "../ui/Overlay";
import { Tooltip } from "../ui/Tooltip";
import { Camera, Clock, File, History, RotateCcw, Trash, X } from "lucide-react";
import { native } from "../../lib/native";
import { createRequestVersion } from "../../core/requestVersion";
import { useFloatingDialog } from "../hooks/useFloatingDialog";
import { useConfirm } from "../../hooks/useConfirm";
import { DialogResizeHandles } from "../ui/DialogResizeHandles";
import { SplitPane } from "../ui/SplitPane";
import { getNativeErrorMessage } from "../../lib/nativeErrors";
import { localAssetHttpUrl, withAssetWidth } from "../../core/assetUrl";
import { ASSET_PORT, withAssetAccessToken } from "../../lib/assetPort";
import { fileKindOf } from "../../core/assetNaming";
import { HistorySnapshotPreview } from "./HistorySnapshotPreview";
import { NoteDocPreview } from "./NoteDocPreview";
import type { NoteKind } from "../../core/noteKind";
import { formatDateTime } from "../../core/dateFormat";
import { pickCurrentHistorySnapshotId } from "../../core/historyCurrent";

export interface HistoryItem {
  id: number; createdAt: string; size: number; contentHash: string; refCount: number; filePath: string; protectedUntil: string | null;
  kind: NoteKind;
}

/**
 * 预热预览分包：与 MultiTabEditor / HistorySnapshotPreview 共用同一份动态 import
 * ⇒ 第一次点快照不再等分包加载（第二次起本来就有缓存）。
 */
function prefetchPreviewChunk(kind: NoteKind): void {
  if (kind === "usheet") void import("../../features/usheet/UniverSheetEditor");
  else if (kind === "bitable") void import("../../features/bitable/BitableEditor");
  else if (kind === "board") void import("../../features/board/BoardEditor");
}
export interface NoteOrphan {
  filename: string; size: number; mimeType: string; protectedByHistory: boolean;
}

type Tab = "history" | "orphans";

/** 文档历史 + 文档孤儿文件（两 tab）。
 * 顺序（用户强调）：默认先展示历史 tab；删历史快照后立即重算孤儿列表（避免漏删）。
 * 图片口径：正文/历史快照 viewer = 原图；孤儿文件图片预览 = ?w=1024 缩略档。 */
export function HistoryPanel({ open, noteId, onClose, onRestored }: {
  open: boolean;
  noteId: string | null;
  onClose: () => void;
  onRestored: (noteId: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("history");
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [orphans, setOrphans] = useState<NoteOrphan[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orphanSel, setOrphanSel] = useState<string | null>(null);
  const [orphanLoading, setOrphanLoading] = useState(false);
  const [orphanPv, setOrphanPv] = useState<{
    title: string;
    text?: string;
    /** 图片预览：走资源服务 ?w=1024 缩略档（不是原图、不是 base64 data URL）。 */
    imageSrc?: string;
    /** onError 只回落原图一次；原图也失败 → text 占位。 */
    imageOriginal?: string;
    size?: number;
  } | null>(null);
  const [inline, setInline] = useState<{ id: number; title: string; kind: NoteKind; html: string; size?: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** 当前正文（已落盘那份）的 hash：用来标出"与当前版本一致"的快照。 */
  const [currentHash, setCurrentHash] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !noteId) {
      setCurrentHash(null);
      return;
    }
    let alive = true;
    native.getNoteInfo(noteId)
      .then((info) => { if (alive) setCurrentHash(info.contentHash || null); })
      .catch(() => { if (alive) setCurrentHash(null); });
    return () => { alive = false; };
  }, [open, noteId]);

  /** ↑/↓ 切换快照（连续比对版本时少点很多次）。只改列表自己的 scrollTop —— 不用 scrollIntoView（它会滚所有祖先）。 */
  const moveSelection = (delta: number) => {
    if (history.length === 0) return;
    const index = inline ? history.findIndex((h) => h.id === inline.id) : -1;
    const next = index < 0
      ? (delta > 0 ? 0 : history.length - 1)
      : Math.min(history.length - 1, Math.max(0, index + delta));
    const target = history[next];
    if (!target) return;
    void previewHistoryInline(target);
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-history-id="${target.id}"]`);
    if (!list || !row) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top < listRect.top) list.scrollTop -= listRect.top - rowRect.top;
    else if (rowRect.bottom > listRect.bottom) list.scrollTop += rowRect.bottom - listRect.bottom;
  };
  const floating = useFloatingDialog({ id: "history", initialSize: { w: 900, h: 640 }, minSize: { w: 680, h: 440 } });
  /** 确认浮层（DT-02）：替代 window.confirm（恢复历史版本会覆盖当前正文）。 */
  const { confirm, confirmElement } = useConfirm();
  const dataVersionRef = useRef(createRequestVersion());
  const previewVersionRef = useRef(createRequestVersion());

  const refreshHistory = async () => {
    if (!noteId) return;
    const version = dataVersionRef.current.next();
    setLoading(true);
    setError(null);
    try {
      const nextHistory = await native.listNoteHistory(noteId);
      if (dataVersionRef.current.isCurrent(version)) setHistory(nextHistory);
      // 预热预览分包（同一篇文档的所有快照同类型）：第一次点快照不再等动态 import
      prefetchPreviewChunk(nextHistory[0]?.kind ?? "doc");
    } catch (e) {
      if (dataVersionRef.current.isCurrent(version)) setError(getNativeErrorMessage(e));
    } finally {
      if (dataVersionRef.current.isCurrent(version)) setLoading(false);
    }
  };

  const refreshOrphans = async () => {
    if (!noteId) return;
    const version = dataVersionRef.current.next();
    setLoading(true);
    setError(null);
    try {
      const nextOrphans = await native.listNoteOrphans(noteId);
      if (dataVersionRef.current.isCurrent(version)) setOrphans(nextOrphans);
    } catch (e) {
      if (dataVersionRef.current.isCurrent(version)) setError(getNativeErrorMessage(e));
    } finally {
      if (dataVersionRef.current.isCurrent(version)) setLoading(false);
    }
  };

  // 打开时先刷新历史（默认 tab）；孤儿在切到孤儿 tab 时刷新。
  // 验收 #2：切换 note / 重新打开时必须清空上次的列表与预览状态（inline/preview），
  // 否则弹窗残留上一次内容（"快照弹窗不清理、还弹出上一次的内容"）。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !floating.interactionRef.current) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, floating.interactionRef]);

  useEffect(() => {
    // 切换文档、关闭弹窗或重新打开时，之前的列表/预览请求都不得再提交。
    dataVersionRef.current.invalidate();
    previewVersionRef.current.invalidate();
    if (open && noteId) {
      setTab("history");
      setHistory([]);
      setOrphans([]);
      setInline(null);
      setOrphanPv(null);
      setOrphanSel(null);
      setOrphanLoading(false);
      setError(null);
      void refreshHistory();
    }
    return () => {
      dataVersionRef.current.invalidate();
      previewVersionRef.current.invalidate();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, noteId]);

  const createSnapshot = async () => {
    if (!noteId) return;
    try {
      // 261106 定稿：手动创建也走同一去重口径（同 note 同内容 hash 永远不重复留档），不再传 force。
      const sid = await native.createHistorySnapshot(noteId);
      if (sid === null) setError("当前内容已有历史快照（同内容不重复留档）");
      await refreshHistory();
    } catch (e) {
      setError(getNativeErrorMessage(e));
    }
  };

  const restore = async (historyId: number) => {
    if (!(await confirm({
      title: "恢复这个历史版本？",
      body: "会覆盖当前内容（含只读/锁定文档）；当前版本会先存入历史快照。",
      confirmText: "恢复",
    }))) return;
    try {
      await native.restoreHistory(historyId);
      await refreshHistory();
      if (noteId) onRestored(noteId);
    } catch (e) {
      setError(getNativeErrorMessage(e));
    }
  };

  const removeHistory = async (historyId: number) => {
    try {
      await native.deleteHistory(historyId);
      await refreshHistory();
      // 顺序：删历史后立即重算孤儿（被删快照解除引用的资源此刻进入孤儿列表）
      await refreshOrphans();
    } catch (e) {
      setError(getNativeErrorMessage(e));
    }
  };

  const switchTab = (next: Tab) => {
    setTab(next);
    if (next === "orphans") void refreshOrphans();
  };

  const cleanOrphan = async (filename?: string) => {
    if (!noteId) return;
    try {
      await native.cleanNoteOrphans(noteId, filename ? [filename] : undefined);
      await refreshOrphans();
    } catch (e) {
      setError(getNativeErrorMessage(e));
    }
  };

  /** 快照时间直连 core/dateFormat（D-12 删 lib/formatTime 转发壳）：不可解析时间回空串（与旧转发壳同口径）。 */
  const historyTime = (value: string): string => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : formatDateTime(date, true);
  };

  const previewHistoryInline = async (h: HistoryItem) => {
    const version = previewVersionRef.current.next();
    try {
      const r = await native.previewHistorySnapshot(h.id);
      if (!previewVersionRef.current.isCurrent(version)) return;
      if (r) setInline({ id: h.id, title: historyTime(h.createdAt), kind: r.kind, html: r.html, size: h.size });
      else setError("快照预览失败（文件可能已删除）");
    } catch (e) {
      if (previewVersionRef.current.isCurrent(version)) setError(getNativeErrorMessage(e));
    }
  };

  // doc 快照：<NoteDocPreview>（只读 Lake viewer，同一实例复用，切快照只 setDocument；
  // 与回收站/标签空间/文档属性同一排版）；sheet/bitable/board 的正文是内部 JSON
  // ⇒ 由 <HistorySnapshotPreview> 挂只读编辑器预览。

  /** 预览孤儿文件：与设置-资源同口径 —— 不清空上一张已解码的图，新图解码完再替换，
   *  否则预览区会先塌成提示文本再撑开（实测跳动 190px 量级 = 用户看到的"闪一下"）。 */
  const previewOrphanFile = async (o: NoteOrphan) => {
    if (!noteId) return;
    const version = previewVersionRef.current.next();
    setOrphanSel(o.filename);
    setOrphanLoading(true);
    try {
      // 图片：直接拼资源服务缩略图 URL（1024 档），不读原图字节、不走 IPC/base64。
      // 正文/历史正文预览仍走 NoteDocPreview / Lake 内核原图，这里只是孤儿文件预览。
      if (o.mimeType.startsWith("image/") || fileKindOf(o.filename) === "image") {
        const width1024 = 1024;
        const base = localAssetHttpUrl(noteId, o.filename, { port: ASSET_PORT });
        const imageSrc = withAssetAccessToken(withAssetWidth(base, width1024));
        const imageOriginal = withAssetAccessToken(base);
        const img = new Image();
        img.src = imageSrc;
        try { await img.decode(); } catch { /* 解码失败交给 <img> 自己表现 */ }
        if (!previewVersionRef.current.isCurrent(version)) return;
        setOrphanPv({ title: o.filename, imageSrc, imageOriginal, size: o.size });
        setOrphanLoading(false);
        return;
      }
      const r = await native.previewNoteOrphan(noteId, o.filename);
      if (!previewVersionRef.current.isCurrent(version)) return;
      if (!r) { setError("文件预览失败（文件可能已删除）"); setOrphanLoading(false); return; }
      setOrphanPv({ title: o.filename, text: r.data, size: r.size });
      setOrphanLoading(false);
    } catch (e) {
      if (previewVersionRef.current.isCurrent(version)) { setError(getNativeErrorMessage(e)); setOrphanLoading(false); }
    }
  };

  const cleanable = orphans.filter((o) => !o.protectedByHistory).length;
  // 「当前」只标一条：正文已落盘 hash 对应的**最新**快照（同 hash 存量重复行只标最新那条）。
  const currentSnapshotId = pickCurrentHistorySnapshotId(history, currentHash);

  if (!open || !noteId) return null;
  return (
    <Dialog
      open
      onDismiss={() => { if (!floating.interactionRef.current) onClose(); }}
      label="历史版本"
      surfaceClassName="floating-dialog history-panel"
      style={floating.panelStyle}
      surfaceRef={floating.panelRef}
    >
        <header className="floating-dialog-header" onPointerDown={floating.startDrag}>
          <div className="panel-title">
            <History size={16} />
            <h2>历史版本</h2>
          </div>
          <button className="ln-close" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </header>
        {/* 页签走 kit 层原语（.ln-tabs：墨线 + 计数徽标） */}
        <div className="ln-tabs history-panel-tabs">
          <div className="ln-tabs__track" role="tablist" aria-label="历史版本">
            <button type="button" role="tab" aria-selected={tab === "history"} className={`ln-tabs__item${tab === "history" ? " is-active" : ""}`} onClick={() => switchTab("history")}>
              <Clock size={14} /> 文档历史<span className="ln-tabs__count">{history.length}</span>
            </button>
            <button type="button" role="tab" aria-selected={tab === "orphans"} className={`ln-tabs__item${tab === "orphans" ? " is-active" : ""}`} onClick={() => switchTab("orphans")}>
              <Trash size={14} /> 未引用文件<span className="ln-tabs__count">{orphans.length}</span>
            </button>
          </div>
          {/* 261106 用户验收：动作回到页签行右侧（不是标题栏），与页签文字垂直居中；
              几何由 kit 原语 `.ln-tabs__action`（align-self:center + 次级按钮高度）统一。 */}
          {tab === "history" && (
            <Tooltip label="手动创建快照"><button className="ln-btn ln-btn--secondary ln-tabs__action" onClick={() => void createSnapshot()}>
              <Camera size={14} /> 创建快照
            </button></Tooltip>
          )}
        </div>
        <p className="history-hint">
          {tab === "history" ? "历史快照保存在本地，不参与同步。恢复前会自动保存当前版本。" : "未引用的资源文件（被历史引用的受保护，不会误删）。"}
        </p>
        {error && <div className="history-error">{error}</div>}
        {tab === "orphans" && orphans.length > 0 && (
          <div className="ln-toolbar history-panel-toolbar">
            <span className="ln-toolbar__info">共 {orphans.length} 个，可清理 {cleanable}，受历史保护 {orphans.length - cleanable}</span>
            <button className="ln-btn ln-btn--secondary ln-btn--danger-text" onClick={() => void cleanOrphan()} disabled={cleanable === 0}>
              清理全部可清（{cleanable} 个）
            </button>
          </div>
        )}
        <SplitPane ariaLabel="调整历史列表宽度" storageKey="history" minRight={280}>
          <div
            className="history-list ln-list-panel ln-list-panel--background history-list-left"
            ref={listRef}
            tabIndex={0}
            aria-label="历史快照列表（可用 ↑/↓ 切换）"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") { event.preventDefault(); moveSelection(1); }
              else if (event.key === "ArrowUp") { event.preventDefault(); moveSelection(-1); }
              // 261115 A10：行内的「点标题预览」原本只有鼠标能触发（span onClick）。
              // 列表本身是单一 tab 停点（↑/↓ 选择），所以 Enter/Space 就地点当前选中行，
              // 不把成百上千行都变成 tab 停点。
              else if (event.key === "Enter" || event.key === " ") {
                const focused = listRef.current?.querySelector<HTMLElement>(".ln-list-item--focus .ln-list-item__text");
                if (focused) { event.preventDefault(); focused.click(); }
              }
            }}
          >
            {loading && <div className="ln-empty">加载中…</div>}
            {!loading && tab === "history" && history.length === 0 && <div className="ln-empty">暂无历史快照</div>}
            {!loading && tab === "orphans" && orphans.length === 0 && <div className="ln-empty">没有未引用文件</div>}
            {!loading && tab === "history" && history.map((h) => {
              const protectedUntil = h.protectedUntil && Date.parse(h.protectedUntil) > Date.now() ? Date.parse(h.protectedUntil as string) : null;
              const label = historyTime(h.createdAt);
              return (
                <div key={h.id} data-history-id={h.id} className={`ln-list-item ln-list-item--hide-action ln-row2${inline?.title === label ? " ln-list-item--focus" : ""}`}>
                  <span className="ln-list-item__graphic"><Clock size={14} /></span>
                  <Tooltip label="点击预览快照">
                    <div className="ln-list-item__text ln-row2__main" aria-label={`预览快照：${label}`} onClick={() => void previewHistoryInline(h)}>
                      <span className="ln-row2__title">{label}</span>
                      <span className="ln-row2__meta">{(h.size / 1024).toFixed(1)} KB，{h.refCount} 个资源，{h.contentHash.slice(0, 8)}</span>
                    </div>
                  </Tooltip>
                  {h.id === currentSnapshotId && (
                    <span className="badge badge--accent" title="正文与当前已保存版本一致（同内容只标最新一条）">当前</span>
                  )}
                  {protectedUntil !== null && (
                    <span className="badge badge--warn" title="被远端覆盖时自动保留，保护期内不被自动清理（可手动删除）">
                      快照保留，剩余 {Math.max(1, Math.ceil((protectedUntil - Date.now()) / (24 * 3600 * 1000)))} 天
                    </span>
                  )}
                  <span className="ln-spacer" />
                  <Tooltip label="恢复此版本"><button className="ln-list-item__action" aria-label="恢复此版本" onClick={() => void restore(h.id)}><RotateCcw size={14} /></button></Tooltip>
                  <Tooltip label="删除快照"><button className="ln-list-item__action ln-list-item__action--warning" aria-label="删除快照" onClick={() => void removeHistory(h.id)}><Trash size={14} /></button></Tooltip>
                </div>
              );
            })}
            {!loading && tab === "orphans" && orphans.map((o) => (
              <div key={o.filename} className={`ln-list-item ln-list-item--hide-action${orphanSel === o.filename ? " ln-list-item--focus" : ""}`}>
                <span className="ln-list-item__graphic"><File size={14} /></span>
                <Tooltip label="点击预览文件"><span className="ln-list-item__text ln-ellipsis" aria-label={`预览文件 ${o.filename}`} onClick={() => void previewOrphanFile(o)}>{o.filename}</span></Tooltip>
                {o.protectedByHistory && <span className="badge badge--warn">历史保护</span>}
                <span className="ln-list-item__meta">{(o.size / 1024).toFixed(1)} KB</span>
                <span className="ln-spacer" />
                {!o.protectedByHistory && (
                  <Tooltip label="清理该文件"><button className="ln-list-item__action ln-list-item__action--warning" aria-label="清理该文件" onClick={() => void cleanOrphan(o.filename)}><Trash size={14} /></button></Tooltip>
                )}
              </div>
            ))}
          </div>
          <div className="history-preview-inline">
            {tab === "history" ? (
              inline ? (
                <>
                  <div className="history-preview-inline-title">{inline.title}{inline.size !== undefined ? `，${(inline.size / 1024).toFixed(1)} KB` : ""}</div>
                  {inline.kind === "doc"
                    ? <NoteDocPreview noteId={noteId} body={inline.html} className="history-preview-viewer" policyKey="history" onError={(message) => setError(message || "快照预览失败")} />
                    : <HistorySnapshotPreview kind={inline.kind} noteId={noteId} body={inline.html} snapshotId={inline.id} />}
                </>
              ) : (
                <div className="ln-empty">选择左侧快照查看内容</div>
              )
            ) : orphanPv ? (
              <>
                <div className="history-preview-inline-title">
                  {orphanSel ?? orphanPv.title}{orphanPv.size !== undefined ? `，${(orphanPv.size / 1024).toFixed(1)} KB` : ""}{orphanLoading ? "，加载中" : ""}
                </div>
                {orphanPv.imageSrc
                  ? <img
                    key={orphanPv.title}
                    className={"history-preview-image" + (orphanLoading ? " is-loading" : "")}
                    src={orphanPv.imageSrc}
                    alt={orphanPv.title}
                    loading="lazy"
                    decoding="async"
                    onError={(event) => {
                      const img = event.currentTarget;
                      if (orphanPv.imageOriginal && img.src !== orphanPv.imageOriginal) {
                        img.src = orphanPv.imageOriginal;
                        return;
                      }
                      img.onerror = null;
                      setOrphanPv((prev) => (prev ? { ...prev, imageSrc: undefined, text: "图片加载失败" } : prev));
                    }}
                  />
                  : <pre className="history-preview-text">{orphanPv.text ?? ""}</pre>}
              </>
            ) : (
              <div className="ln-empty">{orphanLoading ? "加载中…" : "选择左侧文件查看预览"}</div>
            )}
          </div>
        </SplitPane>
        <DialogResizeHandles onResize={floating.startResize} />
        {confirmElement}
    </Dialog>
  );
}
