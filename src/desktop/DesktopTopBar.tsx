/** 桌面顶栏（§20 Phase C 收尾：topBarLeading 与右侧搜索钮从 App.tsx 移出）。
 *  260922 S1+A：工作空间钮内嵌「当前空间」图标（18px 软底），点开合一菜单（空间 + 工作空间）。 */
import { Check, ChevronDown, Columns2, Feather, Files, NotebookPen, Paperclip, Search, Settings, Sparkles, Tag, Trash } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type Ref, type RefObject } from "react";
import { Menu } from "../components/ui/Overlay";
import { Tooltip } from "../components/ui/Tooltip";
import { usePopoverPosition } from "../hooks/usePopoverPosition";
import { SyncStatusPopover } from "../components/app/SyncStatusPopover";
import { topBarLeadingSlotView, useDesktopWorkspaceSlot } from "./desktopWorkspaceSlot";
import { useHiddenDesktopSpaces } from "../hooks/useHiddenDesktopSpaces";
import { isDesktopHideableSpace } from "./spaceVisibility";
import type { DesktopWorkspace } from "./desktopTypes";
import type { SyncStatus, SyncPendingSummary } from "../lib/types";

export interface DesktopTopBarLeadingProps {
  desktopWorkspace: DesktopWorkspace;
  /** 共享 ref：由组件按所在槽位判断是否接管（只有活动空间那一份挂，见 desktopWorkspaceSlot）。 */
  wsMenuWrapRef?: RefObject<HTMLDivElement>;
  syncBtnRef?: RefObject<HTMLButtonElement>;
  sync: SyncStatus;
  pendingSummary: SyncPendingSummary;
  cloudEnabled: boolean;
  cloudConfigured: boolean;
  conflictSnapshots: Array<{ noteId: string; title: string }>;
  onToggleWorkspaceMenu: () => void;
  onSync: () => void;
  onOpenSettings: () => void;
  onOpenHistory: (noteId: string) => void;
  onOpenNote: (noteId: string) => void;
}

const SPACE_META: Record<DesktopWorkspace, { label: string; Icon: typeof Files }> = {
  // 261110 用户定稿：桌面一级空间「文档」改名「知识库」，与移动端第 2 格同名（原文案「知识库」→「文档」→「知识库」）。
  library: { label: "知识库", Icon: Files },
  "quick-notes": { label: "小记", Icon: Feather },
  "ai-writing": { label: "AI 写作", Icon: Sparkles },
  diary: { label: "日记", Icon: NotebookPen },
  tags: { label: "标签", Icon: Tag },
  trash: { label: "回收站", Icon: Trash },
  resources: { label: "资源", Icon: Paperclip },
};

/** 顶栏左侧：当前空间（空间图标 + 名 + ▾；点开合一菜单）+ 存储/同步段。
 *  同一个悬浮弹窗（复用 SyncStatusPopover）：云同步已启用且配置有效 = 云端同步内容；
 *  否则 = 本地空间图标 + 「当前仅本地」内容 + 「去设置云同步」入口。
 *
 *  DT-09：四个空间共用**同一个**渲染点（App 里只构造一份元素）。本组件按
 *  `DesktopWorkspaceSlotProvider` 声明的槽位推导 `visible` 与共享 ref 归属，
 *  保证 keep-alive 下只有活动副本可见且接管 ref（见 desktopWorkspaceSlot）。 */
export function DesktopTopBarLeading(props: DesktopTopBarLeadingProps) {
  const {
    desktopWorkspace, wsMenuWrapRef, syncBtnRef, sync,
    pendingSummary, cloudEnabled, cloudConfigured, conflictSnapshots,
    onToggleWorkspaceMenu, onSync, onOpenSettings, onOpenHistory, onOpenNote,
  } = props;
  const slot = useDesktopWorkspaceSlot();
  const { visible, sharedRefs } = topBarLeadingSlotView(desktopWorkspace, slot);
  const space = SPACE_META[desktopWorkspace] ?? SPACE_META.library;
  return (
    <>
      <div className="toolbar__menu-wrap" data-top-menu-trigger="workspace" ref={sharedRefs ? (wsMenuWrapRef as Ref<HTMLDivElement> | undefined) : undefined}>
        <Tooltip label={`空间：${space.label}`}>
          <button className="toolbar__item toolbar__workspace" onClick={onToggleWorkspaceMenu} aria-label="切换空间">
            <span className="toolbar__space-ico" aria-hidden="true"><space.Icon size={12} /></span>
            <span className="toolbar__text">{space.label}</span><ChevronDown size={13} />
          </button>
        </Tooltip>
      </div>
      <SyncStatusPopover
        buttonRef={sharedRefs ? syncBtnRef : undefined}
        visible={visible}
        sync={sync}
        pendingDocuments={pendingSummary.documents}
        pendingFolders={pendingSummary.folders}
        pendingQuickNotes={pendingSummary.quickNotes}
        pendingTags={pendingSummary.tags}
        cloudEnabled={cloudEnabled}
        cloudConfigured={cloudConfigured}
        conflictSnapshots={conflictSnapshots}
        conflictSnapshotText={conflictSnapshots.length > 0 ? "检测到远端版本差异，已保留历史快照" : null}
        onSync={onSync}
        onOpenSettings={onOpenSettings}
        onOpenHistory={onOpenHistory}
        onOpenNote={onOpenNote}
      />
    </>
  );
}

export interface DesktopWorkspaceMenuProps {
  desktopWorkspace: DesktopWorkspace;
  onSwitchWorkspace: (workspace: DesktopWorkspace) => void;
  onOpenSettings: () => void;
}

/** 合一菜单条目（空间 ⊕ 工作空间）；由 DesktopOverlays 的 top-menu 渲染。 */
export function DesktopWorkspaceMenuItems({ desktopWorkspace, onSwitchWorkspace, onOpenSettings }: DesktopWorkspaceMenuProps) {
  // 261114：设置里关闭的日记 / AI 写作空间从菜单隐藏（隐藏后其快捷键一并失效 = ⌘4 AI 写作 / ⌘5 日记；
  // 知识库/小记/标签恒显示，⌘3 = 标签、不可关闭）。快捷键映射单一来源 = useDesktopLifecycle.ts
  // （⌘1 知识库 / ⌘2 小记 / ⌘3 标签 / ⌘4 AI 写作 / ⌘5 日记），本菜单只负责把提示显示出来。
  const { isVisible: isSpaceShown } = useHiddenDesktopSpaces();
  // 用户 261006：回收站与资源下沉到「工作空间」，与偏好设置并列、且**都不再给快捷键**
  // （当年去掉的是 ⌘3 回收站的绑定与提示；261114 起 ⌘3 = 标签）。上半「空间」= 五个一级空间
  // （知识库/小记/标签/AI 写作/日记，带 ⌘1–⌘5，映射见 useDesktopLifecycle.ts）。
  const spaces: Array<{ id: DesktopWorkspace; label: string; Icon: typeof Files; hint?: string }> = [
    { id: "library", label: "知识库", Icon: Files, hint: "⌘1" },
    { id: "quick-notes", label: "小记", Icon: Feather, hint: "⌘2" },
    // P1 一级入口：标签空间 = 只读聚合视图 + 就地元数据管理（不是新数据空间）。
    { id: "tags", label: "标签", Icon: Tag, hint: "⌘3" },
    // 261109：AI 写作空间（桌面本地会话；不进 S3）
    { id: "ai-writing", label: "AI 写作", Icon: Sparkles, hint: "⌘4" },
    // 261114 用户点单：可关闭的两项（AI 写作 / 日记）排到最后 ⇒ 关掉后 1–3 连续。
    { id: "diary", label: "日记", Icon: NotebookPen, hint: "⌘5" },
  ];
  const tools: Array<{ id: DesktopWorkspace; label: string; Icon: typeof Files }> = [
    { id: "trash", label: "回收站", Icon: Trash },
    { id: "resources", label: "资源", Icon: Paperclip },
  ];
  const renderItem = ({ id, label, Icon, hint }: { id: DesktopWorkspace; label: string; Icon: typeof Files; hint?: string }) => (
    <button className="ln-menu__item" key={id} role="menuitemradio" aria-checked={desktopWorkspace === id} onClick={() => onSwitchWorkspace(id)}>
      <Icon size={15} />
      <span>{label}{hint && <small>{hint}</small>}</span>
      {desktopWorkspace === id && <Check size={14} className="top-menu__check" aria-hidden="true" />}
    </button>
  );
  return (
    <>
      <div className="top-menu__label" role="presentation">空间</div>
      {spaces.filter((space) => !isDesktopHideableSpace(space.id) || isSpaceShown(space.id)).map(renderItem)}
      <div className="top-menu__sep" role="separator" />
      <div className="top-menu__label" role="presentation">工作空间</div>
      {tools.map(renderItem)}
      <button className="ln-menu__item" role="menuitem" onClick={onOpenSettings}><Settings size={15} /><span>偏好设置</span></button>
    </>
  );
}

export interface DesktopTopBarSearchProps {
  onOpenSearch: () => void;
}

/** 顶栏最右侧：全文搜索（原在左侧工作空间下拉里；⇧⌘F 亦可）。外观切换见「偏好设置 → 外观」。 */
export function DesktopTopBarSearch(props: DesktopTopBarSearchProps) {
  const { onOpenSearch } = props;
  return (
    <Tooltip label="全文搜索（⇧⌘F）">
      <button className="toolbar__item" onClick={onOpenSearch} aria-label="全文搜索">
        <Search size={15} />
      </button>
    </Tooltip>
  );
}
export interface DesktopSplitButtonProps {
  /** 已打开的标签（标题 + 类型图标展示用）。 */
  openTabs: Array<{ noteId: string; title: string; kind?: string }>;
  activeNoteId: string | null;
  /** 已经在分屏中：点击 = 直接取消分屏（快捷；右栏右上角菜单里也有同一项）。 */
  splitActive: boolean;
  onEnterSplit: (noteId: string) => void;
  onExitSplit: () => void;
}

/** 顶栏右侧：文档分屏入口（左右两栏、最多两个、不同文档、临时不持久化）。
 *  未分屏时点开列出**除当前标签外**的已打开标签；已分屏时点击直接取消。 */
export function DesktopSplitButton({ openTabs, activeNoteId, splitActive, onEnterSplit, onExitSplit }: DesktopSplitButtonProps) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLElement | null>(null);
  const { surfaceRef, style } = usePopoverPosition({ open, anchor: btnRef.current, align: "end" });
  /** Menu 是 portal 到 body 的：outside-dismiss 必须把浮层表面也算「里面」，否则真实鼠标 pointerdown 会先把菜单关掉、选择被吞。 */
  const setMenuRef = useCallback((el: HTMLElement | null) => { menuRef.current = el; surfaceRef(el); }, [surfaceRef]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      if (!target.closest("[data-split-menu]") && !menuRef.current?.contains(target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);
  const candidates = openTabs.filter((t) => t.noteId !== activeNoteId);
  return (
    <span className="split-entry" data-split-menu>
      <Tooltip label={splitActive ? "分屏选项（点击取消分屏）" : "分屏：从右侧选择一个已打开的标签"}>
        <button
          ref={btnRef}
          type="button"
          className="toolbar__item"
          disabled={!splitActive && candidates.length === 0}
          onClick={() => {
            if (splitActive) { setOpen(false); onExitSplit(); return; }
            setOpen((o) => !o);
          }}
          aria-label="分屏"
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <Columns2 size={15} />
        </button>
      </Tooltip>
      {open && (
        <Menu surfaceClassName="tab-switcher-menu" label="选择分屏标签" onDismiss={() => setOpen(false)} surfaceRef={setMenuRef} style={style ?? undefined}>
          <div className="tab-switcher-heading"><strong>选择右侧标签</strong><span>{candidates.length}</span></div>
          <div className="tab-switcher-list">
            {candidates.map((t) => (
              <Tooltip key={t.noteId} label={t.title || "无标题"}>
                <button
                  type="button"
                  className="tab-switcher-select"
                  onClick={() => { onEnterSplit(t.noteId); setOpen(false); }}
                >
                  <span className="tab-switcher-title ln-ellipsis">{t.title || "无标题"}</span>
                </button>
              </Tooltip>
            ))}
          </div>
        </Menu>
      )}
    </span>
  );
}
