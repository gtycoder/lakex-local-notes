import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BookOpen,
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FilePlus2,
  FileText,
  FolderInput,
  FolderPlus,
  Moon,
  NotebookPen,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Search,
  Settings as SettingsIcon,
  Sparkles,
  Sun,
  Tag as TagIcon,
  X,
} from "lucide-react";
import { native } from "../../lib/native";
import { exitTauriMobileApp, installTauriMobileBack } from "../../lib/tauri/install";
import { loadSettings, saveSettings } from "../../lib/settings";
import { applyTheme } from "../../lib/theme";
import { isSaveConflict, type NoteSummary, type NoteDocument, type QuickNoteListSummary, type TreeNode } from "../../lib/types";
import type { NoteSearchHit } from "../../lib/native";
import type { QuickNoteTag } from "../../core/quickNoteTags";
import type { TrashItem } from "../../core/trashPolicy";
import { TRASH_NOTEBOOK_ID } from "../../core/syncDecisions";
import { QUICK_NOTE_FULL_SYNC_TEXT } from "../../core/quickNoteSyncTypes";
import { aiWritingTitleFrom, type AiWritingConversation, type AiWritingConversationDetail } from "../../core/aiWriting";
import type { QuickNoteEditorApi } from "../../features/quickNotes/QuickNoteEditor";
import "./styles/index.css";

type TabId = "quick" | "library" | "tags" | "ai" | "diary";
type Reader = { title: string; html: string; meta?: string; noteId?: string; content?: string; kind?: string; baseHash?: string; tagIds?: string[] };

const MobileDocumentEditor = lazy(() => import("./editor/MobileDocumentEditor").then((m) => ({ default: m.MobileDocumentEditor })));
const MobileQuickNoteEditor = lazy(() => import("./editor/MobileQuickNoteEditor").then((m) => ({ default: m.MobileQuickNoteEditor })));

const TABS: Array<{ id: TabId; label: string; icon: typeof NotebookPen }> = [
  { id: "quick", label: "小记", icon: NotebookPen },
  { id: "library", label: "知识库", icon: BookOpen },
  { id: "tags", label: "标签", icon: TagIcon },
  { id: "ai", label: "AI", icon: Sparkles },
  { id: "diary", label: "日记", icon: CalendarDays },
];

function todayKey(): string {
  const d = new Date();
  const p = (value: number) => String(value).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function formatDate(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

function textHtml(text: string): string {
  return text.split(/\n{2,}/).map((part) => `<p>${escapeHtml(part).replace(/\n/g, "<br>")}</p>`).join("");
}

function noteKindLabel(kind?: string): string {
  return kind === "usheet" ? "表格" : kind === "bitable" ? "多维表" : kind === "board" ? "画板" : kind === "ink" ? "手写板" : "文档";
}

export function MobileApp() {
  const [tab, setTab] = useState<TabId>("quick");
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [quickNotes, setQuickNotes] = useState<QuickNoteListSummary[]>([]);
  const [quickTags, setQuickTags] = useState<QuickNoteTag[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reader, setReader] = useState<Reader | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [composer, setComposer] = useState<{ id?: string; draftId: string; text: string; tagIds: string[]; stagedImageIds: string[]; saving: boolean } | null>(null);
  const [quickStaged, setQuickStaged] = useState<string[]>([]);
  const quickEditorApi = useRef<QuickNoteEditorApi | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHits, setSearchHits] = useState<NoteSearchHit[]>([]);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [trashOpen, setTrashOpen] = useState(false);
  const [trash, setTrash] = useState<TrashItem[]>([]);
  const [trashBusy, setTrashBusy] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameTitle, setRenameTitle] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [createNode, setCreateNode] = useState<{ type: "notebook" | "group"; parentId: string; title: string; saving: boolean } | null>(null);
  const [tagModal, setTagModal] = useState<{ id?: string; name: string; saving: boolean } | null>(null);
  const [syncInfo, setSyncInfo] = useState<import("../../lib/types").SyncStatusInfo | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncFailed, setSyncFailed] = useState(false);
  const [s3Open, setS3Open] = useState(false);
  const [s3Code, setS3Code] = useState("");
  const [s3Busy, setS3Busy] = useState(false);
  const [s3Message, setS3Message] = useState<string | null>(null);
  const [s3Configured, setS3Configured] = useState<{ bucket: string; prefix: string; endpoint: string } | null>(null);
  const [quickSyncing, setQuickSyncing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [aiList, setAiList] = useState<AiWritingConversation[]>([]);
  const [aiDetail, setAiDetail] = useState<AiWritingConversationDetail | null>(null);
  const [aiInput, setAiInput] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [createDoc, setCreateDoc] = useState<{ parentId: string; title: string; saving: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const [snapshot, treeNodes, quick, tags] = await Promise.all([
        native.bootstrap(),
        native.listTreeNodes(),
        native.listQuickNotes(),
        native.listQuickNoteTags(),
      ]);
      setNotes(snapshot.notes ?? []);
      setTree(treeNodes ?? []);
      setQuickNotes(quick ?? []);
      setQuickTags(tags ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const syncQuickNoteById = useCallback(async (noteId: string) => {
    setQuickSyncing(true);
    try {
      const outcome = await native.syncQuickNote(noteId);
      if (outcome.status === "pushed") setToast(outcome.unchanged ? "已同步，无变更" : "小记已同步");
      else if (outcome.status === "full-sync") setToast(QUICK_NOTE_FULL_SYNC_TEXT[outcome.reason]);
      else setToast("小记已不存在");
    } catch (e) {
      setToast(e instanceof Error ? e.message : String(e));
    } finally {
      setQuickSyncing(false);
    }
  }, []);

  const runSync = useCallback(async () => {
    setSyncBusy(true);
    setSyncMessage(null);
    setSyncFailed(false);
    try {
      const result = await native.syncNow();
      setSyncInfo(await native.getSyncStatus());
      setSyncMessage(`同步完成：上传 ${result.uploaded}，下载 ${result.downloaded}，冲突 ${result.conflicts}`);
      await refresh();
    } catch (e) {
      setSyncFailed(true);
      setSyncMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setSyncBusy(false);
    }
  }, [refresh]);

  const openS3 = useCallback(async () => {
    setSettingsOpen(false);
    setS3Open(true);
    setS3Message(null);
    try {
      const settings = await native.getS3Settings();
      setS3Configured(settings ? { bucket: settings.bucket, prefix: settings.prefix, endpoint: settings.endpoint } : null);
    } catch (e) {
      setS3Message(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const importS3 = useCallback(async () => {
    if (!s3Code.trim()) return;
    setS3Busy(true);
    setS3Message(null);
    try {
      const result = await native.importS3Config(s3Code.trim());
      setS3Configured({ bucket: result.summary.bucket, prefix: result.summary.prefix, endpoint: result.summary.endpoint });
      setS3Code("");
      setS3Message("S3 配置已导入，可先测试连接再同步。");
    } catch (e) {
      setS3Message(e instanceof Error ? e.message : String(e));
    } finally {
      setS3Busy(false);
    }
  }, [s3Code]);

  const testS3 = useCallback(async () => {
    setS3Busy(true);
    setS3Message(null);
    try {
      await native.testS3Connection();
      setS3Message("连接成功。");
    } catch (e) {
      setS3Message(e instanceof Error ? e.message : String(e));
    } finally {
      setS3Busy(false);
    }
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    void native.getSyncStatus().then(setSyncInfo).catch(() => undefined);
    void native.getS3Settings().then((settings) => setS3Configured(settings ? { bucket: settings.bucket, prefix: settings.prefix, endpoint: settings.endpoint } : null)).catch(() => undefined);
  }, [settingsOpen]);

  const loadTrash = useCallback(async () => {
    setTrashBusy(true);
    try {
      setTrash(await native.listTrash());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTrashBusy(false);
    }
  }, []);

  const openTrash = useCallback(() => {
    setTrashOpen(true);
    void loadTrash();
  }, [loadTrash]);

  const restoreItem = useCallback(async (id: string) => {
    try {
      await native.restoreTrash(id);
      await loadTrash();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [loadTrash, refresh]);

  const purgeItem = useCallback(async (id: string) => {
    if (!window.confirm("彻底删除后无法恢复，继续？")) return;
    try {
      await native.purgeTrash(id);
      await loadTrash();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [loadTrash]);

  const emptyAllTrash = useCallback(async () => {
    if (!window.confirm("清空回收站后无法恢复，继续？")) return;
    try {
      await native.emptyTrash();
      await loadTrash();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [loadTrash]);

  const notebooks = useMemo(
    () => tree
      .filter((node) => node.nodeType === "notebook" && !node.isPurged && !node.space)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title)),
    [tree],
  );
  const notesById = useMemo(() => new Map(notes.map((note) => [note.id, note])), [notes]);
  const children = useMemo(() => {
    const map = new Map<string, TreeNode[]>();
    for (const node of tree) {
      if (node.isPurged) continue;
      const key = node.parentId ?? "";
      const list = map.get(key) ?? [];
      list.push(node);
      map.set(key, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
    return map;
  }, [tree]);

  useEffect(() => {
    const ids = tree.filter((node) => node.nodeType === "notebook" && !node.space).map((node) => node.id);
    setExpanded((current) => {
      const next = new Set(current);
      for (const id of ids) next.add(id);
      return next;
    });
  }, [tree]);

  const countNotes = useCallback((id: string): number => {
    let count = 0;
    for (const node of children.get(id) ?? []) {
      if (node.nodeType === "note") {
        const summary = notesById.get(node.id);
        if (summary && !summary.trashedAt) count += 1;
      } else {
        count += countNotes(node.id);
      }
    }
    return count;
  }, [children, notesById]);

  const diaryDestinationIds = useMemo(() => {
    const ids = new Set<string>();
    const root = tree.find((node) => node.space === "diary");
    if (root) {
      ids.add(root.id);
      const walk = (id: string) => { for (const child of children.get(id) ?? []) { ids.add(child.id); walk(child.id); } };
      walk(root.id);
    }
    return ids;
  }, [tree, children]);

  const moveDestinations = useMemo(() => tree.filter((node) => node.nodeType !== "note" && !node.space && node.id !== TRASH_NOTEBOOK_ID && !node.isPurged && !diaryDestinationIds.has(node.id)).sort((a, b) => a.title.localeCompare(b.title)), [tree, diaryDestinationIds]);

  const moveReader = useCallback(async (parentId: string) => {
    if (!reader?.noteId) return;
    setMoveBusy(true);
    try {
      const siblings = children.get(parentId) ?? [];
      const sortOrder = siblings.reduce((max, node) => Math.max(max, node.sortOrder), 0) + 1;
      await native.moveTreeNode(reader.noteId, parentId, sortOrder);
      setMoveOpen(false);
      setReader(null);
      setEditing(false);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMoveBusy(false);
    }
  }, [reader, children, refresh]);

  const renameReader = useCallback(async () => {
    if (!reader?.noteId) return;
    const title = renameTitle.trim();
    if (!title) return;
    setRenameBusy(true);
    try {
      await native.renameTreeNode(reader.noteId, title);
      setReader({ ...reader, title });
      setRenameOpen(false);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRenameBusy(false);
    }
  }, [reader, renameTitle, refresh]);

  const createDocument = useCallback(async () => {
    if (!createDoc) return;
    setCreateDoc({ ...createDoc, saving: true });
    try {
      const doc = await native.createNoteIn(createDoc.parentId, createDoc.title.trim() || "无标题");
      setCreateDoc(null);
      setReader({ title: doc.title, html: doc.content, meta: `文档 · ${formatDate(doc.updatedAt)}`, noteId: doc.id, content: doc.content, kind: doc.kind, baseHash: doc.contentHash });
      setEditing(true);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setCreateDoc((current) => current ? { ...current, saving: false } : current);
    }
  }, [createDoc, refresh]);

  const createTreeNode = useCallback(async () => {
    if (!createNode) return;
    const title = createNode.title.trim() || (createNode.type === "notebook" ? "未命名笔记本" : "未命名分组");
    if (createNode.type === "group" && !createNode.parentId) return;
    setCreateNode({ ...createNode, saving: true });
    try {
      const node = createNode.type === "notebook"
        ? await native.createNotebook(title)
        : await native.createGroup(createNode.parentId, title);
      setExpanded((current) => new Set(current).add(node.parentId ?? node.id));
      setCreateNode(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setCreateNode((current) => current ? { ...current, saving: false } : current);
    }
  }, [createNode, refresh]);

  const saveTag = useCallback(async () => {
    if (!tagModal) return;
    const name = tagModal.name.trim();
    if (!name) return;
    setTagModal({ ...tagModal, saving: true });
    try {
      if (tagModal.id) await native.updateQuickNoteTag(tagModal.id, { name });
      else await native.createQuickNoteTag(name);
      setTagModal(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setTagModal((current) => current ? { ...current, saving: false } : current);
    }
  }, [tagModal, refresh]);

  const deleteTag = useCallback(async (tag: QuickNoteTag) => {
    if (!window.confirm(`删除标签「${tag.name}」？`)) return;
    try {
      await native.deleteQuickNoteTag(tag.id);
      if (tagFilter === tag.id) setTagFilter(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [tagFilter, refresh]);

  const loadAiList = useCallback(async () => {
    try {
      setAiList(await native.aiWritingList());
      setAiError(null);
    } catch (e) {
      setAiError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (tab === "ai" && !aiDetail) void loadAiList();
  }, [tab, aiDetail, loadAiList]);

  const newAiConversation = useCallback(async () => {
    setAiBusy(true);
    setAiError(null);
    try {
      const conversation = await native.aiWritingCreate({ mode: "chat", title: "新的对话" });
      setAiDetail({ conversation, messages: [] });
      await loadAiList();
    } catch (e) {
      setAiError(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  }, [loadAiList]);

  const openAiConversation = useCallback(async (id: string) => {
    setAiBusy(true);
    setAiError(null);
    try {
      const detail = await native.aiWritingGet(id);
      if (!detail) throw new Error("对话不存在");
      setAiDetail(detail);
    } catch (e) {
      setAiError(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  }, []);

  const sendAi = useCallback(async () => {
    const text = aiInput.trim();
    if (!text || aiBusy) return;
    setAiBusy(true);
    setAiError(null);
    setAiInput("");
    try {
      let detail = aiDetail;
      if (!detail) {
        const conversation = await native.aiWritingCreate({ mode: "chat", title: aiWritingTitleFrom(text) });
        detail = { conversation, messages: [] };
      }
      const userMessage = await native.aiWritingAppendMessage({ conversationId: detail.conversation.id, role: "user", content: text });
      setAiDetail({ ...detail, messages: [...detail.messages, userMessage] });
      const history = [...detail.messages.filter((message) => message.role === "user" || message.role === "assistant").map((message) => ({ role: message.role, content: message.content })), { role: "user" as const, content: text }];
      const result = await native.aiChat(crypto.randomUUID(), history);
      await native.aiWritingAppendMessage({
        conversationId: detail.conversation.id,
        role: "assistant",
        content: result.text ?? "",
        error: result.ok ? null : result.error ?? "AI 请求失败",
      });
      const refreshed = await native.aiWritingGet(detail.conversation.id);
      if (refreshed) setAiDetail(refreshed);
      if (!result.ok) setAiError(result.error ?? "AI 请求失败");
      void userMessage;
      await loadAiList();
    } catch (e) {
      setAiError(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  }, [aiInput, aiBusy, aiDetail, loadAiList]);

  const filteredQuick = useMemo(() => {
    if (!tagFilter) return quickNotes;
    return quickNotes.filter((note) => note.tagIds?.includes(tagFilter));
  }, [quickNotes, tagFilter]);

  const diaryIds = useMemo(() => {
    const start = tree.find((node) => node.nodeType === "notebook" && node.space === "diary");
    if (!start) return new Set<string>();
    const children = new Map<string, string[]>();
    for (const node of tree) {
      if (!node.parentId) continue;
      const list = children.get(node.parentId) ?? [];
      list.push(node.id);
      children.set(node.parentId, list);
    }
    const ids = new Set<string>();
    const stack = [start.id];
    while (stack.length) {
      const id = stack.pop()!;
      ids.add(id);
      stack.push(...(children.get(id) ?? []));
    }
    return ids;
  }, [tree]);
  const diaryNotes = useMemo(
    () => notes.filter((note) => note.parentId && diaryIds.has(note.parentId) && !note.trashedAt && /^\d{4}-\d{2}-\d{2}$/.test(note.title))
      .sort((a, b) => b.title.localeCompare(a.title)),
    [notes, diaryIds],
  );

  const diaryGroups = useMemo(() => {
    const years = new Map<string, Map<string, NoteSummary[]>>();
    for (const note of diaryNotes) {
      const year = note.title.slice(0, 4);
      const month = note.title.slice(0, 7);
      const months = years.get(year) ?? new Map<string, NoteSummary[]>();
      const entries = months.get(month) ?? [];
      entries.push(note);
      months.set(month, entries);
      years.set(year, months);
    }
    return [...years.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([year, months]) => [year, [...months.entries()].sort((a, b) => b[0].localeCompare(a[0]))] as const);
  }, [diaryNotes]);

  const openNote = useCallback(async (note: NoteSummary | NoteDocument) => {
    try {
      const doc = await native.readNote(note.id);
      setEditing(false);
      setError(null);
      setReader({
        title: doc.title || "无标题",
        html: noteKindLabel(doc.kind) === "文档" ? doc.content : textHtml(`${noteKindLabel(doc.kind)}移动端编辑暂未迁移。\n\n标题：${doc.title}\n\n类型：${noteKindLabel(doc.kind)}`),
        meta: `${noteKindLabel(doc.kind)} · ${formatDate(doc.updatedAt)}`,
        noteId: doc.id,
        content: doc.content,
        kind: doc.kind,
        baseHash: doc.contentHash,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const openQuick = useCallback(async (note: QuickNoteListSummary) => {
    try {
      const doc = await native.readQuickNote(note.id);
      setReader({
        title: note.previewText?.trim().slice(0, 30) || "小记",
        html: doc.content.body || textHtml(doc.content.text || note.previewText || ""),
        meta: `小记 · ${formatDate(note.updatedAt)}`,
        noteId: doc.id,
        content: doc.content.body || textHtml(doc.content.text || note.previewText || ""),
        kind: "quick-note",
        baseHash: doc.contentHash,
        tagIds: doc.content.tagIds ?? note.tagIds ?? [],
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const deleteReader = useCallback(async () => {
    if (!reader?.noteId || !window.confirm("移入回收站？可再恢复。")) return;
    try {
      if (reader.kind === "quick-note") await native.deleteQuickNote(reader.noteId);
      else await native.deleteTreeNode(reader.noteId);
      setReader(null);
      setEditing(false);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [reader, refresh]);

  const toggleReaderTag = useCallback(async (tagId: string) => {
    if (!reader?.noteId || reader.kind !== "quick-note") return;
    const current = new Set(reader.tagIds ?? []);
    if (current.has(tagId)) current.delete(tagId); else current.add(tagId);
    try {
      const result = await native.setQuickNoteTags(reader.noteId, [...current]);
      setReader({ ...reader, tagIds: result.content.tagIds });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [reader, refresh]);

  const startEdit = useCallback(() => {
    if (!reader?.noteId || (reader.kind && reader.kind !== "doc" && reader.kind !== "quick-note")) return;
    setError(null);
    setQuickStaged([]);
    setDraft(reader.content ?? reader.html);
    setEditing(true);
  }, [reader]);

  const saveDocument = useCallback(async () => {
    if (!reader?.noteId) return;
    setSaving(true);
    try {
      if (reader.kind === "quick-note") {
        const text = quickEditorApi.current?.getText() ?? draft;
        const body = quickEditorApi.current?.getBody() ?? textHtml(text);
        const result = await native.updateQuickNote(reader.noteId, { text, body, draftId: crypto.randomUUID(), stagedImageIds: quickStaged });
        setReader({ ...reader, title: result.previewText?.slice(0, 30) || "小记", content: body, html: body });
        setQuickStaged([]);
      } else {
        const result = await native.saveNote(reader.noteId, reader.title, draft, undefined, reader.baseHash);
        if (isSaveConflict(result)) {
          setError("正文已被其它窗口修改，请关闭后重新打开再保存");
          return;
        }
        setReader({ ...reader, content: result.content, html: result.content, baseHash: result.contentHash });
      }
      setError(null);
      setEditing(false);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [reader, draft, refresh]);

  const saveQuick = useCallback(async (sync = false) => {
    if (!composer || !composer.text.trim()) return;
    setComposer({ ...composer, saving: true });
    try {
      const text = quickEditorApi.current?.getText() ?? composer.text;
      const body = quickEditorApi.current?.getBody() ?? textHtml(text);
      if (!text.trim()) return;
      let noteId = composer.id;
      if (noteId) {
        await native.updateQuickNote(noteId, { text, body, draftId: composer.draftId, stagedImageIds: composer.stagedImageIds });
      } else {
        const created = await native.createQuickNote({ text, body, draftId: composer.draftId, stagedImageIds: composer.stagedImageIds });
        noteId = created.id;
      }
      await native.setQuickNoteTags(noteId, composer.tagIds);
      if (sync) await syncQuickNoteById(noteId);
      setComposer(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setComposer((current) => current ? { ...current, saving: false } : current);
    }
  }, [composer, refresh, syncQuickNoteById]);

  const doSearch = useCallback(async () => {
    if (!searchQuery.trim()) { setSearchHits([]); return; }
    try {
      setSearchHits(await native.searchNotes(searchQuery.trim(), 30));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [searchQuery]);

  const openToday = useCallback(async () => {
    setBusy(true);
    try {
      const result = await native.diaryOpenDate(todayKey());
      const doc = await native.readNote(result.noteId);
      setReader({ title: doc.title, html: doc.content, meta: "日记" });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [refresh]);

  useEffect(() => installTauriMobileBack(() => {
    if (searchOpen) { setSearchOpen(false); return; }
    if (s3Open) { setS3Open(false); return; }
    if (settingsOpen) { setSettingsOpen(false); return; }
    if (tagModal) { setTagModal(null); return; }
    if (renameOpen) { setRenameOpen(false); return; }
    if (createNode) { setCreateNode(null); return; }
    if (moveOpen) { setMoveOpen(false); return; }
    if (trashOpen) { setTrashOpen(false); return; }
    if (composer) { setComposer(null); return; }
    if (editing) { setEditing(false); return; }
    if (reader) { setEditing(false); setReader(null); return; }
    if (aiDetail) { setAiDetail(null); return; }
    if (tab !== "quick") { setTab("quick"); return; }
    void exitTauriMobileApp();
  }), [searchOpen, settingsOpen, s3Open, tagModal, renameOpen, createNode, moveOpen, trashOpen, composer, editing, reader, aiDetail, tab]);

  const renderNode = (node: TreeNode, depth: number): ReactNode => {
    if (node.nodeType === "note") {
      const summary = notesById.get(node.id);
      if (!summary || summary.trashedAt) return null;
      return (
        <button key={node.id} type="button" className="mlln-tree-row" style={{ paddingLeft: 12 + depth * 16 }} onClick={() => void openNote(summary)}>
          <FileText size={15} />
          <span className="mlln-tree-title">{summary.title || "无标题"}</span>
          <span className="mlln-tree-date">{formatDate(summary.updatedAt)}</span>
        </button>
      );
    }
    const open = expanded.has(node.id);
    const count = countNotes(node.id);
    return (
      <div key={node.id}>
        <button type="button" className="mlln-tree-row mlln-tree-branch" style={{ paddingLeft: 10 + depth * 16 }} onClick={() => setExpanded((current) => { const next = new Set(current); if (next.has(node.id)) next.delete(node.id); else next.add(node.id); return next; })}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <BookOpen size={15} />
          <span className="mlln-tree-title">{node.title}</span>
          <span className="mlln-tree-count">{count}</span>
        </button>
        {open && (children.get(node.id) ?? []).map((child) => renderNode(child, depth + 1))}
      </div>
    );
  };

  const title = reader ? reader.title : TABS.find((item) => item.id === tab)?.label ?? "小记";
  const settings = loadSettings();

  if (loading) return <div className="mlln-mobile-loading">载入中…</div>;
  if (error && !reader) {
    return (
      <div className="mobile-app">
        <div className="mlln-empty">
          <p>{error}</p>
          <button className="mb-btn mb-btn--outline" type="button" onClick={() => void refresh()}>重试</button>
        </div>
      </div>
    );
  }

  return (
    <div className="mobile-app">
      <header className={`toolbar toolbar--border mobile-topbar ${reader || trashOpen ? "mobile-topbar--detail" : "mobile-topbar--home"}`} data-mb-topbar data-edge="viewport" data-size="compact">
        {trashOpen ? (
          <>
            <div className="mobile-topbar-group mobile-topbar-group--start">
              <button className="toolbar__button" type="button" aria-label="返回" onClick={() => setTrashOpen(false)}><ChevronLeft size={22} /></button>
            </div>
            <div className="mobile-topbar-group mobile-topbar-group--center"><span className="mobile-topbar-title">回收站</span></div>
            <div className="mobile-topbar-group mobile-topbar-group--end">
              <button className="toolbar__button" type="button" aria-label="刷新" onClick={() => void loadTrash()}><RefreshCw size={18} /></button>
              <button className="toolbar__button" type="button" aria-label="清空回收站" onClick={() => void emptyAllTrash()}><Trash2 size={18} /></button>
            </div>
          </>
        ) : reader ? (
          <>
            <div className="mobile-topbar-group mobile-topbar-group--start">
              <button className="toolbar__button" type="button" aria-label="返回" onClick={() => setReader(null)}><ChevronLeft size={22} /></button>
            </div>
            <div className="mobile-topbar-group mobile-topbar-group--center"><span className="mobile-topbar-title">{title}</span>
              {!editing && reader.noteId && (!reader.kind || reader.kind === "doc") && (
                <button type="button" className="toolbar__button" aria-label="重命名" onClick={() => { setRenameTitle(reader.title); setRenameOpen(true); }}><Pencil size={14} /></button>
              )}
            </div>
            <div className="mobile-topbar-group mobile-topbar-group--end">
              {!editing && reader.noteId && reader.kind === "quick-note" && (
                <button type="button" className="toolbar__button" aria-label="同步小记" disabled={quickSyncing} onClick={() => void syncQuickNoteById(reader.noteId!)}><RefreshCw size={18} /></button>
              )}
              {!editing && reader.noteId && (!reader.kind || reader.kind === "doc" || reader.kind === "quick-note") && (
                <button type="button" className="mb-btn mb-btn--sm mb-btn--ghost" onClick={startEdit}>编辑</button>
              )}
              {!editing && reader.noteId && (!reader.kind || reader.kind === "doc") && (
                <button type="button" className="toolbar__button" aria-label="移动到" onClick={() => setMoveOpen(true)}><FolderInput size={18} /></button>
              )}
              {!editing && reader.noteId && (!reader.kind || reader.kind === "doc" || reader.kind === "quick-note") && (
                <button type="button" className="toolbar__button" aria-label="移入回收站" onClick={() => void deleteReader()}><Trash2 size={18} /></button>
              )}
              {editing && (
                <button type="button" className="mb-btn mb-btn--sm mb-btn--primary" disabled={saving} onClick={() => void saveDocument()}>{saving ? "保存中…" : "保存"}</button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="mobile-topbar-group mobile-topbar-group--start">
              <button className="toolbar__button" type="button" aria-label="设置" onClick={() => setSettingsOpen(true)}><SettingsIcon size={20} /></button>
            </div>
            <div className="mobile-topbar-group mobile-topbar-group--center"><span className="mobile-topbar-title mobile-home-space-title">{title}</span></div>
            <div className="mobile-topbar-group mobile-topbar-group--end">
              <button className="toolbar__button" type="button" aria-label="搜索" onClick={() => setSearchOpen(true)}><Search size={20} /></button>
            </div>
          </>
        )}
      </header>

      {reader ? (
        <main className="mobile-home">
          {error && <div className="mlln-inline-error">{error}</div>}
          {editing && reader.noteId ? (
            reader.kind === "quick-note" ? (
              <Suspense fallback={<div className="mlln-editor-loading">载入小记编辑器…</div>}>
                <MobileQuickNoteEditor
                  ownerId={reader.noteId}
                  initialBody={draft || "<p></p>"}
                  onReady={(api) => { quickEditorApi.current = api; }}
                  onTextChange={setDraft}
                  onStagedImagesChange={setQuickStaged}
                />
              </Suspense>
            ) : (
              <Suspense fallback={<div className="mlln-editor-loading">载入编辑器…</div>}>
                <MobileDocumentEditor noteId={reader.noteId} content={draft} onChange={setDraft} />
              </Suspense>
            )
          ) : (
            <div className="mobile-scroll">
              <div className="mlln-reader-head">
                {reader.meta && <div className="mlln-reader-meta">{reader.meta}</div>}
                {reader.kind === "quick-note" && quickTags.length > 0 && (
                  <div className="qn-card__tags mlln-tag-row">
                    {quickTags.map((tag) => (
                      <button key={tag.id} type="button" className={"qn-tag" + (reader.tagIds?.includes(tag.id) ? " is-selected" : "")} onClick={() => void toggleReaderTag(tag.id)}>{tag.name}</button>
                    ))}
                  </div>
                )}
              </div>
              <div className="mlln-doc-body" dangerouslySetInnerHTML={{ __html: reader.html }} />
            </div>
          )}
        </main>
      ) : trashOpen ? (
        <main className="mobile-home">
          <div className="mobile-scroll">
            <div className="mlln-card-list">
              {trashBusy ? <div className="mlln-empty">载入中…</div> : trash.length === 0 ? <div className="mlln-empty">回收站为空。</div> : trash.map((item) => (
                <div key={item.id} className="mlln-trash-row">
                  <div className="mlln-trash-info">
                    <span className="mlln-note-title">{item.title || "无标题"}</span>
                    <span className="mlln-note-meta">{item.nodeType === "note" ? "文档" : item.nodeType === "notebook" ? "笔记本" : "分组"}{item.cloudDeleted ? " · 云端已删除（仅本地）" : ""} · {formatDate(item.deletedAt ?? item.updatedAt)}</span>
                  </div>
                  <div className="mlln-trash-actions">
                    <button type="button" className="mb-btn mb-btn--sm mb-btn--outline" onClick={() => void restoreItem(item.id)}><RotateCcw size={14} /> 恢复</button>
                    <button type="button" className="mb-btn mb-btn--sm mb-btn--danger" aria-label="彻底删除" onClick={() => void purgeItem(item.id)}><Trash2 size={14} /></button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </main>
      ) : (
        <main className="mobile-home">
          {tab === "quick" && (
            <div className="mobile-scroll">
              {quickTags.length > 0 && (
                <div className="qn-tag-filter-bar">
                  <button type="button" className={"qn-tag" + (tagFilter ? "" : " is-selected")} onClick={() => setTagFilter(null)}>全部</button>
                  {quickTags.map((tag) => (
                    <button key={tag.id} type="button" className={"qn-tag" + (tagFilter === tag.id ? " is-selected" : "")} onClick={() => setTagFilter(tag.id)}>{tag.name}</button>
                  ))}
                </div>
              )}
              <div className="mobile-quick-cards">
                {filteredQuick.length === 0 ? <div className="mlln-empty">还没有小记。点右下角 ＋ 写一条。</div> : filteredQuick.map((note) => (
                  <article key={note.id} className="qn-card" onClick={() => void openQuick(note)}>
                    <div className="qn-card__body">
                      <div className="qn-card__text">{note.previewText || "（无文字）"}</div>
                      <div className="qn-card__meta">
                        <span className="qn-card__date">{formatDate(note.updatedAt)}</span>
                        {note.tags?.length > 0 && <span className="qn-card__date">{note.tags.slice(0, 2).join(" · ")}</span>}
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </div>
          )}

          {tab === "library" && (
            <div className="mobile-scroll mobile-library">
              <div className="mlln-library-toolbar">
                <span>文档树</span>
                <span className="mlln-library-actions">
                  <button type="button" className="mb-btn mb-btn--sm mb-btn--ghost" onClick={openTrash}><Trash2 size={15} /> 回收站</button>
                  <button type="button" className="mb-btn mb-btn--sm mb-btn--outline" disabled={notebooks.length === 0} onClick={() => setCreateDoc({ parentId: notebooks[0]?.id ?? "", title: "", saving: false })}><FilePlus2 size={15} /> 新建文档</button>
                  <button type="button" className="mb-btn mb-btn--sm mb-btn--outline" onClick={() => setCreateNode({ type: "notebook", parentId: notebooks[0]?.id ?? "", title: "", saving: false })}><FolderPlus size={15} /> 新建</button>
                </span>
              </div>
              {notebooks.length === 0 ? <div className="mlln-empty">还没有笔记本。</div> : notebooks.map((notebook) => renderNode(notebook, 0))}
            </div>
          )}

          {tab === "tags" && (
            <div className="mobile-scroll">
              <div className="mlln-tag-toolbar">
                <span>全部标签</span>
                <button type="button" className="mb-btn mb-btn--sm mb-btn--outline" onClick={() => setTagModal({ name: "", saving: false })}><Plus size={15} /> 新建标签</button>
              </div>
              <div className="mlln-tag-list">
                {quickTags.length === 0 ? <div className="mlln-empty">还没有标签。</div> : quickTags.map((tag) => {
                  const count = quickNotes.filter((note) => note.tagIds?.includes(tag.id)).length;
                  return (
                    <div key={tag.id} className="mlln-tag-item">
                      <button type="button" className="qn-tag" onClick={() => { setTagFilter(tag.id); setTab("quick"); }}><span>{tag.name}</span><span className="qn-num">{count}</span></button>
                      <button type="button" className="toolbar__button" aria-label={`重命名标签 ${tag.name}`} onClick={() => setTagModal({ id: tag.id, name: tag.name, saving: false })}><Pencil size={14} /></button>
                      <button type="button" className="toolbar__button" aria-label={`删除标签 ${tag.name}`} onClick={() => void deleteTag(tag)}><Trash2 size={14} /></button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {tab === "diary" && (
            <div className="mobile-scroll">
              <div className="mlln-card-list">
                <button type="button" className="mb-btn mb-btn--primary" disabled={busy} onClick={() => void openToday()}>{busy ? "打开中…" : "写今天"}</button>
                {diaryGroups.map(([year, months]) => (
                  <section key={year} className="home-section">
                    <div className="home-section__head"><span className="home-section__title">{year}</span><span className="home-section__count">{months.reduce((sum, [, entries]) => sum + entries.length, 0)}</span></div>
                    {months.map(([month, entries]) => (
                      <div key={month}>
                        <div className="mlln-diary-month-head">{month.slice(5, 7)} 月</div>
                        {entries.map((note) => (
                          <button key={note.id} type="button" className="mlln-note-row" onClick={() => void openNote(note)}>
                            <span className="mlln-note-title">{note.title}</span>
                            <span className="mlln-note-meta">{formatDate(note.updatedAt)}</span>
                          </button>
                        ))}
                      </div>
                    ))}
                  </section>
                ))}
                {diaryNotes.length === 0 && <div className="mlln-empty">还没有日记。点「写今天」开始。</div>}
              </div>
            </div>
          )}

          {tab === "ai" && (
            <div className="mobile-scroll mlln-ai-page">
              {aiDetail ? (
                <div className="mlln-ai-thread">
                  <div className="mlln-ai-thread-head">
                    <button type="button" className="toolbar__button" aria-label="返回 AI 列表" onClick={() => setAiDetail(null)}><ChevronLeft size={20} /></button>
                    <strong>{aiDetail.conversation.title}</strong>
                  </div>
                  {aiDetail.messages.map((message) => (
                    <div key={message.id} className={"mlln-ai-msg mlln-ai-msg--" + message.role}>
                      <div className="mlln-ai-role">{message.role === "user" ? "你" : "AI"}</div>
                      <div className="mlln-ai-body">{message.content || (message.error ? `请求失败：${message.error}` : "…")}</div>
                    </div>
                  ))}
                  {aiDetail.messages.length === 0 && <div className="mlln-empty">问点什么开始第一轮。</div>}
                  {aiError && <div className="mlln-inline-error">{aiError}</div>}
                  <div className="mlln-ai-compose">
                    <textarea value={aiInput} onChange={(event) => setAiInput(event.target.value)} placeholder="继续对话…" rows={3} />
                    <button type="button" className="mb-btn mb-btn--primary" disabled={aiBusy || !aiInput.trim()} onClick={() => void sendAi()}>{aiBusy ? "生成中…" : "发送"}</button>
                  </div>
                </div>
              ) : (
                <div className="mlln-card-list">
                  <div className="mlln-ai-list-head"><strong>AI 写作</strong><button type="button" className="mb-btn mb-btn--primary mb-btn--sm" disabled={aiBusy} onClick={() => void newAiConversation()}><Plus size={15} /> 新建对话</button></div>
                  {aiError && <div className="mlln-inline-error">{aiError}</div>}
                  {aiList.map((conversation) => (
                    <button key={conversation.id} type="button" className="mlln-note-row" onClick={() => void openAiConversation(conversation.id)}>
                      <span className="mlln-note-title">{conversation.title}</span>
                      <span className="mlln-note-meta">{formatDate(conversation.updatedAt)}</span>
                    </button>
                  ))}
                  {aiList.length === 0 && <div className="mlln-empty">还没有对话。点「新建对话」开始。</div>}
                </div>
              )}
            </div>
          )}
        </main>
      )}

      {!reader && !composer && !trashOpen && (
        <div className="mb-home-dockwrap" data-prevent-swipe>
          <nav className="mb-home-dock" aria-label="空间">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button key={id} type="button" className={"mb-home-dock__item" + (tab === id ? " is-active" : "")} aria-current={tab === id ? "page" : undefined} onClick={() => { setTagFilter(null); setTab(id); }}>
                <Icon size={22} aria-hidden="true" />
                <span className="mb-home-dock__label">{label}</span>
              </button>
            ))}
          </nav>
          <button type="button" className="mb-home-fab" aria-label="新建小记" onClick={() => setComposer({ draftId: crypto.randomUUID(), text: "", tagIds: [], stagedImageIds: [], saving: false })}><Plus size={24} /></button>
        </div>
      )}

      {s3Open && (
        <div className="mlln-settings-mask" onClick={() => setS3Open(false)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><strong>S3 配置</strong><button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setS3Open(false)}><X size={20} /></button></div>
            {s3Configured ? (
              <div className="mlln-s3-info">
                <div>Bucket：{s3Configured.bucket || "—"}</div>
                <div>Prefix：{s3Configured.prefix || "—"}</div>
                <div>Endpoint：{s3Configured.endpoint || "—"}</div>
              </div>
            ) : <div className="mlln-inline-note">尚未配置 S3。可从桌面端导出迁移码后粘贴到这里。</div>}
            <textarea value={s3Code} onChange={(event) => setS3Code(event.target.value)} placeholder="粘贴桌面端导出的 S3 迁移码（LLN1.…）" rows={4} className="mlln-s3-code" />
            <div className="mlln-s3-actions">
              <button type="button" className="mb-btn mb-btn--primary mb-btn--sm" disabled={s3Busy || !s3Code.trim()} onClick={() => void importS3()}>{s3Busy ? "处理中…" : "导入配置"}</button>
              <button type="button" className="mb-btn mb-btn--outline mb-btn--sm" disabled={s3Busy} onClick={() => void testS3()}><RefreshCw size={14} /> 测试连接</button>
            </div>
            {s3Message && <div className="mlln-inline-note">{s3Message}</div>}
          </div>
        </div>
      )}

      {tagModal && (
        <div className="mlln-settings-mask" onClick={() => setTagModal(null)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><strong>{tagModal.id ? "重命名标签" : "新建标签"}</strong><button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setTagModal(null)}><X size={20} /></button></div>
            <input autoFocus value={tagModal.name} onChange={(event) => setTagModal({ ...tagModal, name: event.target.value })} placeholder="标签名称" style={{ width: "100%", minHeight: 44, margin: "12px 0", fontSize: 16 }} />
            <button type="button" className="mb-btn mb-btn--primary" disabled={tagModal.saving || !tagModal.name.trim()} onClick={() => void saveTag()}>{tagModal.saving ? "保存中…" : "保存"}</button>
          </div>
        </div>
      )}

      {renameOpen && (
        <div className="mlln-settings-mask" onClick={() => setRenameOpen(false)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><strong>重命名</strong><button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setRenameOpen(false)}><X size={20} /></button></div>
            <input autoFocus value={renameTitle} onChange={(event) => setRenameTitle(event.target.value)} placeholder="文档标题" style={{ width: "100%", minHeight: 44, margin: "12px 0", fontSize: 16 }} />
            <button type="button" className="mb-btn mb-btn--primary" disabled={renameBusy || !renameTitle.trim()} onClick={() => void renameReader()}>{renameBusy ? "保存中…" : "保存"}</button>
          </div>
        </div>
      )}

      {moveOpen && (
        <div className="mlln-settings-mask" onClick={() => setMoveOpen(false)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><strong>移动到</strong><button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setMoveOpen(false)}><X size={20} /></button></div>
            <div className="mlln-move-list">
              {moveDestinations.map((node) => (
                <button key={node.id} type="button" className="mlln-move-row" disabled={moveBusy || node.id === reader?.noteId} onClick={() => void moveReader(node.id)}>
                  <BookOpen size={15} />
                  <span>{node.title}</span>
                  <span className="mlln-note-meta">{node.nodeType === "notebook" ? "笔记本" : "分组"}</span>
                </button>
              ))}
              {moveDestinations.length === 0 && <div className="mlln-empty">没有可移动到的笔记本/分组。</div>}
            </div>
          </div>
        </div>
      )}

      {createNode && (
        <div className="mlln-settings-mask" onClick={() => setCreateNode(null)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><strong>新建</strong><button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setCreateNode(null)}><X size={20} /></button></div>
            <div className="mlln-segmented">
              <button type="button" className={"mb-btn mb-btn--sm " + (createNode.type === "notebook" ? "mb-btn--primary" : "mb-btn--outline")} onClick={() => setCreateNode({ ...createNode, type: "notebook" })}>笔记本</button>
              <button type="button" className={"mb-btn mb-btn--sm " + (createNode.type === "group" ? "mb-btn--primary" : "mb-btn--outline")} onClick={() => setCreateNode({ ...createNode, type: "group" })}>分组</button>
            </div>
            {createNode.type === "group" && (
              <select className="mlln-select" value={createNode.parentId} onChange={(event) => setCreateNode({ ...createNode, parentId: event.target.value })}>
                {moveDestinations.map((node) => <option key={node.id} value={node.id}>{node.title}</option>)}
              </select>
            )}
            <input autoFocus value={createNode.title} onChange={(event) => setCreateNode({ ...createNode, title: event.target.value })} placeholder={createNode.type === "notebook" ? "笔记本名称" : "分组名称"} style={{ width: "100%", minHeight: 44, margin: "12px 0", fontSize: 16 }} />
            <button type="button" className="mb-btn mb-btn--primary" disabled={createNode.saving || (createNode.type === "group" && !createNode.parentId)} onClick={() => void createTreeNode()}>{createNode.saving ? "创建中…" : "创建"}</button>
          </div>
        </div>
      )}

      {createDoc && (
        <div className="mlln-settings-mask" onClick={() => setCreateDoc(null)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><strong>新建文档</strong><button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setCreateDoc(null)}><X size={20} /></button></div>
            <input autoFocus value={createDoc.title} onChange={(event) => setCreateDoc({ ...createDoc, title: event.target.value })} placeholder="文档标题" style={{ width: "100%", minHeight: 44, margin: "12px 0", fontSize: 16 }} />
            <button type="button" className="mb-btn mb-btn--primary" disabled={createDoc.saving} onClick={() => void createDocument()}>{createDoc.saving ? "创建中…" : "创建"}</button>
          </div>
        </div>
      )}

      {composer && (
        <div className="mlln-composer">
          <div className="mlln-composer-head">
            <button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setComposer(null)}><X size={20} /></button>
            <span className="mlln-composer-title">写小记</span>
            <button type="button" className="mb-btn mb-btn--outline mb-btn--sm" disabled={composer.saving || !composer.text.trim()} onClick={() => void saveQuick(true)}>保存并同步</button>
            <button type="button" className="mb-btn mb-btn--primary mb-btn--sm" disabled={composer.saving || !composer.text.trim()} onClick={() => void saveQuick(false)}>{composer.saving ? "保存中…" : "保存"}</button>
          </div>
          {quickTags.length > 0 && (
            <div className="qn-card__tags mlln-tag-row">
              {quickTags.map((tag) => (
                <button key={tag.id} type="button" className={"qn-tag" + (composer.tagIds.includes(tag.id) ? " is-selected" : "")} onClick={() => setComposer({ ...composer, tagIds: composer.tagIds.includes(tag.id) ? composer.tagIds.filter((id) => id !== tag.id) : [...composer.tagIds, tag.id] })}>{tag.name}</button>
              ))}
            </div>
          )}
          <Suspense fallback={<div className="mlln-editor-loading">载入小记编辑器…</div>}>
            <MobileQuickNoteEditor
              ownerId={composer.draftId}
              initialBody="<p></p>"
              onReady={(api) => { quickEditorApi.current = api; }}
              onTextChange={(text) => setComposer((current) => current ? { ...current, text } : current)}
              onStagedImagesChange={(ids) => setComposer((current) => current ? { ...current, stagedImageIds: ids } : current)}
            />
          </Suspense>
        </div>
      )}

      {settingsOpen && (
        <div className="mlln-settings-mask" onClick={() => setSettingsOpen(false)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><strong>设置</strong><button type="button" className="toolbar__button" aria-label="关闭" onClick={() => setSettingsOpen(false)}><X size={20} /></button></div>
            <div className="mlln-settings-row">
              <span>深色模式</span>
              <button type="button" className="mb-btn mb-btn--outline mb-btn--sm" onClick={() => { const next = settings.theme === "dark" ? "light" : "dark"; saveSettings({ theme: next }); applyTheme(next); }}>{settings.theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}</button>
            </div>
            <div className="mlln-settings-row"><span>刷新数据</span><button type="button" className="mb-btn mb-btn--ghost mb-btn--sm" onClick={() => void refresh()}><RefreshCw size={16} /></button></div>
            <div className="mlln-settings-row"><span>上次同步</span><span className="mlln-note-meta">{syncInfo?.lastSyncedAt ? formatDate(syncInfo.lastSyncedAt) : "从未同步"}</span></div>
            <div className="mlln-settings-row"><span>云端同步</span><button type="button" className="mb-btn mb-btn--outline mb-btn--sm" disabled={syncBusy} onClick={() => void runSync()}>{syncBusy ? "同步中…" : "立即同步"}</button></div>
            <div className="mlln-settings-row"><span>S3 配置</span><button type="button" className="mb-btn mb-btn--ghost mb-btn--sm" onClick={() => void openS3()}>{s3Configured ? "已配置" : "未配置"}</button></div>
            {syncMessage && <div className={syncFailed ? "mlln-inline-error" : "mlln-inline-note"}>{syncMessage}</div>}
            <div className="mlln-settings-row"><span>版本</span><span className="mlln-note-meta">0.1.0</span></div>
            <div className="mlln-settings-row"><span>能力缺口</span><span className="mlln-note-meta">见 docs/MOBILE-UI-GAPS.md</span></div>
          </div>
        </div>
      )}

      {searchOpen && (
        <div className="mlln-settings-mask" onClick={() => setSearchOpen(false)}>
          <div className="mlln-settings-sheet" onClick={(event) => event.stopPropagation()}>
            <div className="mlln-settings-row"><input autoFocus value={searchQuery} onChange={(event) => setSearchQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void doSearch(); }} placeholder="搜索文档和小记" style={{ flex: 1, minHeight: 40, marginRight: 8 }} /><button type="button" className="mb-btn mb-btn--primary mb-btn--sm" onClick={() => void doSearch()}>搜索</button></div>
            {searchHits.map((hit) => (
              <button key={hit.kind + hit.id} type="button" className="mlln-note-row" style={{ marginTop: 8 }} onClick={() => { setSearchOpen(false); setSearchHits([]); setSearchQuery(""); if (hit.kind === "quick-note") { void native.readQuickNote(hit.id).then((doc) => setReader({ title: doc.previewText || "小记", html: doc.content.body || textHtml(doc.content.text), meta: "小记" })); } else { void openNote({ id: hit.id, title: hit.title } as NoteSummary); } }}>
                <span className="mlln-note-title">{hit.title}</span>
                <span className="mlln-note-meta">{hit.snippet}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {toast && <div className="mlln-toast" role="status">{toast}</div>}
    </div>
  );
}
